// 分析管線：姿勢關鍵點 → 特徵 → 動作辨識（鎖定）→ 計次與姿勢規則 → 事件
// 即時鏡頭與影片檔共用同一個 Analyzer（時間單位：毫秒）。
import { computeRawFeatures, smoothFeatures, deriveFeatures, decideView } from './features.js';
import { classify, CLASSIFY_WINDOW_MS } from './classifier.js';
import { Coach } from './coach.js';
import { EX_BY_ID } from './exercises.js';

const HISTORY_MS = 8000;
const CLASSIFY_EVERY_MS = 500;
const LOCK_STREAK = 2;      // 連續幾次判定相同才鎖定
const SWITCH_STREAK = 4;    // 鎖定後，連續幾次判定為其他動作才切換
const SWITCH_STREAK_EMPTY = 2; // 鎖定後還沒算到任何一下時，較快改判
const TENTATIVE_MS = 10000; // 鎖定後這段時間內就被改判、且最多 1 下：視為誤判（例如拿器材、就位的過渡動作），不列入紀錄
const IDLE_END_MS = 7000;   // 靜止多久視為一組結束
const NO_PERSON_RESET_MS = 2000;
const REPLAY_MS = 4500;     // 鎖定時回放的歷史長度（把辨識期間做的次數也算進去）

export class Analyzer {
  constructor({ onEvent = () => {}, looseness = 0, mode = 'auto', smoothing = 0.55 } = {}) {
    this.onEvent = onEvent;
    this.looseness = looseness;
    this.mode = mode;
    this.alpha = smoothing;
    this.reset();
  }

  reset() {
    this.prevF = null;
    this.view = null;
    this.history = [];
    this.lastClsT = -Infinity;
    this.cls = { id: null, conf: 0, reason: '' };
    this.candidate = null; this.candStreak = 0;
    this.other = null; this.otherStreak = 0;
    this.coach = null;
    this.locked = null;
    this.lastActiveT = 0;
    this.lastPersonT = -Infinity;
    this.sets = [];
    this.baseline = { earSh: NaN, heelLift: [NaN, NaN] };
    if (this.mode !== 'auto') this._lock(this.mode, 0, false);
  }

  setMode(mode) {
    this._endSet(this.lastT ?? 0);
    this.mode = mode;
    this.locked = null; this.coach = null;
    this.candidate = null; this.candStreak = 0;
    if (mode !== 'auto') this._lock(mode, this.lastT ?? 0, false);
  }

  /** 結束分析（停止鏡頭或影片播完）：把進行中的一組收尾 */
  finish() {
    this._endSet(this.lastT ?? 0);
    if (this.mode === 'auto') { this.locked = null; this.coach = null; }
    else if (this.locked) this.coach = new Coach(this.locked, { looseness: this.looseness, baseline: this.baseline });
  }

  setLooseness(l) {
    this.looseness = l;
    if (this.coach) this.coach.looseness = l;
  }

  _emit(e) { try { this.onEvent(e); } catch (err) { console.error(err); } }

  _lock(id, t, replay) {
    const ex = EX_BY_ID[id];
    if (!ex) return;
    this.locked = ex;
    this.coach = new Coach(ex, { looseness: this.looseness, baseline: this.baseline });
    this.lastActiveT = t;
    this.other = null; this.otherStreak = 0;
    this.lockT = t;
    this._emit({ type: 'lock', exercise: ex, t, auto: this.mode === 'auto' });
    if (replay) {
      for (const h of this.history) {
        if (h.t < t - REPLAY_MS || h.t >= t) continue; // 目前這格稍後才處理
        const out = this.coach.update(h.f, h.t);
        if (out.rep) this._emit({ type: 'rep', rep: out.rep, exercise: ex, coach: this.coach, replay: true, t: h.t });
      }
      // 回放期間開始的姿勢錯誤沒有發出事件；清除「進行中」狀態，若仍持續會在下一格重新提醒（含語音）
      for (const st of this.coach.ruleState.values()) st.active = false;
    }
  }

  _endSet(t) {
    const c = this.coach;
    if (c && c.reps.length) {
      const set = {
        exercise: c.ex, reps: c.reps.length, good: c.good, faultCounts: { ...c.faultCounts },
        tStart: c.reps[0].tStart, tEnd: c.reps[c.reps.length - 1].tEnd, repList: c.reps,
      };
      this.sets.push(set);
      this._emit({ type: 'set', set, t });
    }
  }

  _unlock(t) {
    this._endSet(t);
    this.locked = null; this.coach = null;
    this.candidate = null; this.candStreak = 0;
    this._emit({ type: 'unlock', t });
  }

  _updateBaseline(f) {
    const b = this.baseline;
    const ema = (old, v, a) => (Number.isFinite(old) ? old + a * (v - old) : v);
    if (f.torsoIncline < 20 && f.armVertAvg < 30 && Number.isFinite(f.earSh)) b.earSh = ema(b.earSh, f.earSh, 0.1);
    if (f.torsoIncline < 25 && f.kneeAvg > 155) {
      for (let s = 0; s < 2; s++) if (Number.isFinite(f.heelLift[s])) b.heelLift[s] = ema(b.heelLift[s], f.heelLift[s], 0.1);
    }
  }

  /**
   * 處理一個畫格。
   * @param {{landmarks: Array, worldLandmarks: Array}|null} result MediaPipe 結果
   * @param {number} t 毫秒
   * @param {number} aspect 影像寬高比（寬/高）
   */
  process(result, t, aspect = 1) {
    this.lastT = t;
    const I = result?.landmarks?.[0];
    const W = result?.worldLandmarks?.[0];
    if (!I || !W) {
      if (t - this.lastPersonT > NO_PERSON_RESET_MS && this.coach && this.coach.counter.state !== 'init') {
        this.coach.counter.reset();
      }
      return { t, person: false, exercise: this.locked, cls: this.cls, active: [], coach: this.coach };
    }
    if (t - this.lastPersonT > NO_PERSON_RESET_MS) this.prevF = null; // 太久沒看到人：不要跨段平滑
    this.lastPersonT = t;

    let f = computeRawFeatures(W, I, aspect);
    f = smoothFeatures(this.prevF, f, this.alpha);
    this.view = decideView(this.view, f.yaw);
    deriveFeatures(f, this.view);
    this.prevF = f;
    this._updateBaseline(f);

    this.history.push({ t, f });
    while (this.history.length && this.history[0].t < t - HISTORY_MS) this.history.shift();

    // —— 動作辨識（每 0.5 秒一次）——
    if (t - this.lastClsT >= CLASSIFY_EVERY_MS) {
      this.lastClsT = t;
      const win = this.history.filter((h) => h.t >= t - CLASSIFY_WINDOW_MS);
      this.cls = classify(win);
      this._onClassified(t);
    }

    let out = { rep: null, newFaults: [], active: [] };
    if (this.coach) {
      out = this.coach.update(f, t);
      if (out.rep) {
        this.lastActiveT = t;
        this._emit({ type: 'rep', rep: out.rep, exercise: this.locked, coach: this.coach, t });
      }
      for (const nf of out.newFaults) this._emit({ type: 'fault', ...nf, exercise: this.locked, t });
    }
    return {
      t, person: true, image: I, f, view: this.view, exercise: this.locked, cls: this.cls,
      active: out.active, coach: this.coach,
    };
  }

  _onClassified(t) {
    const id = this.cls.id;
    const moving = id && id !== 'idle';
    if (this.mode !== 'auto') {
      // 手動模式：靜止太久就結束這一組，開新的一組
      if (moving) this.lastActiveT = Math.max(this.lastActiveT, t);
      else if (this.coach?.reps.length && t - this.lastActiveT > IDLE_END_MS) {
        this._endSet(t);
        this.coach = new Coach(this.locked, { looseness: this.looseness, baseline: this.baseline });
        this.lastActiveT = t;
      }
      return;
    }
    if (!this.locked) {
      if (moving) {
        this.candStreak = id === this.candidate ? this.candStreak + 1 : 1;
        this.candidate = id;
        if (this.candStreak >= LOCK_STREAK) this._lock(id, t, true);
      } else { this.candidate = null; this.candStreak = 0; }
      return;
    }
    if (id === this.locked.id) {
      this.lastActiveT = t;
      this.other = null; this.otherStreak = 0;
    } else if (moving) {
      this.otherStreak = id === this.other ? this.otherStreak + 1 : 1;
      this.other = id;
      const reps = this.coach?.reps.length ?? 0;
      if (this.otherStreak >= (reps ? SWITCH_STREAK : SWITCH_STREAK_EMPTY)) {
        // 剛鎖定不久就改判、且最多只算到 1 下：多半是過渡動作被誤認，丟棄這一組
        if (!(reps <= 1 && t - this.lockT < TENTATIVE_MS)) this._endSet(t);
        this._lock(id, t, true);
      }
    } else {
      this.other = null; this.otherStreak = 0;
    }
    if (this.locked && t - this.lastActiveT > IDLE_END_MS) this._unlock(t);
  }
}
