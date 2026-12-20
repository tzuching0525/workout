// 向量與角度工具（3D）
export const DEG = 180 / Math.PI;

export const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
export const sub = (a, b) => ({ x: a.x - b.x, y: a.y - b.y, z: a.z - b.z });
export const add = (a, b) => ({ x: a.x + b.x, y: a.y + b.y, z: a.z + b.z });
export const scale = (a, s) => ({ x: a.x * s, y: a.y * s, z: a.z * s });
export const dot = (a, b) => a.x * b.x + a.y * b.y + a.z * b.z;
export const cross = (a, b) => ({
  x: a.y * b.z - a.z * b.y,
  y: a.z * b.x - a.x * b.z,
  z: a.x * b.y - a.y * b.x,
});
export const norm = (a) => Math.hypot(a.x, a.y, a.z);
export const normalize = (a) => {
  const n = norm(a);
  return n < 1e-9 ? { x: 0, y: 0, z: 0 } : scale(a, 1 / n);
};
export const mid = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, z: (a.z + b.z) / 2 });
export const dist = (a, b) => norm(sub(a, b));

/** 兩向量夾角（度） */
export function angleBetween(a, b) {
  const n = norm(a) * norm(b);
  if (n < 1e-9) return NaN;
  return Math.acos(clamp(dot(a, b) / n, -1, 1)) * DEG;
}

/** 以 b 為頂點的關節角 a-b-c（度） */
export function jointAngle(a, b, c) {
  return angleBetween(sub(a, b), sub(c, b));
}

/** 百分位數（忽略非有限值） */
export function percentile(values, p) {
  const arr = values.filter(Number.isFinite).sort((x, y) => x - y);
  if (!arr.length) return NaN;
  const idx = clamp((p / 100) * (arr.length - 1), 0, arr.length - 1);
  const lo = Math.floor(idx), hi = Math.ceil(idx);
  return arr[lo] + (arr[hi] - arr[lo]) * (idx - lo);
}

export const mean = (values) => {
  let s = 0, n = 0;
  for (const v of values) if (Number.isFinite(v)) { s += v; n++; }
  return n ? s / n : NaN;
};
