// 動作辨識：以最近約 3 秒的特徵時間序列，用可解釋的生物力學規則判斷正在做哪個動作。
// 回傳 { id, conf, reason }；id 可為動作 id、'idle'（靜止/準備中）或 null（無法判斷）。
import { percentile, clamp } from './geometry.js';

export const CLASSIFY_WINDOW_MS = 3000;

export function classify(win) {
  if (win.length < 8) return { id: null, conf: 0, reason: '資料不足' };
  const F = win.map((h) => h.f);
  const col = (k) => F.map((f) => f[k]);
  const p = (k, q) => percentile(col(k), q);
  const range = (k) => p(k, 90) - p(k, 10);
  // 某側在多數畫格可見時，該側的變化幅度；取兩側較大者
  const sideRange = (k, useKey) => {
    let best = 0;
    for (let s = 0; s < 2; s++) {
      const vals = F.map((f) => (f[useKey][s] ? f[k][s] : NaN));
      if (vals.filter(Number.isFinite).length < F.length * 0.5) continue;
      best = Math.max(best, percentile(vals, 90) - percentile(vals, 10));
    }
    return best;
  };

  const incMed = p('torsoIncline', 50);
  const incMin = p('torsoIncline', 5);
  const incMax = p('torsoIncline', 95);
  const elbowR = sideRange('elbow', 'useArm');
  const armR = sideRange('armVert', 'useArm');

  // ── 躺姿／俯撐：臥推 vs 伏地挺身 ──
  if (incMed > 60 && incMin > 48) {
    if (elbowR < 25) return { id: 'idle', conf: 0.6, reason: '水平姿勢、手臂靜止' };
    const wristH = p('wristHAvg', 50); // + 手腕高於肩膀（重力方向）
    const facing = p('facingUp', 50);
    let bench = 0, push = 0;
    if (wristH > 0.1) bench += 1; else if (wristH < -0.2) push += 1;
    if (facing > 0.2) bench += 0.6; else if (facing < -0.2) push += 0.6;
    if (bench > push) return { id: 'bench', conf: Math.min(1, 0.5 + bench / 3), reason: '仰躺、手腕在肩上方推起' };
    if (push > bench) return { id: 'pushup', conf: Math.min(1, 0.5 + push / 3), reason: '俯撐、手撐地屈伸手肘' };
    return { id: null, conf: 0, reason: '水平姿勢無法判斷' };
  }

  // ── 站姿（含髖鉸鍊）──
  if (incMin > 40) return { id: null, conf: 0, reason: '軀幹持續前傾，非支援的動作' };
  const kneeR = range('kneeAvg');
  const hipR = range('hipAvg');
  const incR = incMax - incMin;
  const lower = kneeR > 30 || hipR > 35;
  // 上肢動作（肩推、彎舉、側平舉）的手腕相對肩膀會上下移動至少約 0.3 個軀幹長；
  // 背蹲時雙手扶著肩上的槓，手腕幾乎不動，手臂關鍵點的抖動不應被當成上肢動作
  // （實測：槓鈴背蹲曾被誤判為側平舉／肩推）
  const wristTravel = range('wristHAvg');
  const upper = (elbowR > 40 || armR > 35) && !(wristTravel < 0.3);
  if (!lower && !upper) return { id: 'idle', conf: 0.7, reason: '靜止' };

  if (lower && (!upper || hipR > 0.8 * Math.max(elbowR, armR))) {
    const split = p('splitStance', 50);
    const hipAsym = p('hipAsym', 90);
    const kneeLowMin = p('kneeLow', 5);
    if (split > 0.4 || (hipAsym > 40 && kneeLowMin < 130)) {
      return { id: 'lunge', conf: 0.8, reason: '前後分腿、單側髖膝屈曲' };
    }
    // 深蹲 vs 硬舉：看「最低點」（髖角最小的 25% 畫格）的姿勢。
    // 硬舉以髖鉸鍊為主：軀幹前傾大（約 55–80°）、髖角明顯小於膝角；
    // 深蹲軀幹較直立（約 20–50°）、髖膝同時屈曲。另參考整段的膝/髖活動幅度比與手的位置。
    // （以 YouTube 上 14 支深蹲／硬舉示範影片校正；從地板拉起的硬舉膝角也可能 < 100°）
    const hipThr = p('hipAvg', 25);
    const bottom = F.filter((f) => f.hipAvg <= hipThr);
    const med = (k) => percentile(bottom.map((f) => f[k]), 50);
    const incB = med('torsoIncline');
    const gap = med('kneeAvg') - med('hipAvg');
    const ratio = kneeR / Math.max(hipR, 1);
    const c2 = (x) => (Number.isFinite(x) ? clamp(x, -2, 2) : 0);
    // 手的位置：硬舉雙手垂握槓鈴（手腕約在肩下 1 個軀幹長），背蹲／徒手深蹲手在肩膀附近
    const wristB = med('wristHAvg');
    const hinge = c2((incB - 50) / 8) + c2((gap - 22) / 10) + c2((0.75 - ratio) / 0.15) + c2((-0.75 - wristB) / 0.2);
    if (hinge < -0.5) return { id: 'squat', conf: Math.min(1, 0.55 - hinge / 10), reason: '髖膝同時大幅屈曲、軀幹相對直立' };
    if (hinge > 0.5 && incR > 20) return { id: 'deadlift', conf: Math.min(1, 0.55 + hinge / 10), reason: '以髖鉸鍊為主、軀幹前傾大' };
    return { id: null, conf: 0, reason: '下肢動作無法分辨' };
  }

  // 上肢動作
  const armMax = p('armVertMax', 90);
  const wristTop = p('wristHMax', 90);
  if ((armMax > 125 || wristTop > 0.45) && elbowR > 35) {
    return { id: 'ohp', conf: 0.8, reason: '手臂由肩上推至頭頂' };
  }
  if (armR > 35 && elbowR < 40 && armMax > 50 && armMax < 135) {
    return { id: 'lateral', conf: 0.75, reason: '手肘近乎固定、手臂向外抬起' };
  }
  if (elbowR > 45 && armMax < 60) {
    return { id: 'curl', conf: 0.8, reason: '上臂固定、肘關節大幅屈伸' };
  }
  return { id: null, conf: 0, reason: '上肢動作無法分辨' };
}
