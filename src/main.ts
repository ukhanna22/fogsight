/**
 * FogSight app controller. A single page: no routes and no hash changes,
 * because those can re-trigger the camera permission in iOS Home Screen mode.
 */
import { CameraError, CameraManager } from './core/camera';
import { FrameLoop, hasRVFC, type FrameInfo } from './core/frameloop';
import { StallWatchdog } from './core/watchdog';
import { describeLens } from './core/lens';
import { loadSettings, saveSettings, NOTICE_VERSION, type Mode, type SightDistance, type Zoom, type ContrastLimit } from './core/settings';
import { Pipeline, STATS_H, STATS_W, type View } from './gl/pipeline';
import { analyze, decodeStats } from './core/fogstats';
import { FogEstimator, type EstimatorOutput } from './core/estimator';
import { buildParams, processingAmount } from './core/params';
import { PerfController } from './core/perf';
import { MotionTracker, type MotionState } from './core/motion';
import { GpsSpeed } from './core/gps';
import { exceedsSight, stoppingDistance } from './core/safety';
import { ScreenWake } from './core/wakelock';
import { WarningSound } from './core/sound';
import { isIOS, isStandalone, registerServiceWorker } from './core/pwa';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const show = (el: HTMLElement, on: boolean) => {
  if (el.hidden === on) el.hidden = !on;
};

// ---------------------------------------------------------------- state
let settings = loadSettings();
const save = () => saveSettings(settings);

const video = $<HTMLVideoElement>('cam');
let canvas = $<HTMLCanvasElement>('view');
let pipeline: Pipeline | null = null;

const estimator = new FogEstimator();
const perf = new PerfController();
const watchdog = new StallWatchdog();
const motion = new MotionTracker();
const gps = new GpsSpeed();
const wake = new ScreenWake();
const sound = new WarningSound();
const camera = new CameraManager(video, { onInterrupted: (reason) => void restartCamera(reason) });
const loop = new FrameLoop(onFrame);

type SourceKind = 'none' | 'camera' | 'test-image' | 'test-video';
let source: SourceKind = 'none';
let sourceEl: HTMLVideoElement | HTMLImageElement | null = null;
let testUrl: string | null = null;
let testVideo: HTMLVideoElement | null = null;
let cameraWanted = false;
let restarting = false;
let est: EstimatorOutput | null = null;
let lastStatsAt = 0;
let frameNo = 0;
let showOriginal = false;
let split = false;
let glLost = false;
let glTimer = 0;
let parkedConfirmedUntil = 0;
let pendingParked: (() => void) | null = null;
let applyUpdate: (() => void) | null = null;
let wakeDismissed = false;
let wakeFailed = false;
let wasMoving = false;
let wasNoVis = false;
let gpsMessage = '';
let deferredInstall: { prompt(): Promise<void> } | null = null;
let lastRestartReason = '';
let fatalShown = false;
let stillDirty = false;

const dbg = { fps: 0, frameMs: 0, statsMs: 0, rendered: 0, arrived: 0, skipped: 0, windowStart: 0, skipRate: 0, latency: null as number | null };

// ---------------------------------------------------------------- pipeline + canvas
function createPipeline(): boolean {
  try {
    pipeline?.dispose();
  } catch {
    /* old context already gone */
  }
  pipeline = null;
  try {
    pipeline = new Pipeline(canvas);
    return true;
  } catch (e) {
    showError('graphics', e instanceof Error ? e.message : String(e));
    return false;
  }
}

function attachCanvasHandlers(c: HTMLCanvasElement): void {
  c.addEventListener('webglcontextlost', (e) => {
    e.preventDefault();
    glLost = true;
    show($('glreset'), true);
    watchdog.disarm();
    clearTimeout(glTimer);
    // If the browser does not restore the context, start over with a new canvas.
    glTimer = window.setTimeout(replaceCanvas, 3000);
  });
  c.addEventListener('webglcontextrestored', () => {
    clearTimeout(glTimer);
    recoverGraphics();
  });
}

function recoverGraphics(): void {
  if (createPipeline()) {
    glLost = false;
    show($('glreset'), false);
    estimator.reset();
    est = null;
    if (source === 'camera') watchdog.arm(performance.now());
  }
}

function replaceCanvas(): void {
  const fresh = canvas.cloneNode(false) as HTMLCanvasElement;
  canvas.replaceWith(fresh);
  canvas = fresh;
  attachCanvasHandlers(fresh);
  recoverGraphics();
}

function sourceSize(): { w: number; h: number } {
  if (!sourceEl) return { w: 0, h: 0 };
  if (sourceEl instanceof HTMLImageElement) return { w: sourceEl.naturalWidth, h: sourceEl.naturalHeight };
  return { w: sourceEl.videoWidth, h: sourceEl.videoHeight };
}

/** Sizes the canvas and returns the letterboxed rect (device px, GL origin bottom-left) plus its CSS box. */
function layout(): { rect: { x: number; y: number; w: number; h: number }; css: { x: number; y: number; w: number; h: number } } {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const cssW = canvas.clientWidth || window.innerWidth;
  const cssH = canvas.clientHeight || window.innerHeight;
  const cw = Math.max(1, Math.round(cssW * dpr));
  const ch = Math.max(1, Math.round(cssH * dpr));
  if (canvas.width !== cw) canvas.width = cw;
  if (canvas.height !== ch) canvas.height = ch;
  const { w: sw, h: sh } = sourceSize();
  const aspect = sw && sh ? sw / sh : 16 / 9;
  let w = cw;
  let h = Math.round(cw / aspect);
  if (h > ch) {
    h = ch;
    w = Math.round(ch * aspect);
  }
  const x = Math.round((cw - w) / 2);
  const y = Math.round((ch - h) / 2);
  return { rect: { x, y, w, h }, css: { x: x / dpr, y: y / dpr, w: w / dpr, h: h / dpr } };
}

function motionState(): MotionState {
  return settings.gpsEnabled ? motion.get(performance.now()) : 'unknown';
}

function currentView(): View {
  if (split && motionState() !== 'moving') return 'split';
  return showOriginal ? 'original' : 'enhanced';
}

// ---------------------------------------------------------------- frame processing
function onFrame(info: FrameInfo): void {
  if (!pipeline || glLost || !sourceEl) return;
  const now = info.now;
  dbg.arrived++;
  try {
    if (pipeline.isContextLost()) return;
    // Never queue work behind an unfinished frame: skip this one, take the next.
    if (pipeline.gpuBusy()) {
      dbg.skipped++;
      perf.sample({ now, cpuMs: 0, skipped: true });
      return;
    }
    const t0 = performance.now();
    const { w: sw, h: sh } = sourceSize();
    if (!sw || !sh) return;
    const k = Math.min(1, 1280 / Math.max(sw, sh));
    pipeline.setProcessingSize(sw * k * perf.scale, sh * k * perf.scale);

    const params = buildParams(settings, est, currentView());
    // A still test image is uploaded once; every camera or video frame is uploaded.
    const upload = source !== 'test-image' || stillDirty;
    stillDirty = false;
    pipeline.process(sourceEl, params, frameNo++ % 4 === 0, upload); // stats at ~7.5 Hz
    pipeline.present(layout().rect, params);
    if (source === 'camera') watchdog.frame(performance.now());
    dbg.rendered++;
    const cpu = performance.now() - t0;
    // Statistics run after the frame is on its way to the screen, off the latency path.
    const raw = pipeline.pollStats();
    if (raw) {
      const ts = performance.now();
      const stats = analyze(decodeStats(raw, STATS_W, STATS_H));
      const dt = lastStatsAt ? (now - lastStatsAt) / 1000 : 0.1;
      lastStatsAt = now;
      est = estimator.update(stats, dt);
      dbg.statsMs = performance.now() - ts;
    }
    dbg.frameMs = dbg.frameMs ? dbg.frameMs * 0.9 + cpu * 0.1 : cpu;
    if (info.captureTime !== null) dbg.latency = performance.now() - info.captureTime;
    perf.sample({ now, cpuMs: cpu, skipped: false });
  } catch (e) {
    if (pipeline?.isContextLost()) return; // handled by the context-loss events
    if (!fatalShown) {
      fatalShown = true;
      console.error(e);
      showError('graphics', e instanceof Error ? e.message : String(e));
    }
  }
}

// ---------------------------------------------------------------- camera lifecycle
async function startCamera(): Promise<void> {
  cameraWanted = true;
  show($('start'), false);
  if (!pipeline && !createPipeline()) return;
  source = 'camera';
  sourceEl = video;
  watchdog.arm(performance.now());
  try {
    const id = await camera.start(settings.lensId);
    if (id && id !== settings.lensId) {
      settings.lensId = id;
      settings.lensLabel = camera.activeLabel;
      save();
    }
    estimator.reset();
    est = null;
    lastStatsAt = 0;
    loop.startVideo(video);
    watchdog.arm(performance.now());
    renderLensList();
    renderCameraControls();
  } catch (e) {
    watchdog.disarm();
    source = 'none';
    sourceEl = null;
    handleCameraError(e);
  }
}

/** Fully stops the stream and opens a new one. */
async function restartCamera(reason: string, manual = false): Promise<void> {
  if (!cameraWanted || source !== 'camera' || restarting || document.visibilityState !== 'visible') return;
  restarting = true;
  lastRestartReason = reason;
  watchdog.restartBegan();
  loop.stop();
  camera.stop();
  if (!manual) await sleep(300); // a manual tap keeps its user activation for getUserMedia
  try {
    await camera.start(settings.lensId);
    loop.startVideo(video);
    watchdog.restartSucceeded(performance.now());
    renderCameraControls();
  } catch (e) {
    watchdog.restartFailed(performance.now());
    if (e instanceof CameraError && (e.kind === 'denied' || e.kind === 'insecure' || e.kind === 'unsupported')) {
      cameraWanted = false;
      source = 'none';
      watchdog.disarm();
      handleCameraError(e);
    }
  } finally {
    restarting = false;
  }
}

function stopCameraForBackground(): void {
  if (source !== 'camera') return;
  loop.stop();
  camera.stop();
  watchdog.disarm();
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') {
    stopCameraForBackground();
    void wake.release();
    return;
  }
  void requestWake();
  if (cameraWanted && source === 'camera') {
    watchdog.arm(performance.now());
    void restartCamera('returned to foreground');
  }
});

// Stall watchdog: cover the view the moment frames stop.
setInterval(() => {
  const cover = $('stalled');
  if (source !== 'camera' || glLost) {
    show(cover, false);
    return;
  }
  const r = watchdog.tick(performance.now());
  const title = $('stalled-title');
  const sub = $('stalled-sub');
  const btn = $('btn-restart');
  if (r.state === 'live' || r.state === 'idle') {
    show(cover, false);
  } else {
    // Never leave an old frame on screen behind the cover.
    if (r.state !== 'starting') pipeline?.clearScreen();
    show(cover, true);
    if (r.state === 'starting') {
      title.textContent = 'STARTING CAMERA';
      sub.textContent = 'Allow camera access if asked.';
      show(btn, false);
    } else if (r.state === 'stalled') {
      title.textContent = 'CAMERA STALLED';
      sub.textContent = 'Not live. Restarting the camera…';
      show(btn, false);
    } else {
      title.textContent = 'CAMERA STALLED';
      sub.textContent = 'The camera did not restart.';
      show(btn, true);
    }
  }
  if (r.shouldRestart) void restartCamera('stalled');
}, 50);

$('btn-restart').addEventListener('click', () => {
  watchdog.resetFailures();
  watchdog.arm(performance.now());
  cameraWanted = true;
  if (source !== 'camera') {
    void startCamera();
    return;
  }
  void restartCamera('manual', true);
});

// ---------------------------------------------------------------- errors
function showError(kind: string, detail = ''): void {
  const ios = isIOS();
  const title = $('error-title');
  const body = $('error-body');
  const p = (html: string) => `<p>${html}</p>`;
  let html = '';
  switch (kind) {
    case 'denied':
      title.textContent = 'Camera access is off';
      html = ios
        ? p('<b>Home Screen app:</b> open the iPhone <b>Settings</b> app › <b>Apps</b> › <b>Safari</b> › <b>Camera</b> › <b>Allow</b> (older iOS: Settings › Safari › Camera). Then swipe FogSight away in the app switcher and open it again.') +
          p('<b>In Safari:</b> tap <b>aA</b> in the address bar › <b>Website Settings</b> › <b>Camera</b> › <b>Allow</b>, then tap Try again.')
        : p('<b>In Chrome:</b> tap the icon left of the address › <b>Permissions</b> › <b>Camera</b> › <b>Allow</b>, then tap Try again.') +
          p('<b>Installed app:</b> long-press the FogSight icon › <b>App info</b> › <b>Permissions</b> › <b>Camera</b> › <b>Allow</b>.');
      break;
    case 'notfound':
      title.textContent = 'No rear camera found';
      html = p('FogSight needs a rear camera. If you picked a lens in Settings, it may no longer exist; tap Try again to use the default.');
      settings.lensId = null;
      save();
      break;
    case 'inuse':
      title.textContent = 'Camera is busy';
      html = p('Another app or a phone call may be using the camera. Close other camera apps, end any call, then tap Try again.');
      break;
    case 'insecure':
      title.textContent = 'Needs a secure address';
      html = p('The camera only works over <b>https://</b>. Open FogSight from its https address or its Home Screen icon.');
      break;
    case 'unsupported':
      title.textContent = 'Browser not supported';
      html = p('Use <b>Safari</b> on iPhone (iOS 16 or newer recommended) or <b>Chrome</b> on Android.');
      break;
    case 'graphics':
      title.textContent = 'Graphics problem';
      html = p('FogSight needs WebGL2 graphics. Update iOS or Chrome, close other apps, then try again.') + (detail ? `<p class="muted">${escapeHtml(detail)}</p>` : '');
      break;
    default:
      title.textContent = 'Camera problem';
      html = p('The camera could not start.') + (detail ? `<p class="muted">${escapeHtml(detail)}</p>` : '');
  }
  body.innerHTML = html;
  show($('error'), true);
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

function handleCameraError(e: unknown): void {
  if (e instanceof CameraError) showError(e.kind, e.message);
  else showError('other', e instanceof Error ? e.message : String(e));
}

$('btn-error-retry').addEventListener('click', () => {
  show($('error'), false);
  fatalShown = false;
  if (!pipeline || pipeline.isContextLost()) {
    if (!createPipeline()) return;
  }
  void startCamera();
});

// ---------------------------------------------------------------- wake lock, GPS
async function requestWake(): Promise<void> {
  if (source === 'none' && !cameraWanted) return;
  wakeFailed = !(await wake.request());
}

function startGps(): void {
  if (!GpsSpeed.supported) {
    gpsMessage = 'This browser has no GPS access.';
    return;
  }
  gpsMessage = 'Waiting for GPS fix…';
  gps.start(
    (f) => {
      motion.fix(f.speed, f.at);
      gpsMessage = f.speed === null ? `GPS fix (±${Math.round(f.accuracy)} m), speed not yet known.` : `GPS working (±${Math.round(f.accuracy)} m).`;
    },
    (denied, msg) => {
      gpsMessage = denied
        ? isIOS()
          ? 'Location is off for FogSight. iPhone Settings › Privacy & Security › Location Services › Safari Websites › While Using the App.'
          : 'Location is off for FogSight. Tap the icon left of the address › Permissions › Location › Allow.'
        : 'GPS: ' + msg;
    },
  );
}

function setGps(on: boolean): void {
  settings.gpsEnabled = on;
  save();
  if (on) startGps();
  else {
    gps.stop();
    motion.reset();
    gpsMessage = 'Speed warnings are off. FogSight cannot tell whether you are moving.';
  }
}

// ---------------------------------------------------------------- parked-only gating
function requireParked(action: () => void): void {
  const st = motionState();
  if (st === 'moving') return;
  if (st === 'parked' || performance.now() < parkedConfirmedUntil) {
    action();
    return;
  }
  pendingParked = action;
  show($('parked-confirm'), true);
}

$('btn-parked-yes').addEventListener('click', () => {
  parkedConfirmedUntil = performance.now() + 120000;
  show($('parked-confirm'), false);
  const a = pendingParked;
  pendingParked = null;
  a?.();
});
$('btn-parked-no').addEventListener('click', () => {
  pendingParked = null;
  show($('parked-confirm'), false);
});

function onStartedMoving(): void {
  for (const id of ['settings', 'install', 'parked-confirm']) show($(id), false);
  pendingParked = null;
  split = false;
  parkedConfirmedUntil = 0;
  if (source === 'test-image' || source === 'test-video') exitTestMode(true);
}

// ---------------------------------------------------------------- test mode (parked only)
async function enterTestMode(file: File): Promise<void> {
  cleanupTest();
  loop.stop();
  camera.stop();
  watchdog.disarm();
  if (!pipeline && !createPipeline()) return;
  testUrl = URL.createObjectURL(file);
  try {
    if (file.type.startsWith('video/')) {
      const v = document.createElement('video');
      v.muted = true;
      v.loop = true;
      v.playsInline = true;
      v.setAttribute('playsinline', '');
      v.setAttribute('muted', '');
      v.className = 'test-video';
      v.style.cssText = 'position:fixed;left:0;top:0;width:2px;height:2px;opacity:0.01;pointer-events:none';
      v.src = testUrl;
      document.body.appendChild(v);
      await v.play();
      testVideo = v;
      sourceEl = v;
      source = 'test-video';
      loop.startVideo(v);
    } else {
      const img = new Image();
      img.src = testUrl;
      await img.decode();
      sourceEl = img;
      source = 'test-image';
      stillDirty = true;
      loop.startStill();
    }
  } catch (e) {
    cleanupTest();
    showError('other', 'Could not open that file: ' + (e instanceof Error ? e.message : String(e)));
    return;
  }
  estimator.reset();
  est = null;
  lastStatsAt = 0;
  show($('settings'), false);
  show($('start'), false);
  show($('error'), false);
}

function cleanupTest(): void {
  if (testVideo) {
    testVideo.pause();
    testVideo.removeAttribute('src');
    testVideo.load();
    testVideo.remove();
    testVideo = null;
  }
  if (testUrl) URL.revokeObjectURL(testUrl);
  testUrl = null;
}

function exitTestMode(restart: boolean): void {
  if (source !== 'test-image' && source !== 'test-video') return;
  loop.stop();
  cleanupTest();
  source = 'none';
  sourceEl = null;
  estimator.reset();
  est = null;
  if (restart) void startCamera();
}

$('btn-error-close').addEventListener('click', () => {
  show($('error'), false);
  if (source === 'none') show($('start'), true);
});
$('btn-test-start').addEventListener('click', () => requireParked(() => $<HTMLInputElement>('file').click()));
$('btn-test-file').addEventListener('click', () => requireParked(() => $<HTMLInputElement>('file').click()));
$<HTMLInputElement>('file').addEventListener('change', (e) => {
  const input = e.target as HTMLInputElement;
  const f = input.files?.[0];
  input.value = '';
  if (f && motionState() !== 'moving') void enterTestMode(f);
});
$('btn-exit-test').addEventListener('click', () => exitTestMode(true));

// ---------------------------------------------------------------- main controls
const MODES: Mode[] = ['auto', 'day', 'night', 'mono'];
const MODE_LABEL: Record<Mode, string> = { auto: 'AUTO', day: 'DAY FOG', night: 'NIGHT FOG', mono: 'MONO' };
const ZOOMS: Zoom[] = [1, 1.5, 2];

$('toggle').addEventListener('click', () => {
  sound.unlock();
  showOriginal = !showOriginal;
  if (showOriginal) split = false;
  renderMain();
});
$('btn-mode').addEventListener('click', () =>
  requireParked(() => {
    settings.mode = MODES[(MODES.indexOf(settings.mode) + 1) % MODES.length];
    save();
    renderMain();
  }),
);
$('btn-zoom').addEventListener('click', () =>
  requireParked(() => {
    settings.zoom = ZOOMS[(ZOOMS.indexOf(settings.zoom) + 1) % ZOOMS.length];
    save();
    renderMain();
  }),
);
$('btn-split').addEventListener('click', () =>
  requireParked(() => {
    split = !split;
    if (split) showOriginal = false;
    renderMain();
  }),
);
$('btn-settings').addEventListener('click', () =>
  requireParked(() => {
    renderSettings();
    show($('settings'), true);
  }),
);
$('btn-update').addEventListener('click', () => requireParked(() => applyUpdate?.()));
$('btn-wake-dismiss').addEventListener('click', () => {
  wakeDismissed = true;
  show($('wake-banner'), false);
});
for (const b of document.querySelectorAll<HTMLButtonElement>('.close-sheet')) {
  b.addEventListener('click', () => show(b.closest('.sheet') as HTMLElement, false));
}

// Hidden debug panel: long-press the fog badge for one second (parked only).
{
  let timer = 0;
  const badge = $('fog-badge');
  badge.addEventListener('pointerdown', () => {
    timer = window.setTimeout(() => requireParked(() => setDebug(!settings.debug)), 1000);
  });
  for (const ev of ['pointerup', 'pointercancel', 'pointerleave']) badge.addEventListener(ev, () => clearTimeout(timer));
}

function setDebug(on: boolean): void {
  settings.debug = on;
  save();
  renderSettings();
}

function renderMain(): void {
  $('btn-mode').textContent = MODE_LABEL[settings.mode];
  $('btn-zoom').textContent = `ZOOM ${settings.zoom}x`;
  $('btn-split').textContent = split ? 'SPLIT ON' : 'SPLIT';
  $('btn-split').classList.toggle('on', split);
  const t = $('toggle');
  t.classList.toggle('original', showOriginal);
  $('toggle-label').textContent = showOriginal ? 'ORIGINAL' : 'ENHANCED';
  (t.querySelector('small') as HTMLElement).textContent = showOriginal ? 'tap for enhanced' : 'tap for original';
  document.body.classList.toggle('dim', settings.nightDim);
}

// ---------------------------------------------------------------- settings sheet
const segRenderers: (() => void)[] = [];
function seg(id: string, get: () => string, set: (v: string) => void): void {
  const el = $(id);
  el.addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest('button');
    if (!b || !b.dataset.v) return;
    set(b.dataset.v);
    save();
    renderSettings();
    renderMain();
  });
  segRenderers.push(() => el.querySelectorAll<HTMLButtonElement>('button').forEach((b) => b.classList.toggle('on', b.dataset.v === get())));
}

seg('seg-mode', () => settings.mode, (v) => (settings.mode = v as Mode));
seg('seg-limit', () => settings.contrastLimit, (v) => (settings.contrastLimit = v as ContrastLimit));
seg('seg-zoom', () => String(settings.zoom), (v) => (settings.zoom = Number(v) as Zoom));
seg('seg-sight', () => (settings.sightDistance === null ? 'off' : String(settings.sightDistance)), (v) => {
  settings.sightDistance = v === 'off' ? null : (Number(v) as SightDistance);
});
seg('seg-gps', () => (settings.gpsEnabled ? 'on' : 'off'), (v) => setGps(v === 'on'));
seg('seg-sound', () => (settings.sound ? 'on' : 'off'), (v) => {
  settings.sound = v === 'on';
  if (settings.sound) sound.unlock();
});
seg('seg-dim', () => (settings.nightDim ? 'on' : 'off'), (v) => (settings.nightDim = v === 'on'));
seg('seg-split', () => (split ? 'on' : 'off'), (v) => {
  split = v === 'on';
  if (split) showOriginal = false;
});

const strength = $<HTMLInputElement>('strength');
strength.addEventListener('input', () => {
  settings.strength = Number(strength.value) / 100;
  save();
  $('strength-val').textContent = `${strength.value}%`;
});

$('btn-install').addEventListener('click', () => openInstallGuide());
$('btn-install-start').addEventListener('click', () => openInstallGuide());
$('btn-notice').addEventListener('click', () => {
  show($('settings'), false);
  show($('notice'), true);
});
$('btn-debug').addEventListener('click', () => setDebug(!settings.debug));

function renderSettings(): void {
  segRenderers.forEach((r) => r());
  strength.value = String(Math.round(settings.strength * 100));
  $('strength-val').textContent = `${strength.value}%`;
  $('btn-debug').textContent = settings.debug ? 'Hide debug panel' : 'Show debug panel';
  $('gps-status').textContent = gpsMessage || (settings.gpsEnabled ? '' : 'Speed warnings are off.');
  renderLensList();
}

function renderLensList(): void {
  const list = $('lens-list');
  list.textContent = '';
  const active = camera.activeDeviceId;
  if (!camera.lenses.length) {
    list.innerHTML = '<p class="muted">Start the camera to list lenses.</p>';
    return;
  }
  for (const lens of camera.lenses) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'secondary';
    b.textContent = describeLens(lens.label) + (lens.deviceId === active ? '  ✓ in use' : '');
    b.classList.toggle('on', lens.deviceId === active);
    b.addEventListener('click', () => {
      settings.lensId = lens.deviceId;
      settings.lensLabel = lens.label;
      save();
      if (source === 'camera') {
        watchdog.arm(performance.now());
        void restartCamera('lens change', true).then(renderLensList);
      }
    });
    list.appendChild(b);
  }
}

function renderCameraControls(): void {
  const c = camera.controls();
  const torch = $('ctl-torch');
  const hz = $('ctl-hwzoom');
  const focus = $('ctl-focus');
  const exp = $('ctl-exposure');
  show(torch, c.torch);
  show(hz, !!c.zoom);
  show(focus, c.focusFar);
  show(exp, !!c.exposure);
  show($('ctl-none'), !c.torch && !c.zoom && !c.focusFar && !c.exposure);
  const cur = (camera.track?.getSettings() || {}) as Record<string, unknown>;
  if (c.zoom) {
    const r = $<HTMLInputElement>('hwzoom');
    r.min = String(c.zoom.min);
    r.max = String(c.zoom.max);
    r.step = String(c.zoom.step);
    r.value = String(typeof cur.zoom === 'number' ? cur.zoom : c.zoom.min);
  }
  if (c.exposure) {
    const r = $<HTMLInputElement>('exposure');
    r.min = String(c.exposure.min);
    r.max = String(c.exposure.max);
    r.step = String(c.exposure.step);
    r.value = String(typeof cur.exposureCompensation === 'number' ? cur.exposureCompensation : 0);
  }
  torch.querySelectorAll<HTMLButtonElement>('button').forEach((b) => b.classList.toggle('on', b.dataset.v === (cur.torch ? 'on' : 'off')));
  focus.querySelectorAll<HTMLButtonElement>('button').forEach((b) => b.classList.toggle('on', b.dataset.v === (cur.focusMode === 'manual' ? 'far' : 'auto')));
}

$('ctl-torch').addEventListener('click', async (e) => {
  const b = (e.target as HTMLElement).closest('button');
  if (b) await camera.setTorch(b.dataset.v === 'on');
  renderCameraControls();
});
$('ctl-focus').addEventListener('click', async (e) => {
  const b = (e.target as HTMLElement).closest('button');
  if (b) await camera.setFocusFar(b.dataset.v === 'far');
  renderCameraControls();
});
$<HTMLInputElement>('hwzoom').addEventListener('change', (e) => void camera.setHardwareZoom(Number((e.target as HTMLInputElement).value)));
$<HTMLInputElement>('exposure').addEventListener('change', (e) => void camera.setExposureCompensation(Number((e.target as HTMLInputElement).value)));

// ---------------------------------------------------------------- install guide
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  deferredInstall = e as unknown as { prompt(): Promise<void> };
  show($('btn-install-native'), true);
});
$('btn-install-native').addEventListener('click', async () => {
  if (!deferredInstall) return;
  await deferredInstall.prompt().catch(() => undefined);
  deferredInstall = null;
  show($('btn-install-native'), false);
});
function openInstallGuide(): void {
  show($('install'), true);
}

// ---------------------------------------------------------------- periodic UI refresh
const fogBadge = $('fog-badge');
const novis = $('novis');
const sightWarn = $('sight-warning');
const debugEl = $<HTMLPreElement>('debug');

setInterval(() => {
  const now = performance.now();
  const st = motionState();
  const moving = st === 'moving';
  document.body.classList.toggle('moving', moving);
  if (moving && !wasMoving) {
    onStartedMoving();
    renderMain();
  }
  wasMoving = moving;

  // Orientation.
  show($('rotate'), window.matchMedia('(orientation: portrait)').matches);

  // Fog level.
  const level = est ? est.fogLevel : null;
  const badgeText = level ? `FOG: ${level.toUpperCase()}` : 'FOG: —';
  if (fogBadge.textContent !== badgeText) fogBadge.textContent = badgeText;
  fogBadge.className = 'badge' + (level && level !== 'Clear' ? ' fog-' + level.toLowerCase() : '');

  // No usable visibility: replaces the enhanced image; over ORIGINAL it is a translucent banner.
  const active = source !== 'none' && !!est;
  const noVis = active && !!est?.noVisibility;
  show(novis, noVis);
  novis.classList.toggle('over-original', currentView() === 'original');
  if (noVis && !wasNoVis && settings.sound) sound.beep(now);
  wasNoVis = noVis;

  // Stopping distance vs. the sight distance the driver chose while parked.
  const speed = settings.gpsEnabled ? motion.currentSpeed(now) : null;
  const warn = source === 'camera' && exceedsSight(speed, settings.sightDistance);
  if (warn) {
    const sd = Math.round(stoppingDistance(speed!));
    sightWarn.innerHTML = `SLOW DOWN<small>Estimated stopping distance ${sd} m is longer than the ${settings.sightDistance} m you can see. Guidance only.</small>`;
    if (settings.sound) sound.beep(now);
  }
  show(sightWarn, warn);

  // Test-mode banner and exit button.
  const testing = source === 'test-image' || source === 'test-video';
  show($('test-banner'), testing);
  show($('btn-exit-test'), testing);

  // Split labels over the two halves of the picture.
  const splitOn = currentView() === 'split';
  const labels = $('split-labels');
  show(labels, splitOn);
  if (splitOn && sourceEl) {
    const { css } = layout();
    labels.style.left = css.x + 'px';
    labels.style.width = css.w + 'px';
  }

  // Banners (parked-only by CSS).
  show($('update-banner'), !!applyUpdate && !moving);
  if (wakeFailed && !wakeDismissed && source === 'camera') {
    $('wake-text').textContent = isIOS()
      ? 'The screen may lock. Set Settings › Display & Brightness › Auto-Lock › Never.'
      : 'The screen may turn off. Set Settings › Display › Screen timeout to the longest value.';
    show($('wake-banner'), true);
  } else show($('wake-banner'), false);

  // FPS and debug panel.
  if (now - dbg.windowStart >= 1000) {
    const secs = (now - dbg.windowStart) / 1000;
    dbg.fps = dbg.windowStart ? dbg.rendered / secs : 0;
    dbg.skipRate = dbg.arrived ? dbg.skipped / dbg.arrived : 0;
    dbg.rendered = dbg.arrived = dbg.skipped = 0;
    dbg.windowStart = now;
  }
  show(debugEl, settings.debug);
  if (settings.debug) debugEl.textContent = debugText();
  if (!$('settings').hidden) $('gps-status').textContent = gpsMessage;
}, 100);

function debugText(): string {
  const p = pipeline;
  const size = p ? p.size : { width: 0, height: 0 };
  const { w: sw, h: sh } = sourceSize();
  const e = est;
  const f = (x: number, d = 2) => x.toFixed(d);
  const lines = [
    `fps ${f(dbg.fps, 1)}  frame ${f(dbg.frameMs, 1)} ms cpu  skipped ${f(dbg.skipRate * 100, 0)}%`,
    `cpu: upload ${f(p?.timing.uploadMs ?? 0, 1)}  passes ${f(p?.timing.passesMs ?? 0, 1)}  stats ${f(dbg.statsMs, 1)} ms`,
    `source ${source} ${sw}x${sh}  ${hasRVFC() ? 'rVFC' : 'rAF poll'}`,
    `proc ${size.width}x${size.height}  scale ${f(perf.scale)}  ${p?.canEnhance ? 'float RT' : '8-bit (original only)'}`,
    `lens ${camera.activeLabel || settings.lensLabel || '—'}`,
    e ? `airlight ${f(e.airlight[0])} ${f(e.airlight[1])} ${f(e.airlight[2])}  t0 ${f(e.t0)}` : 'airlight —',
    e ? `t ${f(e.tMedian)}  structure ${f(e.structure, 3)}/${f(e.structureMin, 3)}  contrast ${f(e.contrast)}` : '',
    e ? `fog ${e.fogLevel} (${f(e.fogIndex)})  auto ${f(e.autoFactor)}  amount ${f(processingAmount(settings, e))}  night ${e.isNight ? 'yes' : 'no'}` : '',
    `motion ${motionState()}  speed ${(() => {
      const s = motion.currentSpeed(performance.now());
      return s === null ? '—' : f(s * 3.6, 0) + ' km/h';
    })()}`,
    dbg.latency !== null ? `capture→render ${f(dbg.latency, 0)} ms` : 'capture→render n/a',
    `wake lock ${wake.active ? 'on' : 'off'}  last restart: ${lastRestartReason || '—'}`,
    `gpu ${p?.renderer ?? '—'}`,
  ];
  return lines.filter(Boolean).join('\n');
}

window.addEventListener('resize', () => {
  if (pipeline && sourceEl) layout();
});

// ---------------------------------------------------------------- startup
function boot(): void {
  attachCanvasHandlers(canvas);
  renderMain();
  renderSettings();
  show($('btn-install-start'), !isStandalone());
  if (settings.acceptedNoticeVersion < NOTICE_VERSION) show($('notice'), true);
  else show($('start'), true);
  updateGpsStartButton();
  registerServiceWorker((apply) => {
    applyUpdate = apply;
  });
}

function updateGpsStartButton(): void {
  $('btn-gps-start').textContent = settings.gpsEnabled ? 'Speed warnings (GPS): on' : 'Turn on speed warnings (GPS)';
}

$('btn-accept').addEventListener('click', () => {
  settings.acceptedNoticeVersion = NOTICE_VERSION;
  save();
  show($('notice'), false);
  if (source === 'none') show($('start'), true);
});

$('btn-start').addEventListener('click', () => {
  sound.unlock();
  cameraWanted = true;
  // Request the wake lock inside the tap, before any await, for Safari.
  void wake.request().then((ok) => (wakeFailed = !ok));
  if (settings.gpsEnabled) startGps();
  void startCamera();
});
$('btn-gps-start').addEventListener('click', () => {
  setGps(!settings.gpsEnabled);
  updateGpsStartButton();
});

boot();
