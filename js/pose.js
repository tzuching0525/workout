// MediaPipe Pose Landmarker 包裝（裝置端推論，影像不會上傳）
export const MP_VERSION = '1.5.0';
const MP_BASE = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${MP_VERSION}`;
const MODEL_BASE = 'https://storage.googleapis.com/mediapipe-models/pose_landmarker';
export const MODELS = {
  lite: { label: '輕量（最快）', url: `${MODEL_BASE}/pose_landmarker_lite/float16/1/pose_landmarker_lite.task`, mb: 5.8 },
  full: { label: '標準（建議）', url: `${MODEL_BASE}/pose_landmarker_full/float16/1/pose_landmarker_full.task`, mb: 9.4 },
  heavy: { label: '高精度（較慢）', url: `${MODEL_BASE}/pose_landmarker_heavy/float16/1/pose_landmarker_heavy.task`, mb: 30.7 },
};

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

export class PoseEngine {
  constructor() {
    this.landmarker = null;
    this.model = null;
    this.delegate = null;
    this.lastTs = 0;
    this.inferMs = 30; // 推論時間（EMA）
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
    if (this.landmarker) { try { this.landmarker.close(); } catch {} this.landmarker = null; }
    onStatus(`下載姿勢模型（約 ${MODELS[model].mb} MB，之後會快取）…`);
    let lastErr;
    // GPU（WebGL）較快；部分裝置不支援時改用 CPU（WASM）
    for (const delegate of ['GPU', 'CPU']) {
      try {
        this.landmarker = await mod.PoseLandmarker.createFromOptions(fileset, {
          baseOptions: { modelAssetPath: MODELS[model].url, delegate },
          runningMode: 'VIDEO',
          numPoses: 1,
          minPoseDetectionConfidence: 0.5,
          minPosePresenceConfidence: 0.5,
          minTrackingConfidence: 0.5,
          outputSegmentationMasks: false,
        });
        this.delegate = delegate;
        this.model = model;
        this._warmUp();
        onStatus(`模型就緒（${delegate}）`);
        return;
      } catch (e) {
        lastErr = e;
        console.warn(`PoseLandmarker ${delegate} 初始化失敗`, e);
      }
    }
    throw lastErr;
  }

  /** 開始新的串流（鏡頭或影片）；之後 detect 的時間以該串流自己的時鐘計。 */
  beginStream() { this.offset = null; }

  /**
   * 對影片畫格做偵測。
   * @param source HTMLVideoElement
   * @param tMs 串流時間（鏡頭：performance.now()；影片：影片時間 ×1000）
   * MediaPipe 要求時間戳嚴格遞增，且內部平滑依賴時間間隔，這裡把各串流的時間接續起來。
   */
  detect(source, tMs) {
    if (this.offset == null) this.offset = this.lastTs + 50 - tMs;
    const ts = Math.max(this.lastTs + 1, Math.round(tMs + this.offset));
    this.lastTs = ts;
    const t0 = performance.now();
    const res = this.landmarker.detectForVideo(source, ts);
    const dt = performance.now() - t0;
    // 偶發的長延遲（例如第一次偵測到人時載入第二階段模型）不要拖累速度估計
    this.inferMs = this.inferMs * 0.8 + Math.min(dt, this.inferMs * 3 + 20) * 0.2;
    return res;
  }

  /** 先跑幾次推論讓 GPU 編譯著色器，避免第一個真實畫格卡頓 */
  _warmUp() {
    try {
      const c = document.createElement('canvas');
      c.width = 256; c.height = 256;
      const g = c.getContext('2d');
      g.fillStyle = '#556'; g.fillRect(0, 0, 256, 256);
      for (let i = 0; i < 2; i++) { this.lastTs += 33; this.landmarker.detectForVideo(c, this.lastTs); }
    } catch (e) { console.warn('warm-up 失敗', e); }
    this.inferMs = 30;
    this.offset = null;
  }
}
