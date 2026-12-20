// 合成 3D 人體骨架動作序列（模擬 MediaPipe 的 world/image landmarks），用來測試辨識、計次與姿勢規則。
// 人體座標系 (f, l, u)：f 前方（躺姿時為頭的方向）、l 左、u 上，右手系。
// 世界座標（MediaPipe 慣例）：x 右、y 下、z 遠離鏡頭；yaw = 0 面向鏡頭、90 = 側面。

const A = { f: 0, l: 0, u: 0 };
const v = (f, l, u) => ({ f, l, u });
const add = (a, b) => v(a.f + b.f, a.l + b.l, a.u + b.u);
const sub = (a, b) => v(a.f - b.f, a.l - b.l, a.u - b.u);
const mul = (a, s) => v(a.f * s, a.l * s, a.u * s);
const dot = (a, b) => a.f * b.f + a.l * b.l + a.u * b.u;
const len = (a) => Math.sqrt(dot(a, a));
const unit = (a) => mul(a, 1 / (len(a) || 1));
const lerp = (a, b, t) => add(a, mul(sub(b, a), t));
const rad = (d) => (d * Math.PI) / 180;

const UA = 0.29, FA = 0.27, TH = 0.44, SH = 0.43, TORSO = 0.5, SHW = 0.19, HPW = 0.13;
const reach = (elbowDeg) => Math.sqrt(UA * UA + FA * FA - 2 * UA * FA * Math.cos(rad(elbowDeg)));

/** 兩節 IK：根部 a、末端 c、段長 l1/l2，hint 為中間關節彎曲方向 */
function ik(a, c, l1, l2, hint) {
  const d = sub(c, a);
  const dist = len(d);
  const dn = mul(d, 1 / dist);
  if (dist >= l1 + l2 - 1e-6) return add(a, mul(dn, l1));
  const x = (l1 * l1 - l2 * l2 + dist * dist) / (2 * dist);
  const h = Math.sqrt(Math.max(0, l1 * l1 - x * x));
  const hp = unit(sub(hint, mul(dn, dot(hint, dn))));
  return add(add(a, mul(dn, x)), mul(hp, h));
}

/** 由上臂方向與肘角做正向運動學；前臂朝 bend 方向彎 */
function fkArm(sh, upperDir, elbowDeg, bend) {
  const u = unit(upperDir);
  const el = add(sh, mul(u, UA));
  const b = unit(sub(bend, mul(u, dot(bend, u))));
  const th = rad(180 - elbowDeg);
  const fd = add(mul(u, Math.cos(th)), mul(b, Math.sin(th)));
  return { el, wr: add(el, mul(fd, FA)) };
}

/**
 * 組出 33 個關鍵點。
 * body: { hip, spine(單位向量), ant(身體前方), lat(身體左方), knees?, ankles, elbows, wrists, heelLift?, shrug? }
 */
function assemble(b) {
  const P = new Array(33);
  const lat = b.lat, ant = b.ant, spine = b.spine;
  const shC = b.shC || add(add(b.hip, mul(spine, TORSO)), mul(spine, b.shrug || 0));
  const headBase = b.shC || add(b.hip, mul(spine, TORSO));
  const sh = [add(shC, mul(lat, SHW)), add(shC, mul(lat, -SHW))];
  const hp = [add(b.hip, mul(lat, HPW)), add(b.hip, mul(lat, -HPW))];
  P[11] = sh[0]; P[12] = sh[1]; P[23] = hp[0]; P[24] = hp[1];
  P[13] = b.elbows[0]; P[14] = b.elbows[1]; P[15] = b.wrists[0]; P[16] = b.wrists[1];
  P[27] = b.ankles[0]; P[28] = b.ankles[1];
  const kneeHint = b.kneeHint || [ant, ant];
  P[25] = ik(hp[0], b.ankles[0], TH, SH, kneeHint[0]);
  P[26] = ik(hp[1], b.ankles[1], TH, SH, kneeHint[1]);
  const footFwd = b.footFwd || v(1, 0, 0); // 腳掌水平朝前（不隨軀幹前傾）
  const down = b.footDown || v(0, 0, -1);
  for (const [an, heel, toe, s] of [[27, 29, 31, 0], [28, 30, 32, 1]]) {
    const lift = (b.heelLift || [0, 0])[s];
    P[heel] = add(add(P[an], mul(footFwd, -0.05)), mul(down, 0.06 - lift));
    P[toe] = add(add(P[an], mul(footFwd, 0.16)), mul(down, 0.07));
  }
  const headUp = b.headDir || spine;
  const earC = add(add(headBase, mul(headUp, 0.2)), mul(ant, 0.02));
  P[7] = add(earC, mul(lat, 0.075)); P[8] = add(earC, mul(lat, -0.075));
  P[0] = add(earC, mul(ant, 0.1));
  for (let i = 1; i <= 6; i++) P[i] = add(P[0], mul(lat, i <= 3 ? 0.03 : -0.03));
  P[9] = add(P[0], v(0, 0, 0)); P[10] = P[9];
  for (const [w, list] of [[15, [17, 19, 21]], [16, [18, 20, 22]]]) for (const i of list) P[i] = P[w];
  return P;
}

// —— 世界座標轉換、雜訊、可見度 ——
function rng(seed) {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
}

function toWorld(P, yawDeg, rand, noise) {
  const t = rad(yawDeg);
  const F = { x: Math.sin(t), y: 0, z: -Math.cos(t) };
  const L = { x: Math.cos(t), y: 0, z: Math.sin(t) };
  const gauss = () => {
    const u1 = Math.max(rand(), 1e-9), u2 = rand();
    return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  };
  const W = P.map((p) => ({
    x: p.f * F.x + p.l * L.x + gauss() * noise,
    y: -p.u + gauss() * noise,
    z: p.f * F.z + p.l * L.z + gauss() * noise,
  }));
  const hc = { x: (W[23].x + W[24].x) / 2, y: (W[23].y + W[24].y) / 2, z: (W[23].z + W[24].z) / 2 };
  return W.map((p) => ({ x: p.x - hc.x, y: p.y - hc.y, z: p.z - hc.z }));
}

const LEFT_IDS = new Set([7, 11, 13, 15, 17, 19, 21, 23, 25, 27, 29, 31]);
function toImage(W, yawDeg) {
  // 側面時遠側可見度較低（模擬遮擋）
  const leftFar = W[11].z > W[12].z;
  return W.map((p, i) => {
    const isLeft = LEFT_IDS.has(i);
    const far = yawDeg > 60 && (isLeft === leftFar) && i !== 0;
    const vis = far ? (i === 7 || i === 8 ? 0.2 : 0.55) : 0.97;
    return { x: 0.5 + p.x / 2.6, y: 0.5 + p.y / 2.6, z: p.z, visibility: vis };
  });
}

// —— 動作產生器：phase(p) 回傳 body；p=0 起始、p=1 動作極值 ——
const F = v(1, 0, 0), L = v(0, 1, 0), U = v(0, 0, 1), D = v(0, 0, -1);
const standingBase = (lean) => ({
  spine: unit(add(mul(U, Math.cos(rad(lean))), mul(F, Math.sin(rad(lean))))),
  ant: unit(add(mul(F, Math.cos(rad(lean))), mul(U, -Math.sin(rad(lean))))),
  lat: L,
});
const sideSign = [1, -1]; // 左 = +l
const ankleY = 0.08;

const GEN = {
  squat: (o) => (p) => {
    const dp = p * (o.depth ?? 1);
    const lean = (8 + 30 * dp) * (o.lean ?? 1);
    const b = standingBase(lean);
    b.hip = v(-0.24 * dp, 0, ankleY + 0.86 - 0.5 * dp);
    b.ankles = sideSign.map((s) => v(0, s * 0.17, ankleY));
    b.kneeHint = sideSign.map((s) => unit(add(F, mul(L, s * (0.3 - (o.valgus || 0) * p * 1.6)))));
    b.heelLift = [(o.heel || 0) * p, (o.heel || 0) * p];
    const shC = add(b.hip, mul(b.spine, TORSO));
    const arms = sideSign.map((s) => fkArm(add(shC, mul(L, s * SHW)), F, 170, U));
    b.elbows = arms.map((a) => a.el); b.wrists = arms.map((a) => a.wr);
    return b;
  },
  deadlift: (o) => (p) => {
    const lean = o.hyper ? -20 + 95 * p : 5 + 70 * p;
    const b = standingBase(lean);
    b.hip = v(-0.3 * p, 0, ankleY + 0.865 - 0.12 * p);
    b.ankles = sideSign.map((s) => v(0, s * 0.14, ankleY));
    const shC = add(b.hip, mul(b.spine, TORSO));
    const barF = 0.06 + (o.barFar || 0) * 0.32 * p;
    const R = reach(172);
    const wr = sideSign.map((s) => {
      const sh = add(shC, mul(L, s * SHW));
      const df = barF - sh.f, dl = s * 0.03;
      const du = -Math.sqrt(Math.max(0.01, R * R - df * df - dl * dl));
      return v(barF, sh.l + dl, sh.u + du);
    });
    b.wrists = wr;
    b.elbows = sideSign.map((s, i) => ik(add(shC, mul(L, s * SHW)), wr[i], UA, FA, mul(F, -1)));
    return b;
  },
  bench: (o) => (p) => {
    const pp = p * (o.shallow ? 0.35 : 1);
    const lat = mul(L, -1); // 仰躺：身體左方 = -l
    const b = { spine: F, ant: U, lat, headDir: F, footFwd: U, footDown: mul(F, -1) };
    b.hip = v(0, 0, 0.5 + (o.hipLift || 0) * 0.22);
    b.ankles = [v(-0.55, -0.24, ankleY), v(-0.55, 0.24, ankleY)];
    b.kneeHint = [unit(v(-0.3, 0, 1)), unit(v(-0.3, 0, 1))];
    const shC = v(0.5, 0, 0.52);
    b.shC = shC;
    b.spine = unit(sub(shC, b.hip));
    const sides = [1, -1].map((k) => mul(lat, k)); // 左、右的外側方向
    const alpha = o.flare ? 88 : 52;
    const wr = [], el = [];
    sides.forEach((out, i) => {
      const sh = add(shC, mul(out, SHW));
      const top = add(add(shC, mul(out, 0.42)), v(-0.01, 0, 0.53));
      const bottom = add(add(shC, mul(out, 0.42)), v(-0.12, 0, 0.17));
      let w = lerp(top, bottom, pp);
      const d = sub(w, sh);
      if (len(d) > UA + FA - 0.004) w = add(sh, mul(unit(d), UA + FA - 0.004));
      wr.push(w);
      const hint = unit(add(add(mul(out, Math.sin(rad(alpha))), mul(F, -Math.cos(rad(alpha)))), mul(U, -0.8)));
      el.push(ik(sh, w, UA, FA, hint));
    });
    b.wrists = wr; b.elbows = el;
    return b;
  },
  ohp: (o) => (p) => {
    const lean = -(o.arch ? 4 + 18 * p : 1 + 3 * p);
    const b = standingBase(lean);
    b.hip = v(0, 0, ankleY + 0.86);
    b.ankles = sideSign.map((s) => v(0, s * 0.15, ankleY));
    const shC = add(b.hip, mul(b.spine, TORSO));
    const topAngle = o.partial ? 135 : 172;
    const wr = [], el = [];
    sideSign.forEach((s) => {
      const sh = add(shC, mul(L, s * SHW));
      const out = mul(L, s);
      const dir = unit(lerp(unit(add(add(mul(F, 0.6), mul(out, 0.3)), mul(U, 0.5))), unit(add(add(mul(F, 0.03), mul(out, 0.12)), U)), p));
      const w = add(sh, mul(dir, reach(55 + (topAngle - 55) * p)));
      wr.push(w);
      el.push(ik(sh, w, UA, FA, unit(add(add(mul(F, 0.5), mul(out, 0.6)), mul(U, -0.6)))));
    });
    b.wrists = wr; b.elbows = el;
    return b;
  },
  curl: (o) => (p) => {
    const lean = o.swing ? 3 - 22 * p : 2;
    const b = standingBase(lean);
    b.hip = v(0, 0, ankleY + 0.86);
    b.ankles = sideSign.map((s) => v(0, s * 0.15, ankleY));
    const shC = add(b.hip, mul(b.spine, TORSO));
    const drift = 4 + (o.drift ? 42 * p : 0);
    const upper = unit(add(mul(D, Math.cos(rad(drift))), mul(F, Math.sin(rad(drift)))));
    const angle = 165 - (o.partial ? 65 : 125) * p;
    const arms = sideSign.map((s) => fkArm(add(shC, mul(L, s * SHW)), add(upper, mul(L, s * 0.08)), angle, F));
    b.elbows = arms.map((a) => a.el); b.wrists = arms.map((a) => a.wr);
    return b;
  },
  lateral: (o) => (p) => {
    const b = standingBase(1);
    b.hip = v(0, 0, ankleY + 0.86);
    b.ankles = sideSign.map((s) => v(0, s * 0.15, ankleY));
    b.shrug = (o.shrug ? 0.075 : 0) * p;
    const shC = add(add(b.hip, mul(b.spine, TORSO)), mul(U, b.shrug));
    const th = 12 + (o.high ? 118 : 78) * p;
    const arms = sideSign.map((s) => {
      const up = unit(add(mul(D, Math.cos(rad(th))), mul(L, s * Math.sin(rad(th)))));
      return fkArm(add(shC, mul(L, s * SHW)), add(up, mul(F, 0.12)), 158, F);
    });
    b.elbows = arms.map((a) => a.el); b.wrists = arms.map((a) => a.wr);
    return b;
  },
  pushup: (o) => (p) => {
    const beta = rad(20 - ((o.shallow ? 5 : 14) * p));
    const lat = L; // 俯臥：身體左方 = +l
    const ank = v(0.05, 0, 0.1);
    const dir = v(Math.cos(beta), 0, Math.sin(beta));
    const shC = add(ank, mul(dir, 1.4));
    let hip = add(ank, mul(dir, 0.88));
    hip = add(hip, mul(U, (o.pike ? 0.16 : 0) - (o.sag ? 0.13 : 0)));
    const spine = unit(sub(shC, hip));
    const b = { hip, spine, ant: D, lat, footFwd: D, footDown: mul(F, -1) };
    b.ankles = [add(ank, mul(lat, 0.1)), add(ank, mul(lat, -0.1))];
    b.kneeHint = [D, D];
    const flare = o.flare ? 88 : 45;
    const wr = [], el = [];
    [1, -1].forEach((k) => {
      const out = mul(lat, k);
      const sh = add(shC, mul(out, SHW));
      const w = add(v(1.3, 0, 0.03), mul(out, 0.26));
      wr.push(w);
      const hint = unit(add(add(mul(out, Math.sin(rad(flare))), mul(F, -Math.cos(rad(flare)))), mul(U, 0.5)));
      el.push(ik(sh, w, UA, FA, hint));
    });
    b.wrists = wr; b.elbows = el;
    b.shC = shC;
    b.headDir = spine;
    return b;
  },
  lunge: (o) => (p) => {
    const lean = o.lean ? 4 + 30 * p : 3;
    const b = standingBase(lean);
    const drop = (o.shallow ? 0.12 : 0.38) * p;
    b.hip = v(-0.03, 0, ankleY + 0.78 - drop);
    b.ankles = [v(0.36, 0.12, ankleY), v(-0.42, -0.12, ankleY + 0.03)];
    b.kneeHint = [F, F];
    b.heelLift = [0, 0.06];
    const shC = add(b.hip, mul(b.spine, TORSO));
    const arms = sideSign.map((s) => fkArm(add(shC, mul(L, s * SHW)), add(D, mul(L, s * 0.1)), 170, F));
    b.elbows = arms.map((a) => a.el); b.wrists = arms.map((a) => a.wr);
    return b;
  },
};

/**
 * 產生一段序列。
 * @returns {Array<{t:number, result:{landmarks:[], worldLandmarks:[]}}>}
 */
export function generate(ex, opts = {}, { yaw = 90, reps = 5, period = 2.4, fps = 12, lead = 1.2, tail = 1.0, noise = 0.005, seed = 7 } = {}) {
  const gen = GEN[ex](opts);
  const rand = rng(seed);
  const frames = [];
  const total = lead + reps * period + tail;
  for (let t = 0; t <= total; t += 1 / fps) {
    const tt = t - lead;
    const p = tt < 0 || tt > reps * period ? 0 : (1 - Math.cos((2 * Math.PI * tt) / period)) / 2;
    const body = gen(p);
    const P = assemble(body);
    const W = toWorld(P, yaw, rand, noise);
    const I = toImage(W, yaw);
    frames.push({ t: Math.round(t * 1000), result: { landmarks: [I], worldLandmarks: [W] } });
  }
  return frames;
}

export const SCENARIOS = [
  // [名稱, 動作, 參數, 拍攝 yaw, 預期動作, 必須出現的錯誤, 不可出現的錯誤]
  ['深蹲・標準（斜側）', 'squat', {}, 45, 'squat', [], ['valgus', 'lean', 'depth', 'heel', 'hips_first']],
  ['深蹲・膝內夾（正面）', 'squat', { valgus: 1 }, 0, 'squat', ['valgus'], []],
  ['深蹲・不夠深（斜側）', 'squat', { depth: 0.5 }, 45, 'squat', ['depth'], ['valgus']],
  ['深蹲・過度前傾（側面）', 'squat', { lean: 2.1 }, 90, 'squat', ['lean'], []],
  ['深蹲・腳跟離地（側面）', 'squat', { heel: 0.07 }, 90, 'squat', ['heel'], []],
  ['硬舉・標準（側面）', 'deadlift', {}, 90, 'deadlift', [], ['bar_far', 'hyperext', 'lockout', 'hips_first']],
  ['硬舉・槓鈴離身（側面）', 'deadlift', { barFar: 1 }, 90, 'deadlift', ['bar_far'], []],
  ['硬舉・頂端後仰（側面）', 'deadlift', { hyper: 1 }, 90, 'deadlift', ['hyperext'], []],
  ['臥推・標準（側面）', 'bench', {}, 90, 'bench', [], ['flare', 'hip_lift', 'depth', 'lockout']],
  ['臥推・標準（斜側）', 'bench', {}, 45, 'bench', [], ['flare', 'hip_lift', 'depth', 'lockout']],
  ['臥推・手肘外開（斜側）', 'bench', { flare: 1 }, 45, 'bench', ['flare'], []],
  ['臥推・抬臀（側面）', 'bench', { hipLift: 1 }, 90, 'bench', ['hip_lift'], []],
  ['臥推・下放不足（側面）', 'bench', { shallow: 1 }, 90, 'bench', ['depth'], []],
  ['肩推・標準（側面）', 'ohp', {}, 90, 'ohp', [], ['arch', 'lockout', 'rom']],
  ['肩推・後仰（側面）', 'ohp', { arch: 1 }, 90, 'ohp', ['arch'], []],
  ['肩推・沒推到頂（側面）', 'ohp', { partial: 1 }, 90, 'ohp', ['lockout'], []],
  ['彎舉・標準（側面）', 'curl', {}, 90, 'curl', [], ['elbow_drift', 'swing', 'lean_back', 'top', 'bottom']],
  ['彎舉・手肘前移（側面）', 'curl', { drift: 1 }, 90, 'curl', ['elbow_drift'], []],
  ['彎舉・晃動借力（側面）', 'curl', { swing: 1 }, 90, 'curl', ['swing'], []],
  ['彎舉・沒彎到頂（側面）', 'curl', { partial: 1 }, 90, 'curl', ['top'], []],
  ['側平舉・標準（正面）', 'lateral', {}, 0, 'lateral', [], ['too_high', 'shrug', 'elbow_bend', 'low', 'swing', 'asym']],
  ['側平舉・舉太高（正面）', 'lateral', { high: 1 }, 0, 'lateral', ['too_high'], []],
  ['側平舉・聳肩（正面）', 'lateral', { shrug: 1 }, 0, 'lateral', ['shrug'], []],
  ['伏地挺身・標準（側面）', 'pushup', {}, 90, 'pushup', [], ['sag', 'pike', 'depth', 'lockout', 'flare']],
  ['伏地挺身・臀部下沉（側面）', 'pushup', { sag: 1 }, 90, 'pushup', ['sag'], []],
  ['伏地挺身・翹臀（側面）', 'pushup', { pike: 1 }, 90, 'pushup', ['pike'], []],
  ['伏地挺身・不夠低（側面）', 'pushup', { shallow: 1 }, 90, 'pushup', ['depth'], []],
  ['弓箭步・標準（側面）', 'lunge', {}, 90, 'lunge', [], ['lean', 'depth', 'knee_fwd']],
  ['弓箭步・上身前傾（側面）', 'lunge', { lean: 1 }, 90, 'lunge', ['lean'], []],
  ['弓箭步・不夠低（側面）', 'lunge', { shallow: 1 }, 90, 'lunge', ['depth'], []],
];
