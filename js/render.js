// 骨架繪製（畫在與影片同尺寸的 canvas 上，CSS object-fit 與影片一致）
const BONES = [
  [11, 12], [11, 23], [12, 24], [23, 24],
  [11, 13], [13, 15], [12, 14], [14, 16],
  [23, 25], [25, 27], [24, 26], [26, 28],
  [27, 29], [29, 31], [27, 31], [28, 30], [30, 32], [28, 32],
  [7, 11], [8, 12],
];
const JOINTS = [0, 7, 8, 11, 12, 13, 14, 15, 16, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32];

const COLORS = {
  bone: 'rgba(94, 234, 212, 0.9)',
  joint: '#f8fafc',
  dim: 'rgba(148, 163, 184, 0.45)',
  error: '#ef4444',
  warn: '#f59e0b',
};

/**
 * @param ctx CanvasRenderingContext2D
 * @param lm  normalized landmarks（x, y ∈ [0,1]）
 * @param opts { mirror, bad: Map<jointIndex, 'error'|'warn'>, angles: [{i, text}] }
 */
export function drawPose(ctx, lm, { mirror = false, bad = new Map(), angles = [] } = {}) {
  const { width: W, height: H } = ctx.canvas;
  ctx.clearRect(0, 0, W, H);
  if (!lm) return;
  const px = (p) => [(mirror ? 1 - p.x : p.x) * W, p.y * H];
  const visible = (i) => (lm[i]?.visibility ?? 1) >= 0.5;
  const s = Math.max(2, Math.min(W, H) / 160);

  ctx.lineCap = 'round';
  for (const [a, b] of BONES) {
    const [x1, y1] = px(lm[a]);
    const [x2, y2] = px(lm[b]);
    const sev = bad.get(a) === 'error' || bad.get(b) === 'error' ? 'error'
      : bad.get(a) || bad.get(b) ? 'warn' : null;
    ctx.strokeStyle = sev ? COLORS[sev] : visible(a) && visible(b) ? COLORS.bone : COLORS.dim;
    ctx.lineWidth = sev ? s * 2.2 : s * 1.4;
    ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke();
  }
  for (const i of JOINTS) {
    const [x, y] = px(lm[i]);
    const sev = bad.get(i);
    ctx.fillStyle = sev ? COLORS[sev] : visible(i) ? COLORS.joint : COLORS.dim;
    ctx.beginPath(); ctx.arc(x, y, sev ? s * 3 : s * 1.8, 0, Math.PI * 2); ctx.fill();
    if (sev) {
      ctx.strokeStyle = COLORS[sev]; ctx.lineWidth = s;
      ctx.beginPath(); ctx.arc(x, y, s * 6, 0, Math.PI * 2); ctx.stroke();
    }
  }
  // 關節角度標籤
  ctx.font = `700 ${Math.round(s * 7)}px system-ui, -apple-system, sans-serif`;
  ctx.textBaseline = 'middle';
  for (const { i, text } of angles) {
    if (!lm[i] || !visible(i)) continue;
    const [x, y] = px(lm[i]);
    const tx = x + s * 8, ty = y - s * 6;
    const w = ctx.measureText(text).width + s * 6;
    ctx.fillStyle = 'rgba(15, 23, 42, 0.75)';
    roundRect(ctx, tx - s * 3, ty - s * 6, w, s * 12, s * 3);
    ctx.fillStyle = '#f8fafc';
    ctx.fillText(text, tx, ty);
  }
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
  ctx.fill();
}
