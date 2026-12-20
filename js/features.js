// 由 MediaPipe 33 個關鍵點計算生物力學特徵
// 世界座標（world landmarks）：公尺、原點為兩髖中點、x 向右、y 向下、z 遠離鏡頭。
// 假設手機直立（畫面的下方 = 重力方向）。
import {
  sub, add, mid, scale, dot, cross, norm, normalize, angleBetween, jointAngle, dist, clamp, DEG,
} from './geometry.js';

const UP = { x: 0, y: -1, z: 0 };
const DOWN = { x: 0, y: 1, z: 0 };
export const VIS_T = 0.5;

// 0 = 左（使用者本人的左側），1 = 右
export const SIDES = [
  { sh: 11, el: 13, wr: 15, hip: 23, kn: 25, an: 27, heel: 29, ft: 31, ear: 7 },
  { sh: 12, el: 14, wr: 16, hip: 24, kn: 26, an: 28, heel: 30, ft: 32, ear: 8 },
];

// 會做平滑化的特徵（純量與 [L,R] 陣列）
const SMOOTH_SCALARS = [
  'torsoIncline', 'torsoLean', 'facingUp', 'yaw', 'hipLineDev', 'hipAboveSh', 'earSh', 'neck',
  'splitStance', 'hipAsym', 'wristDiff', 'wristDiff2d', 'barFwd2d', 'barY2d', 'legLen', 'torsoLen',
];
const SMOOTH_PAIRS = [
  'armFwd', 'elbow', 'knee', 'hip', 'armVert', 'armTorso', 'forearmVert', 'wristH', 'shinLean', 'thigh',
  'valgus', 'heelLift', 'wristFwd', 'forearmTilt2d',
];

/**
 * 由 world / image landmarks 計算單一畫格的原始特徵
 * @param aspect 影像寬高比（寬/高），用來把正規化的 image 座標換成等比例
 */
export function computeRawFeatures(W, I, aspect = 1) {
  const vis = (i) => (I && I[i] && Number.isFinite(I[i].visibility) ? I[i].visibility : 1);
  const midSh = mid(W[11], W[12]);
  const midHip = mid(W[23], W[24]);
  const spine = sub(midSh, midHip);
  const torsoLen = Math.max(norm(spine), 0.15);
  const spineN = scale(spine, 1 / torsoLen);

  // 身體左右軸（指向使用者左側），並與脊椎正交
  let lat = add(normalize(sub(W[11], W[12])), normalize(sub(W[23], W[24])));
  lat = normalize(sub(lat, scale(spineN, dot(lat, spineN))));
  // 身體前方（解剖學前方）：左 × 上 = 前
  const fwdBody = normalize(cross(lat, spineN));
  // 水平前方（以重力為上）
  const fwdH = normalize(cross(lat, UP));

  const f = { pairs: {} };
  f.torsoLen = torsoLen;
  f.torsoIncline = angleBetween(spine, UP); // 0 直立、90 水平
  f.facingUp = dot(fwdBody, UP); // + 仰躺（臉朝上）、- 俯臥
  // 拍攝角度：左右軸與畫面平面的夾角（0 正面、90 側面）
  f.yaw = Math.atan2(Math.abs(lat.z), Math.abs(lat.x)) * DEG;

  // 單鏡頭的深度估計誤差大：前後方向的角度用 2D 投影做上限檢查。
  // 拍攝角 yaw 時，前傾 λ 在畫面上的投影為 atan(tan λ · sin yaw)，反推可得 λ 的合理上限。
  const projFactor = Math.max(Math.sin(f.yaw / DEG), 0.5);
  const img = (i) => ({ x: (I?.[i]?.x ?? 0) * aspect, y: I?.[i]?.y ?? 0 });
  const tilt2d = (a, b) => Math.abs(Math.atan2(b.x - a.x, a.y - b.y)) * DEG; // a→b 與畫面垂直線夾角
  const capBy2d = (deg3d, deg2d) => {
    if (!I) return deg3d;
    const cap = Math.atan(Math.tan(Math.min(deg2d, 89) / DEG) / projFactor) * DEG;
    return Math.sign(deg3d) * Math.min(Math.abs(deg3d), cap);
  };
  const midShI = { x: (img(11).x + img(12).x) / 2, y: (img(11).y + img(12).y) / 2 };
  const midHipI = { x: (img(23).x + img(24).x) / 2, y: (img(23).y + img(24).y) / 2 };
  f.torsoLean3d = Math.atan2(dot(spine, fwdH), dot(spine, UP)) * DEG;
  f.torsoLean = capBy2d(f.torsoLean3d, tilt2d(midHipI, midShI)); // + 前傾、- 後仰
  // 靠近鏡頭的一側（z 較小）
  f.nearSide = (W[11].z + W[23].z) <= (W[12].z + W[24].z) ? 0 : 1;

  const midAnkle = mid(W[27], W[28]);
  const midFoot = mid(midAnkle, mid(W[31], W[32]));
  let legLen = 0;
  for (const S of SIDES) legLen += dist(W[S.hip], W[S.kn]) + dist(W[S.kn], W[S.an]);
  legLen = Math.max(legLen / 2, 0.3);
  f.legLen = legLen;

  const P = (k) => (f[k] = [NaN, NaN]);
  SMOOTH_PAIRS.forEach(P);
  f.visArm = [0, 0];
  f.visLeg = [0, 0];
  // 軀幹（肩＋髖）可見度：髖部出畫面時軀幹角度不可信
  f.visTorso = Math.max(Math.min(vis(11), vis(23)), Math.min(vis(12), vis(24)));
  f.visFoot = [0, 0];

  for (let s = 0; s < 2; s++) {
    const S = SIDES[s];
    const sh = W[S.sh], el = W[S.el], wr = W[S.wr], hp = W[S.hip], kn = W[S.kn], an = W[S.an];
    f.visArm[s] = Math.min(vis(S.sh), vis(S.el), vis(S.wr));
    f.visLeg[s] = Math.min(vis(S.hip), vis(S.kn), vis(S.an));
    f.visFoot[s] = Math.min(vis(S.an), vis(S.heel), vis(S.ft));

    f.elbow[s] = jointAngle(sh, el, wr);
    f.knee[s] = jointAngle(hp, kn, an);
    f.hip[s] = jointAngle(sh, hp, kn);
    const upper = sub(el, sh);
    f.armVert[s] = angleBetween(upper, DOWN); // 上臂與重力：0 下垂、90 水平、180 朝上
    // 上臂前移（彎舉手肘前移用）：以 2D 投影限制深度方向的誤差
    f.armFwd[s] = capBy2d(f.armVert[s], tilt2d(img(S.el), img(S.sh)));
    f.armTorso[s] = angleBetween(upper, sub(hp, sh)); // 上臂與軀幹夾角（外展/前舉）
    f.forearmVert[s] = angleBetween(sub(wr, el), UP); // 前臂偏離垂直（朝上）的角度（3D）
    // 前臂在畫面上偏離垂直的角度：只看鏡頭看得清楚的平面（正面拍＝左右、側面拍＝前後），
    // 避免單鏡頭深度估計的誤差（實測 3D 角度在標準動作上常多算 20–40°）
    f.forearmTilt2d[s] = I ? tilt2d(img(S.el), img(S.wr)) : f.forearmVert[s];
    f.wristH[s] = (sh.y - wr.y) / torsoLen; // 手腕高於肩膀（以軀幹長正規化）
    const shin = sub(kn, an);
    f.shinLean[s] = Math.atan2(dot(shin, fwdH), dot(shin, UP)) * DEG; // + 膝蓋在腳踝前方
    const thighV = sub(kn, hp);
    f.thigh[s] = Math.asin(clamp(thighV.y / Math.max(norm(thighV), 1e-6), -1, 1)) * DEG; // 0 = 大腿水平

    // 膝外翻（內夾）：膝蓋偏離「髖—踝」連線、朝身體中線的距離 / 大腿長
    const ha = sub(an, hp);
    const t = clamp(dot(sub(kn, hp), ha) / Math.max(dot(ha, ha), 1e-6), 0, 1);
    const onLine = add(hp, scale(ha, t));
    const medial = s === 0 ? scale(lat, -1) : lat;
    f.valgus[s] = dot(sub(kn, onLine), medial) / Math.max(norm(thighV), 0.1);

    f.heelLift[s] = W[S.ft].y - W[S.heel].y; // 公尺，+ 腳跟高於腳尖
    f.wristFwd[s] = dot(sub(wr, midFoot), fwdH) / legLen; // + 手腕在腳掌中心前方
  }

  // 髖部偏離「肩—踝」直線（+ 下沉、- 翹高），伏地挺身用
  {
    const line = sub(midAnkle, midSh);
    const t = dot(sub(midHip, midSh), line) / Math.max(dot(line, line), 1e-6);
    const proj = add(midSh, scale(line, t));
    f.hipLineDev = dot(sub(midHip, proj), DOWN) / torsoLen;
  }
  f.hipAboveSh = (midSh.y - midHip.y) / torsoLen; // 臥推：+ 髖部高於肩膀

  // 耳—肩距離（聳肩偵測）
  {
    let s = 0, n = 0;
    for (const S of SIDES) {
      if (vis(S.ear) >= VIS_T && vis(S.sh) >= VIS_T) { s += dist(W[S.ear], W[S.sh]); n++; }
    }
    f.earSh = n ? s / n / torsoLen : NaN;
  }

  // 頸部相對脊椎的屈曲角（矢狀面），+ 低頭、- 抬頭
  {
    const eL = vis(7), eR = vis(8);
    let ear = null;
    if (eL >= VIS_T && eR >= VIS_T) ear = mid(W[7], W[8]);
    else if (eL >= VIS_T || eR >= VIS_T) ear = eL >= eR ? W[7] : W[8];
    if (ear) {
      const projSag = (v) => sub(v, scale(lat, dot(v, lat)));
      const a = normalize(projSag(spine));
      const b = normalize(projSag(sub(ear, midSh)));
      f.neck = Math.atan2(dot(cross(a, b), lat), dot(a, b)) * DEG;
    } else f.neck = NaN;
  }

  // 畫面上（2D）的量測：左右手腕高度差、槓鈴（雙手腕中點）相對腳掌中心的水平距離與高度
  {
    // 手腕是否在畫面內（特寫時舉高的手常出畫面，此時位置是模型猜的）
    const inFrame = (i) => !!I?.[i] && I[i].x > -0.01 && I[i].x < 1.01 && I[i].y > -0.01 && I[i].y < 1.01;
    f.wristIn = [inFrame(15), inFrame(16)];
    // 比例尺取軀幹長與肩寬較大者（正面拍躺姿時軀幹在畫面上會被壓短）
    const torso2d = Math.hypot(midShI.x - midHipI.x, midShI.y - midHipI.y);
    const shW2d = Math.hypot(img(11).x - img(12).x, img(11).y - img(12).y);
    const scale2d = Math.max(torso2d, shW2d, 1e-3);
    f.wristDiff2d = I ? Math.abs(img(15).y - img(16).y) / scale2d : f.wristDiff;
    if (I) {
      const midI = (a, b) => ({ x: (img(a).x + img(b).x) / 2, y: (img(a).y + img(b).y) / 2 });
      const wrI = midI(15, 16);
      const footI = { x: (img(27).x + img(28).x + img(31).x + img(32).x) / 4 };
      // 面向：腳尖在腳跟的哪一側
      const dir = Math.sign((img(31).x - img(29).x) + (img(32).x - img(30).x)) || 1;
      let leg2d = 0;
      for (const S of SIDES) leg2d += Math.hypot(img(S.hip).x - img(S.kn).x, img(S.hip).y - img(S.kn).y) +
        Math.hypot(img(S.kn).x - img(S.an).x, img(S.kn).y - img(S.an).y);
      leg2d = Math.max(leg2d / 2, 1e-3);
      // 斜側面時水平距離會被投影縮短，除以 sin(yaw) 還原
      f.barFwd2d = ((wrI.x - footI.x) * dir) / leg2d / projFactor;
      f.barY2d = wrI.y / leg2d; // 畫面 y 向下：數值變小 = 槓往上
    } else { f.barFwd2d = NaN; f.barY2d = NaN; }
  }

  const ankleSep = sub(W[27], W[28]);
  f.splitStance = Math.abs(dot(ankleSep, fwdH)) / legLen;
  f.frontLeg = dot(ankleSep, fwdH) >= 0 ? 0 : 1;
  f.hipAsym = Math.abs(f.hip[0] - f.hip[1]);
  f.wristDiff = Math.abs(W[15].y - W[16].y) / torsoLen;
  return f;
}

/** 指數移動平均（EMA）平滑化 */
export function smoothFeatures(prev, cur, alpha) {
  if (!prev) return cur;
  const e = (a, b) => (Number.isFinite(a) && Number.isFinite(b) ? a + alpha * (b - a) : b);
  for (const k of SMOOTH_SCALARS) cur[k] = e(prev[k], cur[k]);
  for (const k of SMOOTH_PAIRS) cur[k] = [e(prev[k][0], cur[k][0]), e(prev[k][1], cur[k][1])];
  return cur;
}

/** 依可見度/拍攝角度決定使用哪一側，並計算合併特徵 */
export function deriveFeatures(f, view) {
  const pick = (visArr) => {
    if (view === 'side') {
      // 側面時只信任靠近鏡頭那側（遠側通常被遮擋、是模型推測）
      const n = f.nearSide, o = 1 - n;
      const res = [false, false];
      if (visArr[n] >= 0.3) res[n] = true;
      else if (visArr[o] >= VIS_T) res[o] = true;
      return res;
    }
    return [visArr[0] >= VIS_T, visArr[1] >= VIS_T];
  };
  f.view = view;
  f.useArm = pick(f.visArm);
  f.useLeg = pick(f.visLeg);
  const agg = (arr, use, fn) => {
    const vals = arr.filter((v, i) => use[i] && Number.isFinite(v));
    return vals.length ? fn(vals) : NaN;
  };
  const avg = (v) => v.reduce((a, b) => a + b, 0) / v.length;
  const mn = (v) => Math.min(...v);
  const mx = (v) => Math.max(...v);

  f.elbowAvg = agg(f.elbow, f.useArm, avg);
  f.elbowMin = agg(f.elbow, f.useArm, mn);
  f.armVertAvg = agg(f.armVert, f.useArm, avg);
  f.armVertMax = agg(f.armVert, f.useArm, mx);
  f.armTorsoAvg = agg(f.armTorso, f.useArm, avg);
  f.forearmVertAvg = agg(f.forearmVert, f.useArm, avg);
  f.forearmTilt2dAvg = agg(f.forearmTilt2d, f.useArm, avg);
  f.wristHMax = agg(f.wristH, f.useArm, mx);
  f.wristHAvg = agg(f.wristH, f.useArm, avg);
  f.wristFwdAvg = agg(f.wristFwd, f.useArm, avg);
  f.kneeAvg = agg(f.knee, f.useLeg, avg);
  f.kneeMin = agg(f.knee, f.useLeg, mn);
  f.hipAvg = agg(f.hip, f.useLeg, avg);
  f.thighAvg = agg(f.thigh, f.useLeg, avg);
  f.shinLeanAvg = agg(f.shinLean, f.useLeg, avg);
  // 弓箭步兩腿通常都看得到，直接取兩側最小膝角
  f.kneeLow = Math.min(f.knee[0], f.knee[1]);
  // 彎舉的主動手（彎得較多的那隻）
  const arms = [0, 1].filter((i) => f.useArm[i]);
  f.activeArm = arms.length === 2 ? (f.elbow[0] <= f.elbow[1] ? 0 : 1) : (arms[0] ?? f.nearSide);
  return f;
}

/** 拍攝角度判定（含遲滯，避免來回跳動） */
export function decideView(prevView, yaw) {
  if (!Number.isFinite(yaw)) return prevView || 'front';
  switch (prevView) {
    case 'front': return yaw > 42 ? (yaw > 64 ? 'side' : 'diag') : 'front';
    case 'side': return yaw < 50 ? (yaw < 30 ? 'front' : 'diag') : 'side';
    case 'diag': return yaw < 30 ? 'front' : yaw > 62 ? 'side' : 'diag';
    default: return yaw < 36 ? 'front' : yaw > 58 ? 'side' : 'diag';
  }
}

export const VIEW_LABEL = { front: '正面', diag: '斜側面', side: '側面' };
