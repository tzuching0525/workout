// 分析管線：姿勢關鍵點 → 選人 → 特徵 → 動作辨識（鎖定）→ 計次與姿勢規則 → 事件
// 即時鏡頭與影片檔共用同一個 Analyzer（時間單位：毫秒）。
import { computeRawFeatures, smoothFeatures, deriveFeatures, decideView } from './features.js';
import { classify, CLASSIFY_WINDOW_MS } from './classifier.js';
import { Coach } from './coach.js';
import { EX_BY_ID } from './exercises.js';
import { percentile } from './geometry.js';

const HISTORY_MS = 8000;
const CLASSIFY_EVERY_MS = 250;
const LOCK_STREAK = 3;      // 連續 3 次（約 0.5 秒）判定相同才鎖定
const SWITCH_STREAK = 8;    // 鎖定後，連續 2 秒判定為其他動作才切換
const SWITCH_STREAK_EMPTY = 4; // 鎖定後還不到一組（0–1 下，多半是過渡動作）時，1 秒就改判
const IDLE_END_MS = 7000;   // 靜止多久視為一組結束
const IDLE_END_DONE_MS = 3000; // 已達目標次數時，靜止 3 秒就結束這一組
const NO_PERSON_RESET_MS = 2000;
const REPLAY_MS = 4500;     // 鎖定時回放的歷史長度（把辨識期間做的次數也算進去）

export class Analyzer {
  /**
   * @param mode 'auto'（自動辨識）或動作 id（指定動作）
   * @param allowed 只在這些動作之間辨識（例如今日計畫的動作）；null = 全部
   * @param tag 呼叫端的標記（例如計畫項目），會附在 set 事件上
   * @param targetReps 目標次數（計畫模式）；0 = 不限
   */
  constructor({ onEvent = () => {}, looseness = 0, mode = 'auto', smoothing = 0.55, allowed = null, tag = null, targetReps = 0 } = {}) {
    this.onEvent = onEvent;
    this.looseness = looseness;
    this.mode = mode;
    this.alpha = smoothing;
    this.allowed = allowed;
    this.tag = tag;
    this.targetReps = targetReps;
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
    this.confirmed = false;
    this.lastActiveT = 0;
    this.lastPersonT = -Infinity;
    this.sets = [];
    this.baseline = { earSh: NaN, heelLift: [NaN, NaN] };
    if (this.mode !== 'auto') this._lock(this.mode, 0, false);
  }

  /** 切換模式（會先結束進行中的一組）；opts: { allowed, tag, targetReps } */
  setMode(mode, opts = {}) {
    this._endSet(this.lastT ?? 0);
    this.mode = mode;
    if ('allowed' in opts) this.allowed = opts.allowed;
    if ('tag' in opts) this.tag = opts.tag;
    if ('targetReps' in opts) this.targetReps = opts.targetReps || 0;
    this.locked = null; this.coach = null; this.confirmed = false;
    this.candidate = null; this.candStreak = 0;
    this.other = null; this.otherStreak = 0;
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

  _lock(id, t, replay, extra = {}) {
    const ex = EX_BY_ID[id];
    if (!ex) return;
    this.locked = ex;
    this.coach = new Coach(ex, { looseness: this.looseness, baseline: this.baseline });
    this.lastActiveT = t;
    this.other = null; this.otherStreak = 0;
    this.lockT = t;
    const auto = this.mode === 'auto' || !!extra.planSwitch;
    // 自動辨識的鎖定先視為「暫定」，算到第一下才確認（介面才正式顯示、語音才播報），
    // 避免拿器材、就位等過渡動作造成的短暫誤判被當成正式結果
    this.confirmed = !auto;
    this._emit({ type: 'lock', exercise: ex, t, auto, confirmed: this.confirmed, ...extra });
    if (replay) {
      for (const h of this.history) {
        if (h.t < t - REPLAY_MS || h.t >= t) continue; // 目前這格稍後才處理
        const out = this.coach.update(h.f, h.t);
        if (out.rep) this._emit({ type: 'rep', rep: out.rep, exercise: ex, coach: this.coach, replay: true, t: h.t });
      }
      // 回放期間開始的姿勢錯誤沒有發出事件；清除「進行中」狀態，若仍持續會在下一格重新提醒（含語音）
      for (const st of this.coach.ruleState.values()) st.active = false;
      if (!this.confirmed && this.coach.reps.length) this._confirm(t);
    }
  }

  _confirm(t) {
    this.confirmed = true;
    const reps = this.coach.reps;
    this._emit({ type: 'confirm', exercise: this.locked, coach: this.coach, rep: reps[reps.length - 1], t });
  }

  /** 一組至少要幾下才列入紀錄（計畫中目標就是 1 下時例外） */
  _minSetReps() { return this.targetReps === 1 ? 1 : 2; }

  _endSet(t) {
    const c = this.coach;
    // 只有 1 下的「組」多半是過渡動作（例如從架上取槓、撿起啞鈴）被算成一下，不列入紀錄
    if (c && c.reps.length && c.reps.length < this._minSetReps()) {
      this._emit({ type: 'discard', exercise: c.ex, reps: c.reps.length, t });
      return;
    }
    if (c && c.reps.length) {
      const set = {
        exercise: c.ex, reps: c.reps.length, good: c.good, faultCounts: { ...c.faultCounts },
        tStart: c.reps[0].tStart, tEnd: c.reps[c.reps.length - 1].tEnd, repList: c.reps, tag: this.tag,
      };
      this.sets.push(set);
      this._emit({ type: 'set', set, t });
    }
  }

  _unlock(t) {
    this._endSet(t);
    this.locked = null; this.coach = null; this.confirmed = false;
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
   * @param {{landmarks: Array, worldLandmarks: Array, switched?: boolean, others?: number}|null} result
   *   要分析的那個人（PoseEngine 已從多人中選出最靠近鏡頭的人）；switched = 換成了另一個人
   * @param {number} t 毫秒
   * @param {number} aspect 影像寬高比（寬/高）
   */
  process(result, t, aspect = 1) {
    this.lastT = t;
    const others = result?.others || 0;
    const I = result?.landmarks?.[0];
    const W = result?.worldLandmarks?.[0];
    if (!I || !W) {
      if (t - this.lastPersonT > NO_PERSON_RESET_MS && this.coach && this.coach.counter.state !== 'init') {
        this.coach.counter.reset();
      }
      return { t, person: false, others, exercise: this.locked, cls: this.cls, active: [], coach: this.coach, confirmed: this.confirmed };
    }
    if (result.switched) {
      // 換成另一個人：不要把兩個人的動作接在一起分析
      this.prevF = null;
      this.history = [];
      this.view = null;
      if (this.coach) this.coach.counter.reset();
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

    // —— 動作辨識（每 0.25 秒一次）——
    if (t - this.lastClsT >= CLASSIFY_EVERY_MS - 1) {
      this.lastClsT = t;
      const win = this.history.filter((h) => h.t >= t - CLASSIFY_WINDOW_MS);
      this.cls = classify(win);
      this._onClassified(t, win);
    }

    let out = { rep: null, newFaults: [], active: [] };
    if (this.coach) {
      out = this.coach.update(f, t);
      if (out.rep) {
        this.lastActiveT = t;
        this._emit({ type: 'rep', rep: out.rep, exercise: this.locked, coach: this.coach, t });
        if (!this.confirmed) this._confirm(t);
      }
      for (const nf of out.newFaults) this._emit({ type: 'fault', ...nf, exercise: this.locked, t });
    }
    return {
      t, person: true, image: I, others, f, view: this.view, exercise: this.locked, cls: this.cls,
      active: out.active, coach: this.coach, confirmed: this.confirmed,
    };
  }

  _onClassified(t, win) {
    const raw = this.cls.id;
    // 只在允許的動作之間辨識（例如今日計畫）；其他結果視為「無法判斷」
    const id = raw && raw !== 'idle' && this.allowed && !this.allowed.includes(raw) ? null : raw;
    const moving = id && id !== 'idle';
    if (this.mode !== 'auto') {
      // 指定動作：靜止太久就結束這一組，開新的一組
      if (raw && raw !== 'idle') this.lastActiveT = Math.max(this.lastActiveT, t);
      else if (this.coach?.reps.length && t - this.lastActiveT > this._idleEndMs()) {
        this._endSet(t);
        this.coach = new Coach(this.locked, { looseness: this.looseness, baseline: this.baseline });
        this.lastActiveT = t;
      }
      this._maybePlanSwitch(t, id, moving, win);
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
      if (this.otherStreak >= (reps >= this._minSetReps() ? SWITCH_STREAK : SWITCH_STREAK_EMPTY)) {
        this._endSet(t);
        this._lock(id, t, true);
      }
    } else {
      this.other = null; this.otherStreak = 0;
    }
    if (this.locked && t - this.lastActiveT > this._idleEndMs()) this._unlock(t);
  }

  _idleEndMs() {
    const reps = this.coach?.reps.length ?? 0;
    return this.targetReps && reps >= this.targetReps ? IDLE_END_DONE_MS : IDLE_END_MS;
  }

  /**
   * 計畫模式：目前指定的動作還沒開始做（0 下、它的計次訊號幾乎沒動），
   * 卻持續偵測到計畫中的另一個動作 → 使用者跳到別的項目，自動切換過去。
   */
  _maybePlanSwitch(t, id, moving, win) {
    if (!this.allowed || !this.locked || !moving || id === this.locked.id || this.coach?.reps.length) {
      this.other = null; this.otherStreak = 0;
      return;
    }
    const sig = win.map((h) => this.locked.signal(h.f)).filter(Number.isFinite);
    const range = sig.length ? percentile(sig, 90) - percentile(sig, 10) : 0;
    if (range >= 0.6 * this.locked.minExcursion) { this.other = null; this.otherStreak = 0; return; }
    this.otherStreak = id === this.other ? this.otherStreak + 1 : 1;
    this.other = id;
    if (this.otherStreak >= SWITCH_STREAK) {
      this.mode = id;
      this._lock(id, t, true, { planSwitch: true });
    }
  }
}
