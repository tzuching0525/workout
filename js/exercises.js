// 動作定義：標準要點、計次訊號、姿勢錯誤規則
//
// 規則欄位
//   kind     'frame'（每個畫格檢查，需連續 persist 個畫格成立才警示）或 'rep'（每完成一下檢查一次）
//   severity 'error'（紅色，可能受傷或明顯錯誤）/ 'warn'（黃色，技術提醒）
//   views    可判定的拍攝角度：'front' 正面、'diag' 斜側面、'side' 側面
//   needs    'arm' | 'arms2' | 'leg' | 'legs2'：需要看得到的肢體（2 = 兩側都要）
//   limit/step  門檻值；嚴格度每調鬆一級門檻移動 step（判定較寬鬆）
//   test(x, ctx, L)  回傳 true 代表動作有問題；frame 規則 x = 特徵，rep 規則 x = 該下紀錄
//
// 主要依據（詳見 README 與 App 內「動作標準」）：NASM、NSCA、Cleveland Clinic、
// ACE 相關整理、StrongLifts、EliteFTS、Starting Strength 等教練與機構公開的技術指引。

const ALL = ['front', 'diag', 'side'];
const SIDE = ['side', 'diag'];
const FRONT = ['front', 'diag'];
const SH = [11, 12], EL = [13, 14], WR = [15, 16], HIP = [23, 24], KN = [25, 26], AN = [27, 28];
const HEEL = [29, 30];

/** 最近 ms 毫秒內某特徵的變化幅度 */
function recentRange(ctx, key, ms) {
  let lo = Infinity, hi = -Infinity;
  for (const h of ctx.recent(ms)) {
    const v = h.f[key];
    if (Number.isFinite(v)) { lo = Math.min(lo, v); hi = Math.max(hi, v); }
  }
  return hi >= lo ? hi - lo : 0;
}

// —— 共用規則 ——
const swingRule = (msg = '身體晃動借力') => ({
  id: 'swing', kind: 'frame', severity: 'error', views: SIDE, needs: ['arm', 'torso'], persist: 2,
  limit: 12, step: 4,
  desc: '1 秒內軀幹前後擺動 > {L}°',
  test: (f, ctx, L) => recentRange(ctx, 'torsoLean', 1000) > L,
  msg, tip: '核心收緊、上身固定，只動手臂；做不到就減輕重量', joints: [...SH, ...HIP],
});

const hipsRiseFirst = {
  id: 'hips_first', kind: 'frame', severity: 'warn', views: SIDE, needs: 'leg', persist: 2,
  limit: -5, step: -2,
  // 離地時背角維持不變是正確的（Starting Strength）；錯誤是膝蓋伸直的同時胸口往下掉
  desc: '槓上升時 0.5 秒內膝蓋伸直 >12°，同時軀幹反而更前傾 > {L}°',
  fmtAbs: true,
  test: (f, ctx, L) => {
    const p = ctx.ago(500);
    if (!p || !(f.kneeAvg < 150) || !(p.torsoIncline > 25)) return false;
    const dKnee = f.kneeAvg - p.kneeAvg;
    const dHip = f.hipAvg - p.hipAvg;
    const dTorso = p.torsoIncline - f.torsoIncline; // + 胸口抬起、- 胸口下掉
    // 只在槓（手腕）確實往上移動時判定：排除槓還在地上時的預備動作（先抬臀再蹲下就位）
    const barRise = p.barY2d - f.barY2d;
    if (Number.isFinite(barRise) && barRise < 0.03) return false;
    return dKnee > 12 && dHip > 0 && dTorso < L;
  },
  msg: '臀部先抬起來了', tip: '胸口與臀部同時上升，不要變成「早安式」', joints: [...HIP, ...KN],
};

export const EXERCISES = [
  // ───────────────────────── 深蹲 ─────────────────────────
  {
    id: 'squat', name: '深蹲', en: 'Squat',
    camera: '手機放在側前方約 45°、離地約腰高、距離 2–3 公尺，全身入鏡。要檢查膝蓋內夾可改正面。',
    bestViews: ['diag', 'side'],
    signal: (f) => f.kneeAvg, signalName: '膝角', angleJoints: KN,
    minExcursion: 40,
    standards: [
      '雙腳約與髖同寬或略寬，腳尖自然微向外。',
      '下蹲時髖、膝同時彎曲，膝蓋朝腳尖方向移動、不可內夾（膝外翻）。',
      '軀幹與小腿大致平行，背部保持中立、不過度前傾或圓背。',
      '腳跟全程踩穩；腳跟離地通常代表踝關節活動度不足。',
      '深度依個人活動度，一般建議大腿至少接近與地面平行；膝蓋超過腳尖本身不算錯誤。',
      '起身時胸口與臀部同時上升。',
    ],
    rules: [
      {
        id: 'valgus', kind: 'frame', severity: 'error', views: FRONT, needs: 'legs2', persist: 3,
        limit: 0.15, step: 0.05, desc: '膝蓋向內偏離「髖—踝」連線 > 大腿長的 {L}',
        when: (f) => f.kneeAvg < 140,
        test: (f, ctx, L) => Math.max(f.valgus[0], f.valgus[1]) > L,
        msg: '膝蓋內夾！', tip: '膝蓋對齊腳尖方向往外推，臀部出力', joints: KN,
      },
      {
        id: 'lean', kind: 'frame', severity: 'warn', views: SIDE, needs: 'leg', persist: 3,
        limit: 25, step: 8, desc: '軀幹前傾角比小腿前傾角多 > {L}°',
        when: (f) => f.kneeAvg < 150,
        test: (f, ctx, L) => f.torsoLean > 30 && f.torsoLean - f.shinLeanAvg > L,
        msg: '上身過度前傾', tip: '挺胸、核心收緊，軀幹與小腿盡量平行', joints: [...SH, ...HIP],
      },
      {
        id: 'heel', kind: 'frame', severity: 'warn', views: SIDE, needs: 'leg', persist: 4,
        limit: 0.06, step: 0.015, fmt: 'cm', desc: '腳跟比站立時抬高 > {L} 公分',
        when: (f) => f.kneeAvg < 150,
        test: (f, ctx, L) => [0, 1].some((s) => f.useLeg[s] && f.visFoot[s] >= 0.5 &&
          Number.isFinite(ctx.baseline.heelLift[s]) && f.heelLift[s] - ctx.baseline.heelLift[s] > L),
        msg: '腳跟離地', tip: '重心放在腳掌中後段，腳跟踩穩', joints: HEEL,
      },
      {
        id: 'asym', kind: 'frame', severity: 'warn', views: ['front'], needs: 'legs2', persist: 4,
        limit: 20, step: 6, desc: '左右膝角差 > {L}°',
        when: (f) => f.kneeAvg < 140,
        test: (f, ctx, L) => Math.abs(f.knee[0] - f.knee[1]) > L,
        msg: '左右不對稱、重心偏移', tip: '兩腳平均出力，骨盆保持水平', joints: [...HIP, ...KN],
      },
      hipsRiseFirst,
      {
        id: 'depth', kind: 'rep', severity: 'warn', views: SIDE, needs: 'leg',
        limit: 20, step: 10, desc: '最低點大腿仍高於水平 > {L}°',
        test: (r, ctx, L) => r.atMin.thighAvg > L,
        msg: '蹲得不夠深', tip: '大腿至少接近與地面平行（依自身活動度）', joints: [...HIP, ...KN],
      },
    ],
    sources: [
      ['NASM – Biomechanics of the Squat', 'https://blog.nasm.org/biomechanics-of-the-squat'],
      ['NASM – Squat Form', 'https://blog.nasm.org/ces/squat-form/'],
      ['BarBend – Squat Mistakes', 'https://barbend.com/squat-mistakes'],
    ],
  },

  // ───────────────────────── 硬舉 ─────────────────────────
  {
    id: 'deadlift', name: '硬舉', en: 'Deadlift / RDL',
    camera: '手機放在正側面、離地約膝蓋到腰的高度，全身與槓鈴都要入鏡。',
    bestViews: ['side'],
    signal: (f) => f.hipAvg, signalName: '髖角', angleJoints: HIP,
    minExcursion: 35,
    standards: [
      '槓鈴位於腳掌中心正上方，全程貼近小腿與大腿移動。',
      '以髖關節鉸鍊（hip hinge）為主，背部保持中立、不圓背。',
      '離地時胸口與臀部同時上升，避免臀部先抬起。',
      '頂端髖、膝完全伸直站穩即可，不要刻意後仰。',
      '頸部保持中立，視線看向前下方。',
    ],
    rules: [
      {
        id: 'bar_far', kind: 'frame', severity: 'error', views: SIDE, needs: 'arm', persist: 3,
        limit: 0.22, step: 0.05, desc: '畫面上手腕（槓鈴）水平偏離腳掌中心 > 腿長的 {L}',
        when: (f) => f.torsoIncline > 25,
        test: (f, ctx, L) => Math.abs(f.barFwd2d) > L,
        msg: '槓鈴離身體太遠', tip: '槓鈴貼著腿上下，保持在腳掌中心正上方', joints: [...WR, ...AN],
      },
      {
        id: 'hyperext', kind: 'frame', severity: 'warn', views: SIDE, needs: 'leg', persist: 3,
        limit: 12, step: 5, desc: '頂端軀幹後仰 > {L}°',
        when: (f) => f.hipAvg > 160,
        test: (f, ctx, L) => f.torsoLean < -L,
        msg: '頂端過度後仰', tip: '站直、夾臀即可，不要把上身往後仰', joints: [...SH, ...HIP],
      },
      {
        id: 'neck', kind: 'frame', severity: 'warn', views: SIDE, needs: 'leg', persist: 4,
        limit: 30, step: 10, desc: '頭頸相對脊椎上抬 > {L}°（或低垂過多）',
        when: (f) => f.torsoIncline > 30 && Number.isFinite(f.neck),
        test: (f, ctx, L) => f.neck < -L || f.neck > L + 20,
        msg: '頸部沒有保持中立', tip: '視線看向前下方，頭與背部成一直線', joints: [0, 7, 8],
      },
      hipsRiseFirst,
      {
        id: 'lockout', kind: 'rep', severity: 'warn', views: SIDE, needs: 'leg',
        limit: 155, step: -6, desc: '頂端髖角 < {L}°',
        test: (r, ctx, L) => r.primaryMax < L,
        msg: '頂端沒有站直', tip: '髖部完全伸展、夾緊臀部完成動作', joints: HIP,
      },
    ],
    sources: [
      ['NSCA – The Deadlift and Its Application', 'https://www.nsca.com/education/articles/tsac-report/the-deadlift-and-its-application-to-overall-performance/'],
      ['NSCA – Romanian Deadlift (RDL)', 'https://www.nsca.com/education/articles/kinetic-select/romanian-deadlift-rdl/'],
      ['Starting Strength – Hips Rising Early', 'https://startingstrength.com/training/hips-rising-early-in-the-deadlift'],
    ],
  },

  // ───────────────────────── 臥推 ─────────────────────────
  {
    id: 'bench', name: '臥推', en: 'Bench Press',
    camera: '手機放在臥推椅斜側 45°（最佳）或正側面、高度約與椅面同高，上半身與手臂完整入鏡。',
    bestViews: ['diag', 'side'],
    signal: (f) => f.elbowAvg, signalName: '肘角', angleJoints: EL,
    minExcursion: 40,
    standards: [
      '臀部、上背、雙腳全程與椅面／地面接觸。',
      '手肘與軀幹約呈 45–75°，避免 90° 外開（肩關節壓力大）。',
      '底部時前臂垂直地面，手腕位於手肘正上方。',
      '槓鈴下放輕觸胸口（約乳頭線）再推起。',
      '推起至手臂伸直，槓鈴保持水平、左右平均。',
    ],
    rules: [
      {
        id: 'hip_lift', kind: 'frame', severity: 'error', views: SIDE, needs: 'leg', persist: 3,
        limit: 0.3, step: 0.08, desc: '髖部高於肩膀 > 軀幹長的 {L}',
        test: (f, ctx, L) => f.hipAboveSh > L,
        msg: '臀部離開椅面', tip: '臀部、上背與雙腳保持接觸，用腿推地但不抬臀', joints: HIP,
      },
      {
        id: 'tilt', kind: 'frame', severity: 'warn', views: FRONT, needs: 'arms2', persist: 3,
        limit: 0.12, step: 0.04, desc: '畫面上兩手腕高度差 > 軀幹長（或肩寬）的 {L}',
        when: (f) => f.wristIn[0] && f.wristIn[1],
        test: (f, ctx, L) => f.wristDiff2d > L,
        msg: '槓鈴左右不平衡', tip: '兩手同步推起，槓鈴保持水平', joints: WR,
      },
      {
        id: 'forearm', kind: 'frame', severity: 'warn', views: ALL, needs: 'arm', persist: 3,
        limit: 25, step: 8, desc: '下半段前臂在畫面上偏離垂直 > {L}°',
        when: (f) => f.elbowAvg < 115,
        test: (f, ctx, L) => f.forearmTilt2dAvg > L,
        msg: '前臂沒有垂直', tip: '手腕在手肘正上方，前臂垂直地面', joints: [...EL, ...WR],
      },
      {
        id: 'flare', kind: 'rep', severity: 'error', views: FRONT, needs: 'arm',
        limit: 80, step: 6, desc: '最低點上臂與軀幹夾角 > {L}°',
        test: (r, ctx, L) => r.atMin.armTorsoAvg > L,
        msg: '手肘外開太多', tip: '手肘與身體約呈 45–75°，保護肩關節', joints: [...SH, ...EL],
      },
      {
        // 斜側面量到的肘角偏大（標準示範實測可到 117°），只在正側面判定
        id: 'depth', kind: 'rep', severity: 'warn', views: ['side'], needs: 'arm',
        limit: 112, step: 10, desc: '最低點肘角 > {L}°',
        test: (r, ctx, L) => r.primaryMin > L,
        msg: '下放不夠深', tip: '槓鈴輕觸胸口再推起', joints: EL,
      },
      {
        id: 'lockout', kind: 'rep', severity: 'warn', views: ALL, needs: 'arm',
        limit: 138, step: -6, desc: '頂端肘角 < {L}°',
        test: (r, ctx, L) => r.primaryMax < L,
        msg: '推起時手臂沒有伸直', tip: '推到手臂伸直再下放', joints: EL,
      },
    ],
    sources: [
      ['NASM – Bench Press Form', 'https://blog.nasm.org/bench-press-form'],
      ['NASM – Elbow Position in the Bench Press', 'https://blog.nasm.org/uncategorized/elbow-position-bench-press'],
      ['EliteFTS – Four Essential Bench Cues', 'https://elitefts.com/blogs/training/mastering-the-bench-press-a-breakdown-of-four-essential-cues'],
      ['Cleveland Clinic – Bench Press Form', 'https://health.clevelandclinic.org/bench-press-form'],
      ['StrongLifts – Bench Press', 'https://stronglifts.com/bench-press/'],
    ],
  },

  // ───────────────────────── 肩推 ─────────────────────────
  {
    id: 'ohp', name: '肩推', en: 'Overhead Press',
    camera: '手機放在正側面或斜側 45°，全身（含舉高的手）入鏡；檢查左右平衡可改正面。',
    bestViews: ['side', 'diag'],
    signal: (f) => f.elbowAvg, signalName: '肘角', angleJoints: EL,
    minExcursion: 40,
    standards: [
      '收緊核心與臀部，腰椎保持中立，不要後仰成「斜上推」。',
      '起始時前臂垂直、手腕在手肘正上方。',
      '槓鈴／啞鈴接近垂直路徑上推，頂端位於頭部與腳掌中心正上方。',
      '頂端手臂完全伸直，下放至約下巴／鎖骨高度。',
      '兩手同步、高度一致。',
    ],
    rules: [
      {
        id: 'arch', kind: 'frame', severity: 'error', views: SIDE, needs: 'torso', persist: 3,
        limit: 10, step: 4, desc: '軀幹後仰 > {L}°',
        test: (f, ctx, L) => f.torsoLean < -L,
        msg: '腰部過度後仰', tip: '收緊核心與臀部、肋骨下沉，身體保持直立', joints: [...SH, ...HIP],
      },
      {
        id: 'uneven', kind: 'frame', severity: 'warn', views: FRONT, needs: 'arms2', persist: 3,
        limit: 0.15, step: 0.05, desc: '畫面上兩手腕高度差 > 軀幹長（或肩寬）的 {L}',
        when: (f) => f.wristIn[0] && f.wristIn[1],
        test: (f, ctx, L) => f.wristDiff2d > L,
        msg: '左右手高度不一致', tip: '兩手同步推起', joints: WR,
      },
      {
        id: 'forearm', kind: 'frame', severity: 'warn', views: ALL, needs: 'arm', persist: 3,
        limit: 25, step: 8, desc: '推起過程前臂在畫面上偏離垂直 > {L}°',
        when: (f) => f.elbowAvg < 130,
        test: (f, ctx, L) => f.forearmTilt2dAvg > L,
        msg: '手腕沒有在手肘正上方', tip: '前臂保持垂直，力量才能直線往上傳', joints: [...EL, ...WR],
      },
      {
        id: 'lockout', kind: 'rep', severity: 'warn', views: ALL, needs: 'arm',
        limit: 145, step: -6, desc: '頂端肘角 < {L}°',
        test: (r, ctx, L) => r.primaryMax < L,
        msg: '沒有推到頂', tip: '手臂完全伸直，重量在頭部正上方', joints: [...EL, ...WR],
      },
      {
        id: 'rom', kind: 'rep', severity: 'warn', views: ALL, needs: 'arm',
        limit: 105, step: 10, desc: '最低點肘角 > {L}°',
        test: (r, ctx, L) => r.primaryMin > L,
        msg: '下放不足', tip: '下放到約下巴／鎖骨高度', joints: EL,
      },
    ],
    sources: [
      ['BarBend – Overhead Press Mistakes', 'https://barbend.com/overhead-press-mistakes-fixes/'],
      ['StrongLifts – Overhead Press', 'https://stronglifts.com/overhead-press/'],
      ['Built With Science – OHP Mistakes', 'https://builtwithscience.com/fitness-tips/overhead-press-mistakes/'],
    ],
  },

  // ───────────────────────── 二頭彎舉 ─────────────────────────
  {
    id: 'curl', name: '二頭彎舉', en: 'Biceps Curl',
    camera: '手機放在正側面或斜側 45°，上半身與手臂、髖部完整入鏡（正面拍只能計次與檢查伸直）。',
    bestViews: ['side', 'diag'],
    signal: (f) => f.elbowMin, signalName: '肘角', angleJoints: EL,
    minExcursion: 50,
    standards: [
      '上臂貼近身體兩側固定，只有前臂移動。',
      '軀幹保持穩定，不前後擺動借力。',
      '從手臂接近伸直開始，彎舉到啞鈴接近肩膀。',
      '下放時控制速度，手臂接近伸直但不鎖死。',
    ],
    rules: [
      {
        id: 'elbow_drift', kind: 'frame', severity: 'warn', views: SIDE, needs: 'arm', persist: 3,
        limit: 30, step: 8, desc: '上臂偏離垂直 > {L}°',
        test: (f, ctx, L) => f.armFwd[f.activeArm] > L,
        msg: '手肘往前移了', tip: '上臂貼緊身體兩側，只有前臂移動', joints: [...SH, ...EL],
      },
      swingRule('身體晃動借力'),
      {
        id: 'lean_back', kind: 'frame', severity: 'error', views: SIDE, needs: 'torso', persist: 3,
        limit: 12, step: 4, desc: '上身後仰 > {L}°',
        test: (f, ctx, L) => f.torsoLean < -L,
        msg: '上身後仰借力', tip: '核心收緊站直；後仰代表重量太重', joints: [...SH, ...HIP],
      },
      {
        id: 'top', kind: 'rep', severity: 'warn', views: SIDE, needs: 'arm',
        limit: 82, step: 10, desc: '最高點肘角 > {L}°',
        test: (r, ctx, L) => r.primaryMin > L,
        msg: '沒有彎到頂', tip: '把啞鈴彎舉到接近肩膀', joints: EL,
      },
      {
        id: 'bottom', kind: 'rep', severity: 'warn', views: ALL, needs: 'arm',
        limit: 138, step: -8, desc: '最低點肘角 < {L}°',
        test: (r, ctx, L) => r.primaryMax < L,
        msg: '下放沒有伸直', tip: '下放到手臂接近伸直（不需鎖死）', joints: EL,
      },
    ],
    sources: [
      ['LIVESTRONG – Biceps Curl Mistakes', 'https://www.livestrong.com/article/13722123-biceps-curl-mistakes/'],
      ['Peloton – Biceps Curl', 'https://www.onepeloton.com/en-AU/blog/biceps-curl'],
      ['Nike – The Perfect Biceps Curl', 'https://www.nike.com/a/good-form-the-perfect-bicep-curl'],
    ],
  },

  // ───────────────────────── 側平舉 ─────────────────────────
  {
    id: 'lateral', name: '側平舉', en: 'Lateral Raise',
    camera: '手機放在正前方，上半身與雙手完整入鏡（正面最能看出聳肩與左右差異）。',
    bestViews: ['front', 'diag'],
    signal: (f) => f.armVertAvg, signalName: '上臂抬起角', angleJoints: SH,
    minExcursion: 35,
    standards: [
      '手肘保持微彎且角度固定（約 10–30°）。',
      '手臂往兩側抬到約與肩同高即可，不需更高。',
      '肩胛下沉，肩膀遠離耳朵，避免用斜方肌聳肩代償。',
      '軀幹穩定，不擺動借力；先用輕重量建立動作。',
    ],
    rules: [
      {
        id: 'too_high', kind: 'frame', severity: 'warn', views: FRONT, needs: 'arm', persist: 3,
        limit: 105, step: 8, desc: '上臂抬起角 > {L}°',
        test: (f, ctx, L) => f.armVertMax > L,
        msg: '舉太高了', tip: '手臂抬到約與肩同高即可', joints: [...SH, ...EL],
      },
      {
        id: 'elbow_bend', kind: 'frame', severity: 'warn', views: FRONT, needs: 'arm', persist: 3,
        limit: 130, step: -10, desc: '舉起時肘角 < {L}°',
        when: (f) => f.armVertAvg > 45,
        test: (f, ctx, L) => f.elbowAvg < L,
        msg: '手肘彎曲太多', tip: '手肘微彎並固定，不要變成上提', joints: EL,
      },
      {
        id: 'shrug', kind: 'frame', severity: 'error', views: FRONT, needs: 'arm', persist: 3,
        // 手臂抬到水平時肩膀關鍵點會自然上移（肩胛上旋），標準動作實測約為靜止時的 0.77–0.85
        limit: 0.72, step: -0.06, desc: '耳—肩距離縮短至靜止時的 {L} 以下',
        when: (f, ctx) => f.armVertAvg > 60 && Number.isFinite(ctx.baseline.earSh),
        test: (f, ctx, L) => f.earSh / ctx.baseline.earSh < L,
        msg: '聳肩了！', tip: '肩胛下沉，肩膀遠離耳朵', joints: [7, 8, ...SH],
      },
      swingRule('身體擺動借力'),
      {
        id: 'low', kind: 'rep', severity: 'warn', views: FRONT, needs: 'arm',
        limit: 65, step: -8, desc: '最高點上臂抬起角 < {L}°',
        test: (r, ctx, L) => r.primaryMax < L,
        msg: '舉得不夠高', tip: '抬到接近肩膀高度（上臂約與地面平行）', joints: [...SH, ...EL],
      },
      {
        id: 'asym', kind: 'rep', severity: 'warn', views: FRONT, needs: 'arms2',
        limit: 20, step: 6, desc: '最高點左右上臂角度差 > {L}°',
        test: (r, ctx, L) => Math.abs(r.atMax.armVert[0] - r.atMax.armVert[1]) > L,
        msg: '兩手高度不一致', tip: '兩側同步抬起到相同高度', joints: EL,
      },
    ],
    sources: [
      ['Experience Life – Break It Down: The Lateral Raise', 'https://experiencelife.lifetime.life/article/break-it-down-the-lateral-raise/'],
      ['Garage Gym Reviews – Lateral Raises', 'https://www.garagegymreviews.com/lateral-raises'],
      ['Peloton – Lateral Raises', 'https://www.onepeloton.com/blog/lateral-raises'],
    ],
  },

  // ───────────────────────── 伏地挺身 ─────────────────────────
  {
    id: 'pushup', name: '伏地挺身', en: 'Push-up',
    camera: '手機放在地上正側面（或斜側 45°，可多檢查手肘外開）、距離約 2 公尺，頭到腳跟完整入鏡。',
    bestViews: ['side'],
    signal: (f) => f.elbowAvg, signalName: '肘角', angleJoints: EL,
    minExcursion: 35,
    standards: [
      '頭、肩、髖、膝、踝成一直線，像平板支撐。',
      '臀部不下沉也不翹高，收緊腹部與臀部。',
      '手肘與身體約呈 45°，不要 90° 外開。',
      '下放到胸口接近地面（手肘至少 90°），再推到手臂伸直。',
      '頸部保持中立，不低頭也不抬頭。',
    ],
    rules: [
      {
        id: 'sag', kind: 'frame', severity: 'error', views: SIDE, needs: 'leg', persist: 3,
        limit: 0.12, step: 0.04, desc: '髖部低於肩—踝連線 > 軀幹長的 {L}',
        test: (f, ctx, L) => f.hipLineDev > L,
        msg: '臀部下沉！', tip: '收緊腹部與臀部，頭到腳跟成一直線', joints: HIP,
      },
      {
        id: 'pike', kind: 'frame', severity: 'warn', views: SIDE, needs: 'leg', persist: 3,
        limit: 0.18, step: 0.05, desc: '髖部高於肩—踝連線 > 軀幹長的 {L}',
        test: (f, ctx, L) => f.hipLineDev < -L,
        msg: '臀部翹太高', tip: '臀部放低，身體保持一直線', joints: HIP,
      },
      {
        id: 'head', kind: 'frame', severity: 'warn', views: SIDE, needs: 'arm', persist: 4,
        limit: 45, step: 10, desc: '頭部相對脊椎低垂 > {L}°',
        when: (f) => Number.isFinite(f.neck),
        test: (f, ctx, L) => f.neck > L,
        msg: '頭部下垂', tip: '頸部保持中立，視線看手前方的地面', joints: [0, 7, 8],
      },
      {
        id: 'depth', kind: 'rep', severity: 'warn', views: SIDE, needs: 'arm',
        limit: 100, step: 10, desc: '最低點肘角 > {L}°',
        test: (r, ctx, L) => r.primaryMin > L,
        msg: '下得不夠低', tip: '胸口接近地面，手肘至少彎到 90°', joints: EL,
      },
      {
        id: 'lockout', kind: 'rep', severity: 'warn', views: ALL, needs: 'arm',
        limit: 150, step: -6, desc: '頂端肘角 < {L}°',
        test: (r, ctx, L) => r.primaryMax < L,
        msg: '撐起時手臂沒伸直', tip: '推到手臂伸直再下一下', joints: EL,
      },
      {
        id: 'flare', kind: 'rep', severity: 'warn', views: FRONT, needs: 'arm',
        limit: 75, step: 6, desc: '最低點上臂與軀幹夾角 > {L}°',
        test: (r, ctx, L) => r.atMin.armTorsoAvg > L,
        msg: '手肘外開過大', tip: '手肘與身體約呈 45°', joints: [...SH, ...EL],
      },
    ],
    sources: [
      ['NASM – Push-up (Exercise Library)', 'https://www.nasm.org/resource-center/exercise-library/push-up'],
      ['NASM – Proper Push-up Form Guide', 'https://www.nasm.org/resource-center/blog/training/proper-push-up-form-and-technique-a-complete-guide'],
      ["Tom's Guide – Common Push-up Mistakes", 'https://www.tomsguide.com/wellness/fitness/im-a-personal-trainer-these-are-the-3-most-common-push-up-mistakes-i-see-and-how-to-fix-them'],
    ],
  },

  // ───────────────────────── 弓箭步 ─────────────────────────
  {
    id: 'lunge', name: '弓箭步', en: 'Lunge',
    camera: '手機放在正側面看步幅與軀幹；正面可檢查前膝是否內夾。',
    bestViews: ['side', 'diag'],
    signal: (f) => f.kneeLow, signalName: '前膝角', angleJoints: KN,
    minExcursion: 28,
    standards: [
      '軀幹保持直立、核心收緊。',
      '下蹲到前後膝約呈 90°，後膝接近地面。',
      '前膝對齊腳尖（第二、三趾）方向，不可內夾。',
      '前膝大約位於腳踝上方，步幅過小會讓膝蓋過度前移。',
    ],
    rules: [
      {
        id: 'lean', kind: 'frame', severity: 'warn', views: SIDE, needs: 'leg', persist: 3,
        limit: 20, step: 6, desc: '軀幹前後傾斜 > {L}°',
        when: (f) => f.kneeLow < 140,
        test: (f, ctx, L) => Math.abs(f.torsoLean) > L,
        msg: '上身沒有保持直立', tip: '挺胸、核心收緊，上身垂直下蹲', joints: [...SH, ...HIP],
      },
      {
        id: 'valgus', kind: 'frame', severity: 'error', views: FRONT, needs: 'legs2', persist: 3,
        limit: 0.15, step: 0.05, desc: '前膝向內偏離「髖—踝」連線 > 大腿長的 {L}',
        when: (f) => f.kneeLow < 140,
        test: (f, ctx, L) => f.valgus[f.frontLeg] > L,
        msg: '前膝內夾！', tip: '前膝對齊第二、三腳趾方向', joints: KN,
      },
      {
        id: 'knee_fwd', kind: 'frame', severity: 'warn', views: SIDE, needs: 'legs2', persist: 3,
        limit: 40, step: 8, desc: '前腳小腿前傾 > {L}°',
        when: (f) => f.kneeLow < 120,
        test: (f, ctx, L) => f.shinLean[f.frontLeg] > L,
        msg: '前膝過度前移', tip: '步幅大一點，前膝約在腳踝正上方', joints: KN,
      },
      {
        id: 'depth', kind: 'rep', severity: 'warn', views: SIDE, needs: 'leg',
        limit: 110, step: 10, desc: '最低點前膝角 > {L}°',
        test: (r, ctx, L) => r.primaryMin > L,
        msg: '蹲得不夠低', tip: '前後膝都彎到約 90°', joints: KN,
      },
    ],
    sources: [
      ['NSCA PTQ – The Undervalued Lunge (PDF)', 'https://dxpprod.nsca.com/contentassets/24dd7222ed1b4caeb8a0a46b81bd11f3/ptq-4.4.9-the-undervalued-lunge.pdf'],
      ['Cleveland Clinic – Lunges', 'https://health.clevelandclinic.org/lunges-muscles-worked'],
      ['Peloton – How to Do Lunges', 'https://www.onepeloton.com/blog/how-to-do-lunges'],
    ],
  },
];

export const EX_BY_ID = Object.fromEntries(EXERCISES.map((e) => [e.id, e]));

/** 依嚴格度計算門檻：looseness = -1 嚴格、0 標準、+1 寬鬆 */
export const ruleLimit = (rule, looseness) => rule.limit + looseness * (rule.step || 0);

export function describeRule(rule, looseness = 0) {
  let L = ruleLimit(rule, looseness);
  if (rule.fmtAbs) L = Math.abs(L); // 門檻為負值的規則，說明文字顯示絕對值
  let txt;
  if (rule.fmt === 'cm') txt = (L * 100).toFixed(1);
  else if (Math.abs(L) < 2) txt = `${Math.round(L * 100)}%`;
  else txt = `${Math.round(L * 10) / 10}`;
  return rule.desc.replaceAll('{L}', txt);
}
