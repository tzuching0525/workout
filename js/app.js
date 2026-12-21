// FormCoach 主程式：即時鏡頭 / 影片檔 兩種輸入，共用同一套分析管線
import { PoseEngine, MODELS, MP_VERSION } from './pose.js';
import { Analyzer } from './analyzer.js';
import { EXERCISES, EX_BY_ID, describeRule } from './exercises.js';
import { drawPose } from './render.js';
import { Voice } from './speech.js';
import { VIEW_LABEL } from './features.js';
import { APP_VERSION, BUILD_DATE } from './version.js';
import {
  PlanStore, TEMPLATES, REST_CHOICES, makeItem, planFromTemplate, estimateMinutes, encodePlan, decodePlan,
} from './plan.js';

const $ = (id) => document.getElementById(id);
const el = {
  video: $('video'), canvas: $('overlay'), stage: $('stage'), start: $('startScreen'), status: $('status'),
  alerts: $('alerts'), hint: $('hint'), flash: $('flash'), repBadge: $('repBadge'), repNum: $('repNum'),
  goodNum: $('goodNum'), progress: $('progress'), progressBar: $('progressBar'), progressText: $('progressText'),
  exChip: $('exChip'), viewChip: $('viewChip'), fpsChip: $('fpsChip'),
  exName: $('exName'), exConf: $('exConf'), exCamera: $('exCamera'), metrics: $('metrics'),
  repLog: $('repLog'), setMeta: $('setMeta'), sets: $('sets'),
  btnLive: $('btnLive'), btnStop: $('btnStop'), btnFlip: $('btnFlip'), btnFile2: $('btnFile2'),
  fileInput: $('fileInput'), fileInput2: $('fileInput2'), exSelect: $('exSelect'),
  btnInfo: $('btnInfo'), btnSettings: $('btnSettings'), infoDlg: $('infoDlg'), infoTabs: $('infoTabs'),
  infoBody: $('infoBody'), settingsDlg: $('settingsDlg'), versionText: $('versionText'),
  repTarget: $('repTarget'), repSet: $('repSet'), restBox: $('restBox'), restLabel: $('restLabel'),
  restTime: $('restTime'), restNext: $('restNext'), btnRestSkip: $('btnRestSkip'), btnPlan: $('btnPlan'),
  startPlan: $('startPlan'), planCard: $('planCard'), planTitle: $('planTitle'), planMeta: $('planMeta'),
  planList: $('planList'), btnPlanSkip: $('btnPlanSkip'), btnPlanEdit: $('btnPlanEdit'), btnPlanReset: $('btnPlanReset'),
  planDlg: $('planDlg'), peSelect: $('peSelect'), peNew: $('peNew'), peDel: $('peDel'), peName: $('peName'),
  peItems: $('peItems'), peAdd: $('peAdd'), peSummary: $('peSummary'), peTemplates: $('peTemplates'),
  peShare: $('peShare'), peDone: $('peDone'), toast: $('toast'),
};
const ctx = el.canvas.getContext('2d');

// ───────── 設定 ─────────
const DEFAULTS = { fps: 12, videoFps: 15, model: 'full', looseness: 0, voice: true, angles: true, exercise: 'auto' };
const settings = { ...DEFAULTS, ...safeJSON(localStorage.getItem('formcoach.settings')) };
// exercise：'auto' 自動偵測、'plan' 依今日計畫、或指定動作 id
if (!['auto', 'plan'].includes(settings.exercise) && !EX_BY_ID[settings.exercise]) settings.exercise = 'auto';
if (!MODELS[settings.model]) settings.model = 'full';
function saveSettings() { localStorage.setItem('formcoach.settings', JSON.stringify(settings)); }
function safeJSON(s) { try { return JSON.parse(s) || {}; } catch { return {}; } }

const engine = new PoseEngine();
const planStore = new PlanStore();
const voice = new Voice();
voice.enabled = settings.voice;

// ───────── 狀態 ─────────
let analyzer = null;
let mode = null;            // 'live' | 'file' | 'review' | null
let running = false;
let stream = null;
let facing = 'user';
let mirror = false;
let wakeLock = null;
let sessionT0 = 0;
let nextDue = 0;
let fileURL = null;
let fileJob = null;         // AbortController
const alerts = new Map();   // key → { rule, until }
const voiceCooldown = new Map();
const reviewFrames = [];    // { t, lm, bad, rules }
let fpsCount = 0, fpsT0 = performance.now(), fpsShown = 0;
let lockConfirmed = true;   // 自動辨識的鎖定是否已確認（算到第一下）
let planApplying = false;   // 正在由 App 切換計畫項目（此時結束的一組只記錄、不自動前進）
let rest = null;            // 組間休息倒數 { until, timer, go, goUntil, warned }

el.versionText.textContent = `版本 v${APP_VERSION}（${BUILD_DATE}）· MediaPipe ${MP_VERSION}`;

// ───────── 分析器與事件 ─────────
function newAnalyzer() {
  alerts.clear();
  resetSetUI();
  hideRest();
  el.sets.innerHTML = '<p class="muted">完成一組後會顯示在這裡（停止或休息 7 秒即結束一組）。</p>';
  lockConfirmed = true;
  analyzer = new Analyzer({ onEvent, looseness: settings.looseness, ...analyzerOpts() });
  updateRepTarget();
}

// ───────── 模式：自動偵測 / 今日計畫 / 指定動作 ─────────
const planOn = () => settings.exercise === 'plan' && !!planStore.active?.items.length;
const planLive = () => planOn() && mode === 'live';
const planExercises = () => [...new Set(planStore.active.items.map((it) => it.ex))];

/** 依目前設定決定分析器的模式 */
function analyzerOpts() {
  const none = { allowed: null, tag: null, targetReps: 0 };
  if (!planOn()) return { ...none, mode: settings.exercise === 'plan' ? 'auto' : settings.exercise };
  if (mode === 'live') {
    // 即時鏡頭依計畫：直接指定目前項目的動作（第一下就開始計次，不必等辨識）
    const cur = planStore.current();
    if (cur) return { mode: cur.item.ex, allowed: planExercises(), tag: cur.item.uid, targetReps: cur.item.reps };
    return { ...none, mode: 'auto' }; // 今日計畫已完成：改為自動偵測
  }
  // 影片：只在計畫裡的動作之間自動辨識
  return { ...none, mode: 'auto', allowed: planExercises() };
}

/** 套用目前的模式到進行中的分析（切換選單、計畫前進、跳組時） */
function applyMode({ announce = true } = {}) {
  renderPlan();
  if (!analyzer || !(mode === 'live' || mode === 'file')) return;
  hideRest();
  const o = analyzerOpts();
  planApplying = true;
  try { analyzer.setMode(o.mode, o); } finally { planApplying = false; }
  if (o.mode === 'auto') onUnlock();
  updateRepTarget();
  if (announce && planLive()) announcePlan();
}

function onEvent(e) {
  switch (e.type) {
    case 'lock': return onLock(e);
    case 'unlock': return onUnlock();
    case 'rep': return onRep(e);
    case 'fault': return onFault(e);
    case 'set': return onSet(e);
    case 'confirm': return onConfirm(e);
    case 'discard': return resetSetUI();
  }
}

function onLock({ exercise: ex, auto, confirmed, planSwitch }) {
  lockConfirmed = confirmed;
  // 自動辨識：算到第一下之前先以「？」顯示（暫定），也不播報語音
  el.exChip.textContent = confirmed ? ex.name : `${ex.name}？`;
  el.exChip.classList.add('locked');
  el.exChip.classList.toggle('tentative', !confirmed);
  el.exName.textContent = ex.name;
  el.exConf.textContent = !confirmed ? '辨識中…' : auto ? '自動辨識' : planLive() ? '今日計畫' : '手動指定';
  el.exCamera.textContent = `📱 ${ex.camera}`;
  resetSetUI();
  if (planSwitch) onPlanSwitch(ex);
}

/** 自動辨識確認（算到第一下）：正式顯示並播報 */
function onConfirm({ exercise: ex, coach, rep }) {
  lockConfirmed = true;
  el.exChip.textContent = ex.name;
  el.exChip.classList.remove('tentative');
  el.exConf.textContent = planLive() ? '今日計畫' : '自動辨識';
  if (mode === 'live') {
    const what = rep && !rep.good ? rep.faultRules[0].msg.replace(/[！!]/g, '') : String(coach.reps.length);
    voice.say(`${ex.name}，${what}`, { priority: true });
  }
}

function onUnlock() {
  el.exChip.textContent = '自動偵測';
  el.exChip.classList.remove('locked', 'tentative');
  el.exName.textContent = '等待動作…';
  el.exConf.textContent = '';
  el.exCamera.textContent = '開始做動作，通常做完第 1 下就會自動辨識；也可以排好今日計畫或在上方指定動作，第一下就開始計次。';
}

function resetSetUI() {
  el.repNum.textContent = '0';
  el.goodNum.textContent = '0';
  el.repLog.innerHTML = '<li class="empty">尚未完成任何一下</li>';
  el.setMeta.textContent = '';
}

function repItem(rep, { clickable }) {
  const li = document.createElement('li');
  const msgs = rep.faultRules.map((r) => r.msg.replace(/[！!]$/, ''));
  li.innerHTML = `<span class="n">#${rep.n}</span>` +
    (rep.good ? '<span class="ok">✓ 標準</span>' : `<span class="bad">✗ ${escapeHTML(msgs.join('、'))}</span>`) +
    `<span class="time">${fmtTime(mode === 'live' ? rep.tStart - sessionT0 : rep.tStart)}</span>`;
  if (clickable) {
    li.classList.add('clickable');
    li.title = '跳到這一下';
    li.addEventListener('click', () => seekReview(rep.tStart / 1000 - 0.3));
  }
  return li;
}

function onRep({ rep, coach, replay }) {
  const n = coach.reps.length;
  el.repNum.textContent = String(n);
  el.goodNum.textContent = String(coach.good);
  el.setMeta.textContent = `${coach.ex.name} · ${n} 下`;
  const empty = el.repLog.querySelector('.empty');
  if (empty) empty.remove();
  el.repLog.prepend(repItem(rep, { clickable: mode !== 'live' }));
  if (rest && !rest.done) hideRest(); // 已經開始下一組
  if (replay) return;
  el.flash.classList.remove('good', 'bad');
  void el.flash.offsetWidth; // 重新觸發動畫
  el.flash.classList.add(rep.good ? 'good' : 'bad');
  // 還沒確認的自動辨識：由 onConfirm 一起播報動作名稱
  if (mode === 'live' && lockConfirmed) {
    const target = planLive() ? analyzer?.targetReps : 0;
    const fault = rep.good ? '' : rep.faultRules[0].msg.replace(/[！!]/g, '');
    if (target && n === target) voice.say(`${fault || n}。這組完成`, { priority: true });
    else if (rep.good) voice.say(String(n), { minGap: 600 });
    else voice.say(fault, { priority: true });
  }
}

function onFault({ rule, kind }) {
  const now = performance.now();
  if (kind === 'rep') {
    alerts.set(`r:${rule.id}`, { rule, until: now + 3000 });
    return;
  }
  if (mode === 'live') {
    const last = voiceCooldown.get(rule.id) || 0;
    if (now - last > 5000) {
      voiceCooldown.set(rule.id, now);
      voice.say(rule.msg.replace(/[！!]/g, ''), { priority: rule.severity === 'error' });
    }
  }
}

function onSet({ set }) {
  let title = `${set.exercise.name} × ${set.reps}`;
  // 依計畫訓練：記錄到今日進度，並前進到下一組（休息倒數）
  if (set.tag && planLive()) {
    const item = planStore.itemByUid(set.tag);
    if (item) {
      const no = planStore.recordSet(set.tag, { reps: set.reps, good: set.good });
      title = `${set.exercise.name} 第 ${no} 組 × ${set.reps}`;
      if (!planApplying && running) queueMicrotask(() => afterPlanSet(set, item, no));
      else renderPlan();
    }
  }
  const first = el.sets.querySelector('.muted');
  if (first) first.remove();
  const div = document.createElement('div');
  div.className = 'set';
  const faults = Object.entries(set.faultCounts).sort((a, b) => b[1] - a[1]);
  const pct = Math.round((set.good / set.reps) * 100);
  div.innerHTML = `<div class="set-title"><span>${escapeHTML(title)}</span><span>標準 ${set.good}/${set.reps}（${pct}%）</span></div>` +
    (faults.length
      ? `<ul>${faults.map(([id, n]) => `<li>${escapeHTML(set.exercise.rules.find((r) => r.id === id)?.msg || id)} × ${n}</li>`).join('')}</ul>`
      : '<ul><li>全部標準，做得好！</li></ul>');
  if (mode === 'file' || mode === 'review') {
    const ol = document.createElement('ol');
    ol.className = 'rep-log';
    ol.style.marginTop = '6px';
    for (const r of set.repList) ol.append(repItem(r, { clickable: true }));
    div.append(ol);
  }
  el.sets.prepend(div);
}

// ───────── 每個畫格 ─────────
const ANGLE_SRC = {
  13: ['elbow', 0, 'arm'], 14: ['elbow', 1, 'arm'], 25: ['knee', 0, 'leg'], 26: ['knee', 1, 'leg'],
  23: ['hip', 0, 'leg'], 24: ['hip', 1, 'leg'], 11: ['armVert', 0, 'arm'], 12: ['armVert', 1, 'arm'],
};

function handleFrame(res, t) {
  const v = el.video;
  const st = analyzer.process(res, t, v.videoWidth && v.videoHeight ? v.videoWidth / v.videoHeight : 1);
  const now = performance.now();
  for (const rule of st.active) alerts.set(`f:${rule.id}`, { rule, until: now + 1200 });
  const bad = new Map();
  const shown = [];
  for (const [key, a] of alerts) {
    if (a.until < now) { alerts.delete(key); continue; }
    shown.push(a.rule);
    for (const j of a.rule.joints) if (bad.get(j) !== 'error') bad.set(j, a.rule.severity);
  }
  renderAlerts(shown);
  drawFrame(st.person ? st.image : null, bad, st);
  updateHud(st);
  return { st, bad, shown };
}

function syncCanvasSize() {
  const v = el.video;
  if (v.videoWidth && (el.canvas.width !== v.videoWidth || el.canvas.height !== v.videoHeight)) {
    el.canvas.width = v.videoWidth;
    el.canvas.height = v.videoHeight;
    el.stage.style.setProperty('--video-ar', String(v.videoWidth / v.videoHeight));
  }
}
el.video.addEventListener('loadedmetadata', syncCanvasSize);
el.video.addEventListener('resize', syncCanvasSize);

function drawFrame(lm, bad, st) {
  syncCanvasSize();
  const angles = [];
  const ex = st?.exercise;
  if (settings.angles && ex && st.f) {
    for (const j of ex.angleJoints) {
      const [k, s, part] = ANGLE_SRC[j] || [];
      if (!k) continue;
      const use = part === 'arm' ? st.f.useArm[s] : st.f.useLeg[s];
      const v = st.f[k][s];
      if (use && Number.isFinite(v)) angles.push({ i: j, text: `${Math.round(v)}°` });
    }
  }
  drawPose(ctx, lm, { mirror, bad, angles });
}

let lastAlertSig = '';
function renderAlerts(rules) {
  const uniq = [...new Map(rules.map((r) => [r.id, r])).values()]
    .sort((a, b) => (a.severity === b.severity ? 0 : a.severity === 'error' ? -1 : 1))
    .slice(0, 2);
  const sig = uniq.map((r) => r.id).join('|');
  if (sig === lastAlertSig) return;
  lastAlertSig = sig;
  el.alerts.innerHTML = uniq.map((r) =>
    `<div class="alert ${r.severity}"><b>${r.severity === 'error' ? '⚠️' : '💡'} ${escapeHTML(r.msg)}</b><span>${escapeHTML(r.tip)}</span></div>`).join('');
}

let lastHint = null;
function setHint(text) {
  if (text === lastHint) return;
  lastHint = text;
  el.hint.hidden = !text;
  el.hint.textContent = text || '';
}

let lastHudT = 0;
function updateHud(st) {
  const now = performance.now();
  if (now - lastHudT < 150) return; // 降低 DOM 更新頻率
  lastHudT = now;
  if (st.view) { el.viewChip.hidden = false; el.viewChip.textContent = `📐 ${VIEW_LABEL[st.view]}`; }
  if (!st.person) {
    setHint(st.others ? '只看到較遠的其他人：App 只追蹤最靠近鏡頭的人，請回到畫面中' : '看不到人：請讓全身進入畫面（距離約 2–3 公尺）');
  }
  else if (st.exercise && st.view && !st.exercise.bestViews.includes(st.view)) {
    setHint(`建議改從${st.exercise.bestViews.map((v) => VIEW_LABEL[v]).join('或')}拍攝，可檢查更多項目`);
  } else if (!st.exercise) setHint(settings.exercise !== 'auto' && !planOn() ? '' : '開始做動作，做完第 1 下就會自動辨識');
  else setHint('');

  const ex = st.exercise;
  const rows = [];
  if (ex && st.f) {
    const sig = ex.signal(st.f);
    rows.push([Number.isFinite(sig) ? `${Math.round(sig)}°` : '—', ex.signalName]);
    const phase = st.coach?.phase;
    rows.push([phase === 'moving' ? '動作中' : phase === 'rest' ? '起始位置' : '準備', '階段']);
  } else {
    rows.push([st.cls?.id && EX_BY_ID[st.cls.id] ? EX_BY_ID[st.cls.id].name : '—', '辨識中']);
    rows.push([st.person ? '有' : '無', '偵測到人']);
  }
  rows.push([st.view ? VIEW_LABEL[st.view] : '—', '拍攝角度']);
  el.metrics.innerHTML = rows.map(([v, k]) => `<div class="metric"><b>${escapeHTML(v)}</b><span>${k}</span></div>`).join('');
}

function countFps(now) {
  fpsCount++;
  if (now - fpsT0 >= 1000) {
    fpsShown = (fpsCount * 1000) / (now - fpsT0);
    fpsCount = 0; fpsT0 = now;
    el.fpsChip.hidden = false;
    el.fpsChip.textContent = mode === 'file'
      ? `${el.video.playbackRate.toFixed(1)}× · ${Math.round(engine.inferMs)}ms`
      : `${fpsShown.toFixed(0)} fps · ${Math.round(engine.inferMs)}ms · ${engine.delegate}`;
  }
}

// ───────── 模型 ─────────
async function ensureModel() {
  await engine.load(settings.model, setStatus);
}

function setStatus(text, isErr = false) {
  el.status.textContent = text || '';
  el.status.classList.toggle('err', isErr);
}

// ───────── 即時鏡頭 ─────────
async function startLive() {
  voice.unlock(); // iOS：必須在使用者點擊當下先觸發一次語音
  try {
    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) throw Object.assign(new Error('insecure'), { name: 'Insecure' });
    await stopAll();
    setStatus('啟動相機中…（第一次使用請允許相機權限）');
    stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: facing, width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 30 } },
    });
    const v = el.video;
    v.removeAttribute('src');
    v.controls = false;
    v.srcObject = stream;
    v.muted = true;
    await v.play();
    const settingsTrack = stream.getVideoTracks()[0]?.getSettings?.() || {};
    mirror = (settingsTrack.facingMode || facing) === 'user';
    v.classList.toggle('mirror', mirror);
    stream.getVideoTracks()[0]?.addEventListener('ended', () => { if (mode === 'live') stopAll(true); });
    await ensureModel();
    mode = 'live';
    running = true;
    newAnalyzer();
    engine.beginStream();
    sessionT0 = performance.now();
    setUI();
    requestWakeLock();
    scheduleLive();
    if (planLive()) announcePlan(`今日計畫，${planStore.active.name}。`);
    else if (planOn()) voice.say('今日計畫已全部完成，改為自動偵測', { priority: true });
  } catch (e) {
    console.error(e);
    await stopAll();
    setStatus(errorText(e), true);
  }
}

function scheduleLive() {
  if (!running || mode !== 'live') return;
  if ('requestVideoFrameCallback' in el.video) el.video.requestVideoFrameCallback(liveTick);
  else requestAnimationFrame(liveTick);
}

function liveTick() {
  if (!running || mode !== 'live') return;
  const now = performance.now();
  // 低頻率分析：人的動作不快，每秒約 12 次就足以判斷，省電且即時。
  // 以固定節拍排程（而非「距上次 ≥ 間隔」），在 30fps 鏡頭上也能準確達到設定頻率。
  const interval = 1000 / settings.fps;
  if (now >= nextDue - 4 && el.video.readyState >= 2 && engine.ready) {
    nextDue = Math.max(nextDue + interval, now - interval / 2);
    try {
      handleFrame(engine.detect(el.video, now), now);
      countFps(now);
    } catch (e) { console.error(e); }
  }
  scheduleLive();
}

async function flipCamera() {
  facing = facing === 'user' ? 'environment' : 'user';
  if (mode === 'live') await startLive();
}

async function requestWakeLock() {
  try { wakeLock = await navigator.wakeLock?.request('screen'); } catch { wakeLock = null; }
}
function releaseWakeLock() { try { wakeLock?.release(); } catch {} wakeLock = null; }
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && mode === 'live') {
    if (!stream || stream.getVideoTracks().every((t) => t.readyState === 'ended')) startLive();
    else requestWakeLock();
  }
});

// ───────── 影片檔分析 ─────────
async function startFile(file) {
  if (!file) return;
  voice.unlock();
  await stopAll();
  const v = el.video;
  if (fileURL) URL.revokeObjectURL(fileURL);
  fileURL = URL.createObjectURL(file);
  v.srcObject = null;
  v.controls = false;
  v.muted = true;
  v.playsInline = true;
  mirror = false;
  v.classList.remove('mirror');
  setStatus('讀取影片中…');
  try {
    v.src = fileURL;
    await waitEvent(v, 'loadedmetadata');
    if (!v.videoWidth) throw Object.assign(new Error('no video track'), { name: 'BadVideo' });
    await ensureModel();
  } catch (e) {
    console.error(e);
    setStatus(errorText(e.name ? e : Object.assign(new Error(), { name: 'BadVideo' })), true);
    return;
  }
  mode = 'file';
  running = true;
  newAnalyzer();
  engine.beginStream();
  reviewFrames.length = 0;
  setUI();
  analyzeVideo();
}

async function analyzeVideo() {
  const v = el.video;
  const job = (fileJob = new AbortController());
  const D = Number(settings.videoFps) || 15;   // 每秒影片取樣幾格
  const wall0 = performance.now();
  let lastMt = -Infinity;
  el.progress.hidden = false;
  v.playbackRate = 1.5; // 之後依實際推論速度自動調整
  if (v.currentTime > 0) { v.currentTime = 0; await waitEvent(v, 'seeked').catch(() => {}); }

  const step = (mt) => {
    const tMs = mt * 1000;
    if (engine.ready) {
      const { st, bad, shown } = handleFrame(engine.detect(v, tMs), tMs);
      reviewFrames.push({ t: tMs, lm: st.person ? st.image : null, bad: [...bad], rules: shown });
      countFps(performance.now());
    }
    updateProgress(mt);
  };

  if ('requestVideoFrameCallback' in v) {
    // 以「加速播放 + 逐格回呼」分析：依推論速度自動調整播放倍速（最高 4×）
    const ended = new Promise((resolve) => {
      v.addEventListener('ended', resolve, { once: true });
      job.signal.addEventListener('abort', resolve, { once: true });
    });
    const onFrame = (now, meta) => {
      if (job.signal.aborted) return;
      const mt = meta.mediaTime;
      if (mt - lastMt >= 1 / D - 0.004) {
        lastMt = mt;
        step(mt);
        const capacity = 1000 / (engine.inferMs + 8);        // 每秒可推論次數
        const target = Math.min(4, Math.max(0.5, (0.85 * capacity) / D));
        if (Math.abs(target - v.playbackRate) / v.playbackRate > 0.15) v.playbackRate = target;
      }
      v.requestVideoFrameCallback(onFrame);
    };
    v.requestVideoFrameCallback(onFrame);
    try { await v.play(); } catch (e) { console.error(e); }
    await ended;
  } else {
    // 備援：逐格跳轉
    for (let t = 0; t < v.duration && !job.signal.aborted; t += 1 / D) {
      v.currentTime = t;
      await waitEvent(v, 'seeked');
      step(t);
    }
  }
  if (job.signal.aborted) return;
  finishFile((performance.now() - wall0) / 1000);
}

function updateProgress(mt) {
  const d = el.video.duration || 1;
  const p = Math.min(100, (mt / d) * 100);
  el.progressBar.style.width = `${p.toFixed(1)}%`;
  el.progressText.textContent = `分析中 ${p.toFixed(0)}% · ${el.video.playbackRate.toFixed(1)}× 速`;
}

function finishFile(wallSec) {
  running = false;
  analyzer.finish();
  mode = 'review';
  const v = el.video;
  v.pause();
  v.playbackRate = 1;
  v.controls = true;
  const dur = v.duration || 0;
  el.progressBar.style.width = '100%';
  el.progressText.textContent = '';
  el.progress.hidden = true; // 不要擋住影片播放控制列
  setHint('');
  const doneText = `✅ 分析完成：影片 ${dur.toFixed(1)} 秒，耗時 ${wallSec.toFixed(1)} 秒（${(dur / Math.max(wallSec, 0.1)).toFixed(1)}× 即時速度）。可拖曳影片時間軸，或點下方任一下回看。`;
  el.exCamera.textContent = doneText;
  const total = analyzer.sets.reduce((s, x) => s + x.reps, 0);
  const good = analyzer.sets.reduce((s, x) => s + x.good, 0);
  el.metrics.innerHTML = [[String(total), '總次數'], [String(good), '標準次數'], [`${dur.toFixed(0)} 秒`, '影片長度']]
    .map(([v, k]) => `<div class="metric"><b>${v}</b><span>${k}</span></div>`).join('');
  if (!total) el.exCamera.textContent = `${doneText} 但沒有偵測到完整的動作次數，請確認全身入鏡，或在上方手動指定動作後再分析一次。`;
  setUI();
  drawReview();
}

// 檢視模式：依影片目前時間畫出當時的骨架與警示
function drawReview() {
  if (mode !== 'review' || !reviewFrames.length) return;
  const t = el.video.currentTime * 1000;
  let lo = 0, hi = reviewFrames.length - 1;
  while (lo < hi) { const m = (lo + hi + 1) >> 1; if (reviewFrames[m].t <= t) lo = m; else hi = m - 1; }
  const fr = reviewFrames[lo];
  const near = Math.abs(fr.t - t) < 400 ? fr : null;
  syncCanvasSize();
  drawPose(ctx, near?.lm || null, { mirror: false, bad: new Map(near?.bad || []) });
  renderAlerts(near?.rules || []);
}
el.video.addEventListener('seeked', drawReview);
el.video.addEventListener('timeupdate', drawReview);
el.video.addEventListener('play', function loop() {
  if (mode !== 'review') return;
  drawReview();
  if (!el.video.paused && !el.video.ended) {
    if ('requestVideoFrameCallback' in el.video) el.video.requestVideoFrameCallback(() => loop());
    else requestAnimationFrame(loop);
  }
});

function seekReview(sec) {
  if (mode !== 'review') return;
  el.video.pause();
  el.video.currentTime = Math.max(0, sec);
  el.stage.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

// ───────── 停止 / 介面狀態 ─────────
async function stopAll(showStart = false) {
  running = false;
  fileJob?.abort();
  fileJob = null;
  if (stream) { stream.getTracks().forEach((t) => t.stop()); stream = null; }
  el.video.pause();
  releaseWakeLock();
  voice.stop();
  hideRest();
  if (analyzer && (mode === 'live' || mode === 'file')) analyzer.finish();
  const wasMode = mode;
  mode = null;
  if (showStart || wasMode) setUI();
}

function setUI() {
  const active = mode === 'live' || mode === 'file' || mode === 'review';
  el.start.hidden = active;
  el.btnStop.hidden = !active;
  el.btnStop.textContent = mode === 'review' ? '✕ 關閉影片' : '■ 停止';
  el.btnFlip.hidden = mode !== 'live';
  el.btnFile2.hidden = mode !== 'review';
  el.repBadge.hidden = !active;
  el.fpsChip.hidden = !(mode === 'live' || mode === 'file');
  el.progress.hidden = mode !== 'file';
  el.stage.classList.toggle('review', mode === 'review');
  renderPlan();
  if (!active) {
    setHint('');
    renderAlerts([]);
    ctx.clearRect(0, 0, el.canvas.width, el.canvas.height);
    el.canvas.width = 0; // 下次開始時重新同步尺寸與畫面比例
    el.stage.style.removeProperty('--video-ar');
    el.video.controls = false;
    setStatus('');
  }
}

// ───────── 工具 ─────────
function waitEvent(target, name) {
  return new Promise((resolve, reject) => {
    const ok = () => { cleanup(); resolve(); };
    const bad = () => { cleanup(); reject(Object.assign(new Error(`${name} failed`), { name: 'BadVideo' })); };
    const cleanup = () => { target.removeEventListener(name, ok); target.removeEventListener('error', bad); };
    target.addEventListener(name, ok, { once: true });
    target.addEventListener('error', bad, { once: true });
  });
}

function errorText(e) {
  switch (e?.name) {
    case 'NotAllowedError': case 'SecurityError':
      return '沒有相機權限。iPhone 請到「設定 → Safari → 相機」改為允許，或點網址列的「aA」→ 網站設定。';
    case 'NotFoundError': case 'OverconstrainedError': return '找不到可用的相機。';
    case 'NotReadableError': return '相機正被其他 App 使用中，請關閉後再試。';
    case 'Insecure': return '此瀏覽器不支援相機，或網頁不是透過 HTTPS 開啟。';
    case 'BadVideo': return '無法讀取這個影片。若是電腦上的 iPhone HEVC 影片，請改用 Safari 或轉成 MP4（H.264）。';
    default: return `AI 模型載入或執行失敗，請確認網路連線後重試。（${e?.message || e}）`;
  }
}

function fmtTime(ms) {
  const s = Math.max(0, ms / 1000);
  return `${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, '0')}`;
}

function escapeHTML(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// ───────── 動作選單 / 說明 / 設定 ─────────
el.exSelect.innerHTML = '<option value="plan">📋 依今日計畫</option><option value="auto">🤖 自動偵測</option>' +
  EXERCISES.map((e) => `<option value="${e.id}">${e.name}（${e.en}）</option>`).join('');
el.exSelect.value = settings.exercise;
el.exSelect.addEventListener('change', () => {
  settings.exercise = el.exSelect.value;
  saveSettings();
  if (settings.exercise === 'plan' && !planStore.active?.items.length) openPlanEditor();
  applyMode();
});

function renderInfo(id) {
  for (const b of el.infoTabs.children) b.classList.toggle('on', b.dataset.id === id);
  if (id === 'guide') {
    el.infoBody.innerHTML = `<div class="std">
      <h3>拍攝方式</h3><ul>
        <li>手機直立固定（腳架、水壺或靠牆），保持畫面水平，距離約 2–3 公尺，讓<b>頭到腳</b>都在畫面內。</li>
        <li>多數動作從<b>側面或斜側 45°</b>最能看出軀幹角度、深度與槓鈴路徑；側平舉與膝蓋內夾從<b>正面</b>看最清楚。</li>
        <li>光線充足、背景單純、穿著與背景顏色不同，辨識會更準。</li></ul>
      <h3>運作原理</h3><ul>
        <li>MediaPipe Pose 在手機上偵測 33 個身體關鍵點（含 3D 座標），每秒約分析 ${settings.fps} 次，不需逐格處理。</li>
        <li>由關節角度與軀幹方向的時間序列辨識動作，鎖定後計次，並逐格與每下比對下列標準。</li>
        <li>警示需連續數個畫格成立才會出現，避免誤報；可在設定調整嚴格度。</li>
        <li>畫面中有多個人時，只追蹤<b>最靠近鏡頭</b>的那位；你暫時走開時，也不會改去分析比你遠的旁人。</li></ul>
      <h3>今日訓練計畫</h3><ul>
        <li>事先排好動作、組數、次數與休息時間。依計畫訓練時 App 已知道你要做什麼，<b>第一下就開始計次與檢查</b>，不需要等自動辨識。</li>
        <li>每組做完、停下約 3–7 秒後自動記錄並開始休息倒數；提早開始下一組也會自動接上。</li>
        <li>沒照順序做也沒關係：做的是計畫裡的其他動作時會自動切換；也可以點計畫清單直接跳到某個動作。</li>
        <li>計畫存在這台裝置上；按「傳到其他裝置」可把計畫用連結傳到手機或電腦。</li></ul>
      <h3>注意</h3><ul>
        <li>AI 判斷僅供參考，無法取代合格教練；有疼痛或傷病請先諮詢專業人員。</li>
        <li>單一鏡頭無法直接看到脊椎彎曲（圓背），請以側面拍攝並自行留意背部中立。</li></ul></div>`;
    return;
  }
  const ex = EX_BY_ID[id];
  el.infoBody.innerHTML = `<div class="std">
    <h3>📱 建議拍攝</h3><p class="muted">${escapeHTML(ex.camera)}</p>
    <h3>標準要點</h3><ul>${ex.standards.map((s) => `<li>${escapeHTML(s)}</li>`).join('')}</ul>
    <h3>App 會檢查</h3><ul>${ex.rules.map((r) => `<li><div class="rule"><span class="sev ${r.severity}">${r.severity === 'error' ? '錯誤' : '提醒'}</span>
      <span><b>${escapeHTML(r.msg)}</b> — ${escapeHTML(r.tip)}<br><span class="muted">判定：${escapeHTML(describeRule(r, settings.looseness))}${
        r.views.length < 3 ? `（${r.views.map((v) => VIEW_LABEL[v]).join('/')}拍攝時）` : ''}${r.kind === 'rep' ? '，每下檢查' : ''}</span></span></div></li>`).join('')}</ul>
    <h3>參考來源</h3><ul>${ex.sources.map(([t, u]) => `<li><a href="${u}" target="_blank" rel="noopener">${escapeHTML(t)}</a></li>`).join('')}</ul></div>`;
}
el.infoTabs.innerHTML = '<button data-id="guide">使用說明</button>' +
  EXERCISES.map((e) => `<button data-id="${e.id}">${e.name}</button>`).join('');
el.infoTabs.addEventListener('click', (e) => { const id = e.target.dataset?.id; if (id) renderInfo(id); });
el.btnInfo.addEventListener('click', () => {
  const cur = analyzer?.locked?.id || (EX_BY_ID[settings.exercise] ? settings.exercise : 'guide');
  renderInfo(cur);
  el.infoDlg.showModal();
});

const setFps = $('setFps'), setVideoFps = $('setVideoFps'), setModel = $('setModel'), setLoose = $('setLoose');
const setVoice = $('setVoice'), setAngles = $('setAngles');
setModel.innerHTML = Object.entries(MODELS).map(([k, m]) => `<option value="${k}">${m.label}・${m.mb} MB</option>`).join('');
setFps.value = String(settings.fps);
setVideoFps.value = String(settings.videoFps);
setModel.value = settings.model;
setLoose.value = String(settings.looseness);
setVoice.checked = settings.voice;
setAngles.checked = settings.angles;
el.btnSettings.addEventListener('click', () => el.settingsDlg.showModal());
setFps.addEventListener('change', () => { settings.fps = Number(setFps.value); saveSettings(); });
setVideoFps.addEventListener('change', () => { settings.videoFps = Number(setVideoFps.value); saveSettings(); });
setLoose.addEventListener('change', () => {
  settings.looseness = Number(setLoose.value); saveSettings();
  analyzer?.setLooseness(settings.looseness);
});
setVoice.addEventListener('change', () => { settings.voice = setVoice.checked; voice.enabled = settings.voice; saveSettings(); if (settings.voice) voice.unlock(); });
setAngles.addEventListener('change', () => { settings.angles = setAngles.checked; saveSettings(); });
setModel.addEventListener('change', async () => {
  settings.model = setModel.value; saveSettings();
  if (mode === 'live') {
    try { await ensureModel(); } catch (e) { setStatus(errorText(e), true); }
  }
});

// ───────── 今日訓練計畫：進行中 ─────────
function exName(id) { return EX_BY_ID[id]?.name || id; }
function fmtRest(sec) { return sec >= 60 ? `${Math.floor(sec / 60)} 分${sec % 60 ? ` ${sec % 60} 秒` : ''}` : `${sec} 秒`; }
function fmtClock(sec) { const s = Math.ceil(sec); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; }

function announcePlan(prefix = '') {
  const cur = planStore.current();
  if (!cur || mode !== 'live') return;
  voice.say(`${prefix}${exName(cur.item.ex)}，第 ${cur.setNo} 組，${cur.item.reps} 下`, { priority: true });
}

/** 計畫模式中偵測到使用者改做計畫裡的另一個動作：把目前項目移過去 */
function onPlanSwitch(ex) {
  const items = planStore.active?.items || [];
  const it = items.find((x) => x.ex === ex.id && planStore.doneSets(x).length < x.sets) || items.find((x) => x.ex === ex.id);
  if (!it || !analyzer) return;
  planStore.select(it.uid);
  analyzer.tag = it.uid;
  analyzer.targetReps = it.reps;
  hideRest();
  renderPlan();
}

/** 一組結束（已記錄）：前進到下一組並開始休息倒數 */
function afterPlanSet(set, item, no) {
  if (!running || !planLive()) return;
  const next = planStore.current();
  applyMode({ announce: false });
  if (!next) {
    showPlanDone();
    voice.say('今日計畫完成，辛苦了！', { priority: true });
    return;
  }
  const left = item.rest - (performance.now() - set.tEnd) / 1000; // 從最後一下結束起算
  const nextText = `${exName(next.item.ex)} 第 ${next.setNo}/${next.item.sets} 組 · ${next.item.reps} 下`;
  if (left < 5) { announcePlan('下一組，'); return; }
  startRest(left, nextText);
  voice.say(`第 ${no} 組完成，休息 ${fmtRest(item.rest)}。下一組：${exName(next.item.ex)}，${next.item.reps} 下`, { priority: true });
}

function startRest(sec, nextText) {
  hideRest();
  rest = { until: performance.now() + sec * 1000, total: sec, timer: setInterval(tickRest, 250) };
  el.restBox.classList.remove('go');
  el.restLabel.textContent = '休息';
  el.restNext.textContent = `下一組：${nextText}`;
  el.btnRestSkip.textContent = '跳過休息';
  el.restBox.hidden = false;
  el.stage.classList.add('resting');
  tickRest();
}

function tickRest() {
  if (!rest) return;
  const now = performance.now();
  if (rest.go || rest.done) { if (now > rest.goUntil) hideRest(); return; }
  const left = (rest.until - now) / 1000;
  if (left <= 0) {
    rest.go = true;
    rest.goUntil = now + 4000;
    el.restBox.classList.add('go');
    el.restLabel.textContent = '休息結束';
    el.restTime.textContent = '開始！';
    el.btnRestSkip.textContent = '關閉';
    announcePlan('休息結束。');
    return;
  }
  el.restTime.textContent = fmtClock(left);
  if (!rest.warned && left <= 10 && rest.total > 20) { rest.warned = true; voice.say('還有 10 秒', { priority: true }); }
}

function hideRest() {
  if (rest) clearInterval(rest.timer);
  rest = null;
  el.restBox.hidden = true;
  el.stage.classList.remove('resting');
}

function showPlanDone() {
  hideRest();
  const t = planStore.totals();
  rest = { done: true, goUntil: performance.now() + 15000, timer: setInterval(tickRest, 500) };
  el.restBox.classList.add('go');
  el.restLabel.textContent = '🎉 今日計畫完成';
  el.restTime.textContent = `${t.setsDone} 組`;
  el.restNext.textContent = `共 ${t.reps} 下，標準 ${t.reps ? Math.round((t.good / t.reps) * 100) : 0}%。之後改為自動偵測。`;
  el.btnRestSkip.textContent = '關閉';
  el.restBox.hidden = false;
  el.stage.classList.add('resting');
}

function updateRepTarget() {
  const target = planLive() ? analyzer?.targetReps : 0;
  el.repTarget.textContent = target ? `/${target}` : '';
  const cur = planLive() ? planStore.current() : null;
  el.repSet.hidden = !cur;
  if (cur) el.repSet.textContent = `${exName(cur.item.ex)} 第 ${cur.setNo}/${cur.item.sets} 組`;
}

/** 跳到下一組：進行中的這組若已有次數就照實記錄，否則記為略過 */
function planNext() {
  const cur = planStore.current();
  if (!cur) return;
  hideRest();
  const before = planStore.doneSets(cur.item).length;
  if (mode === 'live' && analyzer?.tag === cur.item.uid && analyzer.coach?.reps.length) {
    planApplying = true;
    try { analyzer.setMode(analyzer.mode, {}); } finally { planApplying = false; }
  }
  if (planStore.doneSets(cur.item).length === before) planStore.recordSet(cur.item.uid, { skipped: true });
  if (mode === 'live') applyMode();
  else renderPlan();
  if (mode === 'live' && !planStore.current()) showPlanDone();
}

function renderPlan() {
  renderStartPlan();
  updateRepTarget();
  if (!mode) { // 尚未開始：頂端標籤顯示目前模式
    el.exChip.classList.remove('locked', 'tentative');
    el.exChip.textContent = planOn() ? '📋 今日計畫' : EX_BY_ID[settings.exercise]?.name || '自動偵測';
  }
  const p = planStore.active;
  const show = settings.exercise === 'plan' && !!p;
  el.planCard.hidden = !show;
  if (!show) return;
  const cur = planStore.current();
  const tot = planStore.totals();
  el.planTitle.textContent = `📋 ${p.name}`;
  el.planMeta.textContent = `${tot.setsDone}/${tot.setsTotal} 組`;
  el.btnPlanSkip.disabled = !cur;
  el.btnPlanReset.disabled = !tot.setsDone;
  const parts = [];
  if (!p.items.length) parts.push('<li class="muted">計畫還是空的，按「編輯」加入動作。</li>');
  else if (!cur) {
    const pct = tot.reps ? Math.round((tot.good / tot.reps) * 100) : 0;
    parts.push(`<li class="plan-done">🎉 今日計畫完成：共 ${tot.reps} 下，標準 ${pct}%</li>`);
  }
  p.items.forEach((it, i) => {
    const done = planStore.doneSets(it);
    const isCur = cur?.item.uid === it.uid;
    const chips = [];
    for (let k = 0; k < Math.max(it.sets, done.length); k++) {
      const d = done[k];
      if (d?.skipped) chips.push('<i class="skip" title="略過">略</i>');
      else if (d) chips.push(`<i class="${d.good / d.reps >= 0.8 ? 'ok' : 'meh'}" title="第 ${k + 1} 組：${d.reps} 下，標準 ${d.good}">${d.reps}</i>`);
      else chips.push(`<i class="${isCur && k === done.length ? 'now' : ''}" title="第 ${k + 1} 組">${k + 1}</i>`);
    }
    const cls = ['plan-item', isCur ? 'cur' : '', done.length >= it.sets ? 'done' : ''].filter(Boolean).join(' ');
    parts.push(`<li class="${cls}" data-uid="${it.uid}" title="點一下改做這個動作">
      <span class="pi-name">${isCur ? '▶ ' : ''}${i + 1}. ${escapeHTML(exName(it.ex))}</span>
      <span class="pi-target">${it.sets} 組 × ${it.reps} 下 · 休 ${fmtRest(it.rest)}</span>
      <span class="pi-sets">${chips.join('')}</span></li>`);
  });
  el.planList.innerHTML = parts.join('');
}

function renderStartPlan() {
  const on = planOn();
  el.btnLive.textContent = on ? '📷 開始今日計畫（鏡頭）' : '📷 開啟鏡頭即時分析';
  el.startPlan.hidden = !on;
  if (!on) return;
  const p = planStore.active;
  const cur = planStore.current();
  const t = planStore.totals();
  el.startPlan.innerHTML = cur
    ? `📋 <b>${escapeHTML(p.name)}</b>（已完成 ${t.setsDone}/${t.setsTotal} 組）<br>下一組：${escapeHTML(exName(cur.item.ex))} 第 ${cur.setNo}/${cur.item.sets} 組 × ${cur.item.reps} 下`
    : `📋 <b>${escapeHTML(p.name)}</b>：今天已全部完成 🎉（再開始會改為自動偵測）`;
}

el.planList.addEventListener('click', (e) => {
  const li = e.target.closest('.plan-item');
  const it = li && planStore.itemByUid(li.dataset.uid);
  if (!it) return;
  if (planStore.doneSets(it).length >= it.sets) { toast(`${exName(it.ex)}今天已做完；要重做請按「重新開始」`); return; }
  if (planStore.current()?.item.uid === it.uid) return;
  planStore.select(it.uid);
  if (mode === 'live') applyMode();
  else renderPlan();
});
el.btnPlanSkip.addEventListener('click', planNext);
el.btnPlanEdit.addEventListener('click', openPlanEditor);
el.btnPlanReset.addEventListener('click', () => {
  if (!confirm('清除今天的計畫進度，從第一組重新開始？')) return;
  planStore.resetProgress();
  if (mode === 'live') applyMode();
  else renderPlan();
});
el.btnRestSkip.addEventListener('click', () => {
  const wasRest = rest && !rest.go && !rest.done;
  hideRest();
  if (wasRest) announcePlan();
});

// ───────── 今日訓練計畫：編輯 ─────────
function openPlanEditor() {
  if (!planStore.active) planStore.add({ name: '今日計畫', items: [] });
  renderEditor();
  el.planDlg.showModal();
}

function restOptions(sel) {
  const list = [...new Set([...REST_CHOICES, sel])].sort((a, b) => a - b);
  return list.map((s) => `<option value="${s}"${s === sel ? ' selected' : ''}>${s ? fmtRest(s) : '不休息'}</option>`).join('');
}

function renderEditor() {
  const p = planStore.active;
  el.peSelect.innerHTML = planStore.plans.map((x) => `<option value="${x.id}">${escapeHTML(x.name)}</option>`).join('');
  el.peSelect.value = p.id;
  if (document.activeElement !== el.peName) el.peName.value = p.name;
  el.peItems.innerHTML = p.items.length
    ? p.items.map((it, i) => `<li class="pe-item" data-uid="${it.uid}">
      <span class="pe-idx">${i + 1}</span>
      <select class="pe-ex" data-k="ex" aria-label="動作">${EXERCISES.map((e) => `<option value="${e.id}"${e.id === it.ex ? ' selected' : ''}>${e.name}</option>`).join('')}</select>
      <span class="pe-nums">
        <label><input type="number" inputmode="numeric" min="1" max="10" data-k="sets" value="${it.sets}" aria-label="組數">組</label>
        <label>×<input type="number" inputmode="numeric" min="1" max="50" data-k="reps" value="${it.reps}" aria-label="每組次數">下</label>
        <label>休息<select data-k="rest" aria-label="組間休息">${restOptions(it.rest)}</select></label>
      </span>
      <span class="pe-btns">
        <button class="btn" type="button" data-act="up" aria-label="上移"${i === 0 ? ' disabled' : ''}>↑</button>
        <button class="btn" type="button" data-act="down" aria-label="下移"${i === p.items.length - 1 ? ' disabled' : ''}>↓</button>
        <button class="btn" type="button" data-act="del" aria-label="刪除">✕</button>
      </span></li>`).join('')
    : '<li class="muted">還沒有動作：按「＋ 加入動作」，或從下面的範本開始。</li>';
  const est = estimateMinutes(p);
  el.peSummary.textContent = p.items.length
    ? `共 ${p.items.length} 個動作、${est.sets} 組，預估約 ${est.minutes} 分鐘（含組間休息）。`
    : '';
  el.peTemplates.innerHTML = '<span class="muted">範本：</span>' +
    TEMPLATES.map((t, i) => `<button type="button" data-tpl="${i}">${escapeHTML(t.name)}</button>`).join('') +
    '<button type="button" data-import="1">📥 貼上連結匯入</button>';
}

function editorChanged() {
  planStore.save();
  const est = estimateMinutes(planStore.active);
  if (planStore.active.items.length) el.peSummary.textContent = `共 ${planStore.active.items.length} 個動作、${est.sets} 組，預估約 ${est.minutes} 分鐘（含組間休息）。`;
}

el.peItems.addEventListener('change', (e) => {
  const k = e.target.dataset?.k;
  const it = k && planStore.itemByUid(e.target.closest('.pe-item')?.dataset.uid);
  if (!it) return;
  if (k === 'ex') it.ex = e.target.value;
  else {
    const [lo, hi] = k === 'sets' ? [1, 10] : k === 'reps' ? [1, 50] : [0, 600];
    const v = Math.round(Number(e.target.value));
    it[k] = Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : it[k];
    e.target.value = String(it[k]);
  }
  editorChanged();
});
el.peItems.addEventListener('click', (e) => {
  const act = e.target.closest('[data-act]')?.dataset.act;
  const uid = e.target.closest('.pe-item')?.dataset.uid;
  const items = planStore.active.items;
  const i = items.findIndex((x) => x.uid === uid);
  if (!act || i < 0) return;
  if (act === 'del') items.splice(i, 1);
  else {
    const j = act === 'up' ? i - 1 : i + 1;
    if (j < 0 || j >= items.length) return;
    [items[i], items[j]] = [items[j], items[i]];
  }
  planStore.save();
  renderEditor();
});
el.peAdd.addEventListener('click', () => {
  const items = planStore.active.items;
  const unused = EXERCISES.find((e) => !items.some((x) => x.ex === e.id));
  items.push(makeItem(unused?.id || 'squat', 3, 10, 90));
  planStore.save();
  renderEditor();
  el.peItems.lastElementChild?.scrollIntoView({ block: 'nearest' });
});
el.peName.addEventListener('input', () => {
  planStore.active.name = el.peName.value.trim().slice(0, 30) || '我的計畫';
  planStore.save();
  const opt = el.peSelect.selectedOptions[0];
  if (opt) opt.textContent = planStore.active.name;
});
el.peSelect.addEventListener('change', () => { planStore.setActive(el.peSelect.value); renderEditor(); });
el.peNew.addEventListener('click', () => {
  planStore.add({ name: `計畫 ${planStore.plans.length + 1}`, items: [] });
  renderEditor();
  el.peName.focus();
});
el.peDel.addEventListener('click', () => {
  const p = planStore.active;
  if (!confirm(`刪除計畫「${p.name}」？`)) return;
  planStore.remove(p.id);
  if (!planStore.active) planStore.add({ name: '今日計畫', items: [] });
  renderEditor();
});
el.peTemplates.addEventListener('click', (e) => {
  if (e.target.dataset?.import) { importPlanText(prompt('貼上 FormCoach 計畫連結：') || ''); return; }
  const t = TEMPLATES[Number(e.target.dataset?.tpl)];
  if (!t) return;
  const p = planStore.active;
  if (!p.items.length) { // 目前計畫是空的：直接套用範本
    const tp = planFromTemplate(t);
    p.items = tp.items;
    if (/^(今日計畫|計畫 \d+|我的計畫)$/.test(p.name)) p.name = t.name;
    planStore.save();
  } else planStore.add(planFromTemplate(t));
  renderEditor();
});
el.peShare.addEventListener('click', sharePlan);
el.peDone.addEventListener('click', () => {
  if (!planStore.active?.items.length) { toast('先加入至少一個動作'); return; }
  settings.exercise = 'plan';
  saveSettings();
  el.exSelect.value = 'plan';
  el.planDlg.close();
});
el.planDlg.addEventListener('close', () => {
  // 排好計畫後直接關閉也視為要依計畫訓練
  if (settings.exercise !== 'plan' && planStore.active?.items.length) {
    settings.exercise = 'plan';
    saveSettings();
    el.exSelect.value = 'plan';
    applyMode();
    return;
  }
  if (settings.exercise === 'plan' && mode === 'live') {
    // 編輯後：目前項目或動作有變就重新套用，否則只更新目標次數
    const cur = planStore.current();
    if (!planOn() || !cur || analyzer?.tag !== cur.item.uid || analyzer?.locked?.id !== cur.item.ex) applyMode();
    else { analyzer.allowed = planExercises(); analyzer.targetReps = cur.item.reps; renderPlan(); }
  } else renderPlan();
});

// ── 傳到其他裝置：計畫編在網址 #plan=… 裡（不經過伺服器）──
async function sharePlan() {
  const p = planStore.active;
  if (!p?.items.length) { toast('計畫是空的'); return; }
  const url = `${location.origin}${location.pathname}#plan=${encodePlan(p)}`;
  if (navigator.share && matchMedia('(pointer: coarse)').matches) {
    try { await navigator.share({ title: `FormCoach 訓練計畫：${p.name}`, url }); return; } catch (e) { if (e?.name === 'AbortError') return; }
  }
  try { await navigator.clipboard.writeText(url); toast('已複製連結：在另一台裝置用瀏覽器打開，或在計畫頁按「貼上連結匯入」'); }
  catch { prompt('複製這個連結，到另一台裝置打開即可匯入：', url); }
}

function importPlanText(text) {
  const m = String(text).match(/plan=([\w-]+)/);
  if (!m) { if (text) toast('看不懂這個連結'); return false; }
  const p = decodePlan(m[1]);
  if (!p) { toast('計畫連結無效或不完整'); return false; }
  const list = p.items.map((it) => `・${exName(it.ex)} ${it.sets} 組 × ${it.reps} 下`).join('\n');
  if (!confirm(`匯入訓練計畫「${p.name}」？\n${list}`)) return false;
  planStore.add(p);
  settings.exercise = 'plan';
  saveSettings();
  el.exSelect.value = 'plan';
  if (el.planDlg.open) renderEditor();
  renderPlan();
  toast(`已匯入「${p.name}」`);
  return true;
}

let toastTimer = 0;
function toast(msg) {
  // 對話框開著時 toast 會被擋住：改顯示在計畫編輯器的摘要列
  if (el.planDlg.open) { el.peSummary.textContent = msg; return; }
  el.toast.textContent = msg;
  el.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.toast.hidden = true; }, 3000);
}

// ───────── 按鈕 ─────────
el.btnLive.addEventListener('click', startLive);
el.btnStop.addEventListener('click', () => {
  if (mode === 'review') {
    el.video.removeAttribute('src');
    el.video.load();
    mode = null;
    setUI();
  } else stopAll(true);
});
el.btnFlip.addEventListener('click', flipCamera);
el.btnPlan.addEventListener('click', openPlanEditor);
for (const input of [el.fileInput, el.fileInput2]) {
  input.addEventListener('change', () => { startFile(input.files?.[0]); input.value = ''; });
}

// 開啟分享連結（或在已開啟的頁面貼上連結）：匯入其中的計畫
function checkHashPlan() {
  if (!/[#&]plan=/.test(location.hash)) return;
  const h = location.hash;
  history.replaceState(null, '', location.pathname + location.search);
  setTimeout(() => importPlanText(h), 300);
}
checkHashPlan();
window.addEventListener('hashchange', checkHashPlan);
renderPlan();

// ───────── 背景預載 AI 模型（使用者按開始時通常已就緒）─────────
const preload = () => {
  if (engine.ready) return;
  engine.load(settings.model, (t) => { if (!mode) setStatus(t.replace('模型就緒', '✅ AI 模型已就緒')); })
    .catch((e) => console.warn('預載失敗（按開始時會再試）', e));
};
if ('requestIdleCallback' in window) requestIdleCallback(preload, { timeout: 1500 });
else setTimeout(preload, 600);

// ───────── PWA：離線快取與自動更新 ─────────
if ('serviceWorker' in navigator && location.protocol === 'https:') {
  navigator.serviceWorker.register('sw.js').catch((e) => console.warn('SW 註冊失敗', e));
}

// 測試用（自動化檢查）
window.__formcoach = { settings, engine, reviewFrames, get analyzer() { return analyzer; }, get mode() { return mode; }, startFile, startLive };
