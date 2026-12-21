// 訓練計畫：事先排好今天要練的動作、組數、次數與休息時間。
// 依計畫訓練時 App 已知道下一個動作，不需要等自動辨識，第一下就開始計次與檢查姿勢。
// 計畫與今日進度存在這台裝置（localStorage）；要帶到另一台裝置可用「分享連結」。
import { EX_BY_ID } from './exercises.js';

const PLANS_KEY = 'formcoach.plans';
const PROGRESS_KEY = 'formcoach.planProgress';
export const REST_CHOICES = [0, 30, 45, 60, 90, 120, 150, 180, 240, 300];
export const SEC_PER_REP = 3; // 估計時間用

// 範本（可再自行修改）：組數、次數、休息秒數取常見的肌力／肌肥大入門安排
export const TEMPLATES = [
  { name: '全身入門', items: [['squat', 3, 10, 90], ['pushup', 3, 10, 60], ['deadlift', 3, 8, 120], ['ohp', 3, 10, 90]] },
  { name: '下肢日', items: [['squat', 4, 8, 120], ['deadlift', 3, 6, 150], ['lunge', 3, 10, 90]] },
  { name: '上肢日', items: [['bench', 4, 8, 120], ['ohp', 3, 10, 90], ['lateral', 3, 12, 60], ['curl', 3, 12, 60]] },
];

const newId = () => Math.random().toString(36).slice(2, 10);
const safeJSON = (s) => { try { return JSON.parse(s) || {}; } catch { return {}; } };
const intIn = (v, lo, hi, d) => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d;
};
export function todayStr(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function makeItem(ex = 'squat', sets = 3, reps = 10, rest = 90) {
  return { uid: newId(), ex, sets, reps, rest };
}

function cleanItem(it) {
  if (!it || !EX_BY_ID[it.ex]) return null;
  return {
    uid: typeof it.uid === 'string' && it.uid ? it.uid : newId(),
    ex: it.ex,
    sets: intIn(it.sets, 1, 10, 3),
    reps: intIn(it.reps, 1, 50, 10),
    rest: intIn(it.rest, 0, 600, 90),
  };
}

function cleanPlan(p) {
  if (!p || !Array.isArray(p.items)) return null;
  return {
    id: typeof p.id === 'string' && p.id ? p.id : newId(),
    name: String(p.name || '我的計畫').trim().slice(0, 30) || '我的計畫',
    items: p.items.map(cleanItem).filter(Boolean).slice(0, 20),
  };
}

export function planFromTemplate(t) {
  return { id: newId(), name: t.name, items: t.items.map((a) => makeItem(...a)) };
}

/** 估計總時間（分鐘）：每下約 3 秒＋組間休息（最後一組不算休息） */
export function estimateMinutes(plan) {
  let sec = 0, sets = 0;
  plan.items.forEach((it, i) => {
    sets += it.sets;
    sec += it.sets * it.reps * SEC_PER_REP + it.rest * (it.sets - (i === plan.items.length - 1 ? 1 : 0));
  });
  return { minutes: Math.max(1, Math.round(sec / 60)), sets };
}

// ── 分享連結：把計畫編進網址的 #plan=…（不經過任何伺服器）──
function b64url(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function unb64url(s) {
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/'));
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
}
export function encodePlan(plan) {
  return b64url(JSON.stringify({ n: plan.name, i: plan.items.map((it) => [it.ex, it.sets, it.reps, it.rest]) }));
}
export function decodePlan(s) {
  try {
    const o = JSON.parse(unb64url(s));
    const p = cleanPlan({ name: o.n, items: (o.i || []).map((a) => ({ ex: a[0], sets: a[1], reps: a[2], rest: a[3] })) });
    return p && p.items.length ? p : null;
  } catch { return null; }
}

/**
 * 計畫清單與今日進度
 * 進度：{ planId, date, done: { [項目 uid]: [{ reps, good, skipped? }] }, cur: 使用者指定的目前項目 uid }
 * 換一天或換計畫時自動重新開始。
 */
export class PlanStore {
  constructor(storage = localStorage) {
    this.storage = storage;
    const raw = safeJSON(storage.getItem(PLANS_KEY));
    this.plans = (raw.plans || []).map(cleanPlan).filter(Boolean);
    this.activeId = this.plans.some((p) => p.id === raw.activeId) ? raw.activeId : this.plans[0]?.id ?? null;
    this.progress = safeJSON(storage.getItem(PROGRESS_KEY));
  }

  get active() { return this.plans.find((p) => p.id === this.activeId) || null; }

  save() { this.storage.setItem(PLANS_KEY, JSON.stringify({ plans: this.plans, activeId: this.activeId })); }
  _saveProgress() { this.storage.setItem(PROGRESS_KEY, JSON.stringify(this.progress)); }

  add(plan) {
    const p = cleanPlan(plan);
    this.plans.push(p);
    this.activeId = p.id;
    this.save();
    return p;
  }

  remove(id) {
    this.plans = this.plans.filter((p) => p.id !== id);
    if (this.activeId === id) this.activeId = this.plans[0]?.id ?? null;
    this.save();
  }

  setActive(id) { if (this.plans.some((p) => p.id === id)) { this.activeId = id; this.save(); } }

  /** 今日進度（必要時重新開始） */
  prog() {
    const p = this.active;
    if (!p) return null;
    if (this.progress.planId !== p.id || this.progress.date !== todayStr() || typeof this.progress.done !== 'object') {
      this.progress = { planId: p.id, date: todayStr(), done: {}, cur: null };
      this._saveProgress();
    }
    return this.progress;
  }

  doneSets(item) { return this.prog()?.done[item.uid] || []; }

  /** 目前要做的：{ item, index, setNo } ；全部完成時回傳 null */
  current() {
    const p = this.active;
    const pr = this.prog();
    if (!p || !pr) return null;
    const left = (it) => this.doneSets(it).length < it.sets;
    let idx = p.items.findIndex((it) => it.uid === pr.cur && left(it));
    if (idx < 0) idx = p.items.findIndex(left);
    if (idx < 0) return null;
    const item = p.items[idx];
    return { item, index: idx, setNo: this.doneSets(item).length + 1 };
  }

  itemByUid(uid) { return this.active?.items.find((it) => it.uid === uid) || null; }

  /** 記錄完成一組；回傳這是該項目的第幾組 */
  recordSet(uid, { reps, good, skipped = false }) {
    const pr = this.prog();
    const it = this.itemByUid(uid);
    if (!pr || !it) return 0;
    const arr = (pr.done[uid] ||= []);
    arr.push(skipped ? { reps: 0, good: 0, skipped: true } : { reps, good });
    if (arr.length >= it.sets && pr.cur === uid) pr.cur = null;
    this._saveProgress();
    return arr.length;
  }

  select(uid) {
    const pr = this.prog();
    if (!pr || !this.itemByUid(uid)) return;
    pr.cur = uid;
    this._saveProgress();
  }

  resetProgress() {
    this.progress = {};
    this.prog();
  }

  totals() {
    const p = this.active;
    if (!p) return { setsDone: 0, setsTotal: 0, reps: 0, good: 0 };
    let setsDone = 0, setsTotal = 0, reps = 0, good = 0;
    for (const it of p.items) {
      const d = this.doneSets(it);
      setsTotal += it.sets;
      setsDone += Math.min(d.length, it.sets);
      for (const s of d) { reps += s.reps; good += s.good; }
    }
    return { setsDone, setsTotal, reps, good };
  }
}
