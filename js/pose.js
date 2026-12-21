// MediaPipe Pose Landmarker 包裝（裝置端推論，影像不會上傳）
import { PersonTracker, samePerson, bbox } from './person.js';

export const MP_VERSION = '1.5.0';
const MP_BASE = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${MP_VERSION}`;
const MODEL_BASE = 'https://storage.googleapis.com/mediapipe-models/pose_landmarker';
export const MODELS = {
  lite: { label: '輕量（最快）', url: `${MODEL_BASE}/pose_landmarker_lite/float16/1/pose_landmarker_lite.task`, mb: 5.8 },
  full: { label: '標準（建議）', url: `${MODEL_BASE}/pose_landmarker_full/float16/1/pose_landmarker_full.task`, mb: 9.4 },
  heavy: { label: '高精度（較慢）', url: `${MODEL_BASE}/pose_landmarker_heavy/float16/1/pose_landmarker_heavy.task`, mb: 30.7 },
};

// 多人偵察：每秒看一次畫面中所有人（最多 3 位），確認追蹤的是最靠近鏡頭的人。
// 主追蹤器維持單人模式：MediaPipe 的單人模式有跨畫格平滑、以上一格關鍵點決定裁切範圍，
// 關鍵點較準且較快（實測多人模式在深蹲最低點的膝角會差 7–10°，推論時間多約 75%）。
const SCOUT_POSES = 3;
const SCOUT_MS = 1000;      // 正常追蹤時每秒偵察一次
const SCOUT_FAST_MS = 250;  // 主追蹤器位置突然跳開（可能換成別人）時，0.25 秒內確認
const SCOUT_IDLE_MS = 500;  // 沒追到人時，每 0.5 秒偵察一次
const OTHERS_SHOW_MS = 1500;

let visionPromise = null;
async function loadVision() {
  if (!visionPromise) {
    visionPromise = (async () => {
      const mod = await import(`${MP_BASE}/vision_bundle.mjs`);
      const fileset = await mod.FilesetResolver.forVisionTasks(`${MP_BASE}/wasm`);
      return { mod, fileset };
    })().catch((e) => { visionPromise = null; throw e; });
  }
  return visionPromise;
}

const pose0 = (r, i = 0) => (r?.landmarks?.[i] && r?.worldLandmarks?.[i] ? { I: r.landmarks[i], W: r.worldLandmarks[i] } : null);

export class PoseEngine {
  constructor() {
    this.landmarker = null;
    this.scout = null;
    this.model = null;
    this.delegate = null;
    this.lastTs = 0;
    this.inferMs = 30; // 推論時間（EMA）
    this.tracker = new PersonTracker();
  }

  get ready() { return !!this.landmarker; }

  /** 載入模型；同一模型同時被呼叫多次（例如背景預載 + 使用者按開始）只會載入一次 */
  load(model = 'full', onStatus = () => {}) {
    if (this.landmarker && this.model === model) return Promise.resolve();
    this.statusCb = onStatus;
    if (this.loading && this.loadingModel === model) return this.loading;
    this.loadingModel = model;
    const p = this._load(model).finally(() => { if (this.loading === p) this.loading = null; });
    this.loading = p;
    return p;
  }

  async _load(model) {
    const onStatus = (t) => this.statusCb?.(t);
    onStatus(`載入 AI 執行環境…`);
    const { mod, fileset } = await loadVision();
    for (const k of ['landmarker', 'scout']) {
      if (this[k]) { try { this[k].close(); } catch {} this[k] = null; }
    }
    onStatus(`下載姿勢模型（約 ${MODELS[model].mb} MB，之後會快取）…`);
    let lastErr;
    // GPU（WebGL）較快；部分裝置不支援時改用 CPU（WASM）
    for (const delegate of ['GPU', 'CPU']) {
      try {
        this.landmarker = await mod.PoseLandmarker.createFromOptions(fileset, this._opts(model, delegate, 'VIDEO', 1));
        this.delegate = delegate;
        this.model = model;
        this._warmUp();
        onStatus(`模型就緒（${delegate}）`);
        this._loadScout(mod, fileset, model, delegate); // 背景載入，不阻擋開始
        return;
      } catch (e) {
        lastErr = e;
        console.warn(`PoseLandmarker ${delegate} 初始化失敗`, e);
      }
    }
    throw lastErr;
  }

  _opts(model, delegate, runningMode, numPoses) {
    return {
      baseOptions: { modelAssetPath: MODELS[model].url, delegate },
      runningMode,
      numPoses,
      minPoseDetectionConfidence: 0.5,
      minPosePresenceConfidence: 0.5,
      minTrackingConfidence: 0.5,
      outputSegmentationMasks: false,
    };
  }

  async _loadScout(mod, fileset, model, delegate) {
    try {
      const s = await mod.PoseLandmarker.createFromOptions(fileset, this._opts(model, delegate, 'IMAGE', SCOUT_POSES));
      if (this.model !== model || this.scout) { s.close(); return; }
      try { s.detect(this._blank()); } catch {}
      this.scout = s;
    } catch (e) {
      console.warn('多人偵察載入失敗（改用單人追蹤）', e);
    }
  }

  _blank() {
    const c = document.createElement('canvas');
    c.width = 256; c.height = 256;
    const g = c.getContext('2d');
    g.fillStyle = '#556'; g.fillRect(0, 0, 256, 256);
    return c;
  }

  /** 開始新的串流（鏡頭或影片）；之後 detect 的時間以該串流自己的時鐘計。 */
  beginStream() {
    this.offset = null;
    this.tracker.reset();
    this.lastScoutT = -Infinity;
    this.others = 0; this.othersT = -Infinity;
  }

  /** MediaPipe 要求時間戳嚴格遞增，且內部平滑依賴時間間隔，這裡把各串流的時間接續起來 */
  _ts(tMs) {
    if (this.offset == null) this.offset = this.lastTs + 50 - tMs;
    const ts = Math.max(this.lastTs + 1, Math.round(tMs + this.offset));
    this.lastTs = ts;
    return ts;
  }

  /**
   * 對影片畫格做偵測，只回傳要分析的那個人。
   * @param source HTMLVideoElement
   * @param tMs 串流時間（鏡頭：performance.now()；影片：影片時間 ×1000）
   * @returns {{ landmarks, worldLandmarks, switched, others }}
   *   landmarks/worldLandmarks：0 或 1 人；switched：換成另一個人；others：畫面中其他人的數目
   */
  detect(source, tMs) {
    const t0 = performance.now();
    const w = source.videoWidth || source.width || 1, h = source.videoHeight || source.height || 1;
    const aspect = w / h;
    const T = this.tracker;
    let P = pose0(this.landmarker.detectForVideo(source, this._ts(tMs)));
    const cont = T.continues(P, aspect);
    let switched = false;
    // 偵察時機：定期一次；主追蹤器追到的人位置突然跳開（可能換成別人）或沒追到人時更頻繁
    const since = tMs - this.lastScoutT;
    const due = !!this.scout && (since >= SCOUT_MS || (!cont && since >= (P ? SCOUT_FAST_MS : SCOUT_IDLE_MS)));
    if (due) {
      this.lastScoutT = tMs;
      const r = this.scout.detect(source);
      const list = (r.landmarks || []).map((_, i) => pose0(r, i)).filter(Boolean);
      // 偵察每次都從頭偵測，特寫、躺姿、深蹲最低點等較容易漏掉人；
      // 主追蹤器（逐格延續）追到的人若沒出現在偵察結果中，也列為候選，不因偵察漏看就丟掉
      const cands = P && !list.some((q) => samePerson(q, P, aspect)) ? [...list, P] : list;
      const d = T.decide(cands, tMs, aspect);
      this.others = cands.length - (d.index >= 0 ? 1 : 0);
      this.othersT = tMs;
      if (d.index < 0) P = null;
      else {
        const target = cands[d.index];
        if (target !== P && (!P || !samePerson(P, target, aspect))) {
          // 主追蹤器追錯人（或沒追到）：把其他人遮住重新偵測一次，讓它改追正確的人
          const P2 = pose0(this.landmarker.detectForVideo(this._mask(source, list, d.index, w, h), this._ts(tMs)));
          P = P2 && samePerson(P2, target, aspect) ? P2 : target;
        }
        switched = d.switched;
      }
    } else if (P && !cont && T.hasTarget(tMs)) {
      if (this.scout) P = null; // 位置突然跳開：先不採用，等偵察確認是不是同一個人（路人從前面經過不會被當成你）
      else { // 偵察器還沒載入：只用單人結果套用同樣的規則
        const d = T.decide([P], tMs, aspect);
        if (d.index < 0) P = null; else switched = d.switched;
      }
    }
    if (P) T.accept(P, tMs, aspect, switched);
    const dt = performance.now() - t0;
    // 偶發的長延遲（例如第一次偵測到人時載入第二階段模型）不要拖累速度估計
    this.inferMs = this.inferMs * 0.8 + Math.min(dt, this.inferMs * 3 + 20) * 0.2;
    return {
      landmarks: P ? [P.I] : [], worldLandmarks: P ? [P.W] : [], switched,
      others: tMs - this.othersT < OTHERS_SHOW_MS ? this.others : 0,
    };
  }

  /** 把要追蹤的人以外的人遮成黑色（重疊太多的不遮，避免遮到目標本人） */
  _mask(source, list, keep, w, h) {
    const c = (this.maskCanvas ||= document.createElement('canvas'));
    if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
    const g = c.getContext('2d');
    g.drawImage(source, 0, 0, w, h);
    g.fillStyle = '#000';
    const k = bbox(list[keep].I);
    const kArea = Math.max((k.x1 - k.x0) * (k.y1 - k.y0), 1e-6);
    list.forEach((p, i) => {
      if (i === keep) return;
      const b = bbox(p.I);
      const mx = (b.x1 - b.x0) * 0.12, my = (b.y1 - b.y0) * 0.12;
      const x0 = Math.max(0, b.x0 - mx), y0 = Math.max(0, b.y0 - my), x1 = Math.min(1, b.x1 + mx), y1 = Math.min(1, b.y1 + my);
      const ov = Math.max(0, Math.min(x1, k.x1) - Math.max(x0, k.x0)) * Math.max(0, Math.min(y1, k.y1) - Math.max(y0, k.y0));
      if (ov > 0.4 * kArea) return;
      g.fillRect(x0 * w, y0 * h, (x1 - x0) * w, (y1 - y0) * h);
    });
    return c;
  }

  /** 先跑幾次推論讓 GPU 編譯著色器，避免第一個真實畫格卡頓 */
  _warmUp() {
    try {
      const c = this._blank();
      for (let i = 0; i < 2; i++) { this.lastTs += 33; this.landmarker.detectForVideo(c, this.lastTs); }
    } catch (e) { console.warn('warm-up 失敗', e); }
    this.inferMs = 30;
    this.offset = null;
  }
}
