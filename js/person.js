// 多人畫面：只追蹤「最靠近鏡頭的人」
//
// 主追蹤器（單人模式，準確且快）每格追蹤一個人；另有一個多人偵察（scout，每秒約一次，
// 或主追蹤器位置突然跳開時）看畫面裡所有人，由 PersonTracker 決定該追誰：
//   • 選最近的人；已在追蹤的人不會因為別人短暫走到前面就被換掉——
//     別人必須「明顯更近」並持續 SWITCH_MS 以上才會改追蹤他。
//   • 追蹤的人暫時離開畫面（去放槓、喝水、走到手機前）時，不會改去追比他遠的旁人，
//     只接受回到原位附近、或至少和原本一樣近的人；超過 KEEP_MS 都沒回來才接受其他人。
// 若主追蹤器追到的不是該追的人，PoseEngine 會把其他人遮住重新偵測一次，把它導回正確的人。
//
// 遠近的估計：同一段骨頭在畫面上的長度 ÷ 實際長度（世界座標，公尺）≈ 焦距 ÷ 距離。
// 骨頭朝向鏡頭時畫面上會變短，所以取比值第二大的那段（最接近與畫面平行、又不受單一誤差影響）。

const BONES = [
  [11, 12], [23, 24], [11, 23], [12, 24], [23, 25], [24, 26], [25, 27], [26, 28], [11, 13], [12, 14],
];
const NEARER = 1.15;     // 別人的尺寸要大於目前追蹤者的 1.15 倍才算「明顯更近」
const SWITCH_MS = 1200;  // 而且要持續這麼久才換人（路人從前面走過去不會搶走追蹤）
const MATCH_M = 0.6;     // 與上一次位置相差 0.6 公尺以內視為同一個人
const KEEP_MS = 20000;   // 追蹤的人消失後，這段時間內只接受「回到原位」或「一樣近」的人
const RETURN_M = 1.0;    // 回到原位：與消失前的位置相差 1 公尺以內
const SAME_SIZE = 0.85;  // 一樣近：尺寸至少是原追蹤者的 85%

/** 畫面尺寸 / 實際尺寸（與距離成反比）；aspect = 影像寬/高，讓 x、y 同一比例 */
export function personScale(I, W, aspect = 1) {
  const r = [];
  for (const [a, b] of BONES) {
    if (!I[a] || !I[b] || !W[a] || !W[b]) continue;
    const real = Math.hypot(W[a].x - W[b].x, W[a].y - W[b].y, W[a].z - W[b].z);
    if (real < 0.05) continue;
    r.push(Math.hypot((I[a].x - I[b].x) * aspect, I[a].y - I[b].y) / real);
  }
  if (!r.length) return 0;
  r.sort((x, y) => y - x);
  return r.length >= 3 ? r[1] : r[0];
}

function center(I, aspect) {
  return { x: ((I[23].x + I[24].x) / 2) * aspect, y: (I[23].y + I[24].y) / 2 };
}

/** 兩組關鍵點是否為同一個人（兩髖中點相距 < m 公尺） */
export function samePerson(A, B, aspect = 1, m = 0.35) {
  if (!A?.I?.[24] || !B?.I?.[24]) return false;
  const a = center(A.I, aspect), b = center(B.I, aspect);
  const s = Math.max(personScale(A.I, A.W, aspect), personScale(B.I, B.W, aspect), 1e-6);
  return Math.hypot(a.x - b.x, a.y - b.y) / s < m;
}

/** 關鍵點的外框（正規化座標） */
export function bbox(I) {
  let x0 = 1, y0 = 1, x1 = 0, y1 = 0;
  for (const p of I) {
    if ((p.visibility ?? 1) < 0.3) continue;
    x0 = Math.min(x0, p.x); y0 = Math.min(y0, p.y); x1 = Math.max(x1, p.x); y1 = Math.max(y1, p.y);
  }
  return { x0: Math.max(0, x0), y0: Math.max(0, y0), x1: Math.min(1, x1), y1: Math.min(1, y1) };
}

export class PersonTracker {
  constructor() { this.reset(); }

  reset() {
    this.cur = null;          // { c, s }：目前追蹤者的位置與尺寸
    this.lastSeenT = -Infinity;
    this.refScale = NaN;      // 目前追蹤者的尺寸（緩慢更新）
    this.challengerSince = null;
  }

  hasTarget(t) { return !!this.cur && t - this.lastSeenT < KEEP_MS; }

  _dist(c, s) { return Math.hypot(c.x - this.cur.c.x, c.y - this.cur.c.y) / Math.max(s, this.cur.s, 1e-6); }

  /** P 是否延續目前追蹤的人（位置連續） */
  continues(P, aspect) {
    if (!P?.I?.[24] || !this.cur) return false;
    return this._dist(center(P.I, aspect), personScale(P.I, P.W, aspect)) < MATCH_M;
  }

  /**
   * 由畫面中所有人（[{I, W}]）決定要追蹤誰
   * @returns {{ index: number, switched: boolean }} index = -1：沒有該追蹤的人；switched：換成另一個人
   */
  decide(list, t, aspect = 1) {
    const cands = [];
    list.forEach((p, i) => { if (p?.I?.[24] && p?.W?.[24]) cands.push({ i, s: personScale(p.I, p.W, aspect), c: center(p.I, aspect) }); });
    if (!cands.length) return { index: -1, switched: false };
    const nearest = cands.reduce((a, b) => (b.s > a.s ? b : a));
    const recent = this.hasTarget(t);

    let same = null;
    if (recent) {
      let best = Infinity;
      for (const c of cands) { const d = this._dist(c.c, c.s); if (d < best) { best = d; same = c; } }
      if (best > MATCH_M) same = null;
    }
    if (same) {
      if (nearest !== same && nearest.s > same.s * NEARER) {
        this.challengerSince ??= t;
        if (t - this.challengerSince >= SWITCH_MS) { this.challengerSince = null; return { index: nearest.i, switched: true }; }
      } else this.challengerSince = null;
      return { index: same.i, switched: false };
    }
    this.challengerSince = null;
    if (recent && Number.isFinite(this.refScale)) {
      // 追蹤的人剛離開：優先接受回到原位的人，其次是和原本一樣近的人；比他遠的旁人不追
      let back = null, bd = Infinity;
      for (const c of cands) { const d = this._dist(c.c, c.s); if (d < bd) { bd = d; back = c; } }
      if (bd < RETURN_M && back.s >= this.refScale * 0.5) return { index: back.i, switched: false };
      if (nearest.s < this.refScale * SAME_SIZE) return { index: -1, switched: false };
    }
    return { index: nearest.i, switched: !!this.cur };
  }

  /** 採用這一格的追蹤結果 */
  accept(P, t, aspect = 1, switched = false) {
    const s = personScale(P.I, P.W, aspect);
    this.cur = { c: center(P.I, aspect), s };
    this.lastSeenT = t;
    this.refScale = !switched && Number.isFinite(this.refScale) ? this.refScale + 0.05 * (s - this.refScale) : s;
  }
}
