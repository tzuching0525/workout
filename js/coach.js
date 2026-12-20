// 計次（RepCounter）與姿勢規則引擎（Coach）
import { VIS_T } from './features.js';
import { ruleLimit } from './exercises.js';

/**
 * 以遲滯（hysteresis）偵測「離開起始位置 → 到達極值 → 回到起始位置」為一下。
 * 起始方向（從高值或低值開始）由第一個明顯動作自動判定，
 * 所以從底部開始（例如硬舉、肩推）或從頂部開始（例如深蹲、臥推）都能計次。
 */
export class RepCounter {
  constructor(minExcursion) {
    this.minExc = minExcursion;
    this.H = Math.max(10, minExcursion * 0.4);
    this.reset();
  }

  reset() {
    this.state = 'init';
    this.hi = -Infinity; this.lo = Infinity; this.hiF = null; this.loF = null;
    this.startHigh = null;
    this.frames = [];
    this.faults = new Set();
    this.movingSince = 0;
  }

  markFault(id) { this.faults.add(id); }

  _begin(t, f) {
    this.state = 'moving';
    this.movingSince = t;
    this.frames = [{ t, f }];
  }

  update(s, f, t) {
    if (!Number.isFinite(s)) return null;
    const H = this.H;
    if (this.state === 'init') {
      if (s > this.hi) { this.hi = s; this.hiF = f; this.hiT = t; }
      if (s < this.lo) { this.lo = s; this.loF = f; this.loT = t; }
      if (this.hi - s >= H) {
        this.startHigh = true; this.startVal = this.hi; this.startF = this.hiF; this.startT = this.hiT;
        this.ext = s; this.extF = f; this._begin(t, f);
      } else if (s - this.lo >= H) {
        this.startHigh = false; this.startVal = this.lo; this.startF = this.loF; this.startT = this.loT;
        this.ext = s; this.extF = f; this._begin(t, f);
      }
      return null;
    }
    if (this.state === 'rest') {
      if (this.startHigh ? s > this.startVal : s < this.startVal) {
        this.startVal = s; this.startF = f; this.startT = t;
      }
      if (this.startHigh ? this.startVal - s >= H : s - this.startVal >= H) {
        this.ext = s; this.extF = f; this._begin(t, f);
      }
      return null;
    }
    // moving
    this.frames.push({ t, f });
    if (this.startHigh ? s < this.ext : s > this.ext) { this.ext = s; this.extF = f; }
    const exc = Math.abs(this.startVal - this.ext);
    const back = Math.abs(s - this.ext);
    if (t - this.movingSince > 20000) { this.reset(); return null; } // 卡住太久：重新開始
    if (back < Math.max(H, 0.7 * exc)) return null;

    let rep = null;
    if (exc >= this.minExc) {
      const atMin = this.startHigh ? this.extF : this.startF;
      const atMax = this.startHigh ? this.startF : this.extF;
      const primaryMin = Math.min(this.startVal, this.ext);
      const primaryMax = Math.max(this.startVal, this.ext);
      rep = {
        tStart: this.startT ?? this.frames[0].t, tEnd: t,
        startHigh: this.startHigh, primaryMin, primaryMax, atMin, atMax,
        frames: this.frames, faults: new Set(this.faults),
      };
      this.faults.clear();
    }
    this.state = 'rest';
    this.startVal = s; this.startF = f; this.startT = t;
    this.frames = [];
    return rep;
  }
}

function hasNeeds(f, needs) {
  if (Array.isArray(needs)) return needs.every((n) => hasNeeds(f, n));
  switch (needs) {
    case 'torso': return f.visTorso >= VIS_T;
    case 'arm': return f.useArm[0] || f.useArm[1];
    case 'arms2': return f.visArm[0] >= VIS_T && f.visArm[1] >= VIS_T;
    case 'leg': return f.useLeg[0] || f.useLeg[1];
    case 'legs2': return f.visLeg[0] >= VIS_T && f.visLeg[1] >= VIS_T;
    default: return true;
  }
}

/** 單一動作的教練：計次 + 每畫格規則 + 每下規則 */
export class Coach {
  constructor(ex, { looseness = 0, baseline } = {}) {
    this.ex = ex;
    this.looseness = looseness;
    this.baseline = baseline || { earSh: NaN, heelLift: [NaN, NaN] };
    this.counter = new RepCounter(ex.minExcursion);
    this.frameRules = ex.rules.filter((r) => r.kind === 'frame');
    this.repRules = ex.rules.filter((r) => r.kind === 'rep');
    this.ruleState = new Map(this.frameRules.map((r) => [r.id, { count: 0, active: false }]));
    this.hist = [];
    this.reps = [];
    this.good = 0;
    this.faultCounts = {};
  }

  _ctx(f, t) {
    const hist = this.hist;
    return {
      view: f.view,
      baseline: this.baseline,
      looseness: this.looseness,
      recent: (ms) => hist.filter((h) => h.t >= t - ms),
      ago: (ms) => {
        let best = null;
        for (let i = hist.length - 1; i >= 0; i--) {
          if (hist[i].t <= t - ms) { best = hist[i].f; break; }
        }
        return best;
      },
    };
  }

  /** 回傳 { rep, newFaults: [{rule, kind}], active: [rule] } */
  update(f, t) {
    this.hist.push({ t, f });
    while (this.hist.length && this.hist[0].t < t - 2500) this.hist.shift();
    const ctx = this._ctx(f, t);
    const newFaults = [];
    const active = [];

    for (const rule of this.frameRules) {
      const st = this.ruleState.get(rule.id);
      let bad = false;
      if (rule.views.includes(f.view) && hasNeeds(f, rule.needs) && (!rule.when || rule.when(f, ctx))) {
        try { bad = !!rule.test(f, ctx, ruleLimit(rule, this.looseness)); } catch { bad = false; }
      }
      st.count = bad ? st.count + 1 : 0;
      const on = st.count >= (rule.persist || 3);
      if (on) {
        active.push(rule);
        this.counter.markFault(rule.id);
        if (!st.active) newFaults.push({ rule, kind: 'frame' });
      }
      st.active = on;
    }

    const rep = this.counter.update(this.ex.signal(f), f, t);
    if (rep) {
      for (const rule of this.repRules) {
        if (!rule.views.includes(f.view) || !hasNeeds(f, rule.needs)) continue;
        let bad = false;
        try { bad = !!rule.test(rep, ctx, ruleLimit(rule, this.looseness)); } catch { bad = false; }
        if (bad) { rep.faults.add(rule.id); newFaults.push({ rule, kind: 'rep' }); }
      }
      rep.n = this.reps.length + 1;
      rep.good = rep.faults.size === 0;
      rep.faultRules = [...rep.faults].map((id) => this.ex.rules.find((r) => r.id === id)).filter(Boolean);
      if (rep.good) this.good++;
      for (const id of rep.faults) this.faultCounts[id] = (this.faultCounts[id] || 0) + 1;
      delete rep.frames; // 釋放記憶體
      this.reps.push(rep);
    }
    return { rep, newFaults, active };
  }

  get phase() { return this.counter.state; }
}
