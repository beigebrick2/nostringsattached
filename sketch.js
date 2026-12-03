// Defaults — overridable from the number inputs in the debug panel.
const DEFAULT_GYRO_MIN_DPS = 0;
const DEFAULT_GYRO_RANGE_DPS = 360;
const DEFAULT_CPM_MIN = 0;
const DEFAULT_CPM_SCALE = 40;
const DEFAULT_DIST_MIN = 0;
const DEFAULT_DIST_MAX = 0.5;
const DEFAULT_LPF_MIN = 400;
const DEFAULT_LPF_MAX = 1600;
const DEFAULT_LPQ_MIN = 8;
const DEFAULT_LPQ_MAX = 30;
const DEFAULT_GAIN_MIN = 0;
const DEFAULT_GAIN_MAX = 1;
const DEFAULT_TRANSPOSE_MIN = 0;
const DEFAULT_TRANSPOSE_MAX = 12;

const LERP_AMOUNT = 0.08;
const CPM_SEND_INTERVAL = 100; // ms between scheduler updates
const READOUT_INTERVAL = 100; // ms between DOM readout updates
const GYRO_STALE_MS = 1000; // treat sensor as missing after this long

const WAKE_STORAGE_KEY = 'wake-lock-enabled'; // localStorage key for the toggle

const CANVAS_WIDTH = 800;
const CANVAS_HEIGHT = 600;

const CIRCLE_LIFETIME = 1500; // ms each trigger circle stays visible
const MAX_CIRCLES = 200;

// Circles spawned by Strudel sound triggers.
const circles = [];

// Profile key -> debug panel input id.
const PROFILE_FIELDS = [
  ['gyroMin', 'gyro-min'],
  ['gyroMax', 'gyro-range'],
  ['cpmMin', 'cpm-min'],
  ['cpmMax', 'cpm-scale'],
  ['distMin', 'dist-min'],
  ['distMax', 'dist-max'],
  ['lpfMin', 'lpf-min'],
  ['lpfMax', 'lpf-max'],
  ['lpqMin', 'lpq-min'],
  ['lpqMax', 'lpq-max'],
  ['gainMin', 'gain-min'],
  ['gainMax', 'gain-max'],
  ['transposeMin', 'transpose-min'],
  ['transposeMax', 'transpose-max'],
];

let p5Canvas;
let debugSlider;
let spoofToggle;
let spoofSlider;
let spoofSliderMax = DEFAULT_GYRO_RANGE_DPS;

let smoothedInput = 0;
let lastSentCpm = -1;
let lastCpmTime = 0;
let lastReadoutTime = 0;
let lastReadout = '';

let gyroMagnitude = 0;
let gyroLastSeen = 0;
let gyroHasRotationRate = false;

let wakeToggle;
let wakeStatusEl;
let wakeLock = null;
let wakeLockPending = false;
let wakeEnabled = true;

function setup() {
  p5Canvas = createCanvas(CANVAS_WIDTH, CANVAS_HEIGHT).parent('canvas-container');
  p5Canvas.mousePressed(toggleFullscreen);

  // Fill the screen while the canvas is fullscreen, and restore on exit.
  document.addEventListener('fullscreenchange', handleFullscreenChange);
  document.addEventListener('webkitfullscreenchange', handleFullscreenChange);
  window.addEventListener('resize', syncCanvasSize);

  // Strudel calls this once per scheduled sound.
  globalThis.__onStrudelTrigger = spawnCircle;

  debugSlider = createSlider(0, 1, 0, 0.01);
  debugSlider.parent('debug-controls');
  debugSlider.elt.id = 'debug-slider';
  debugSlider.elt.setAttribute('aria-label', 'Fallback input magnitude');

  spoofToggle = createCheckbox('Spoof gyro (°/s)', false);
  spoofToggle.parent('spoof-controls');
  spoofToggle.elt.id = 'spoof-enabled';

  spoofSlider = createSlider(0, DEFAULT_GYRO_RANGE_DPS, 0, 1);
  spoofSlider.parent('spoof-controls');
  spoofSlider.elt.id = 'spoof-slider';
  spoofSlider.elt.setAttribute('aria-label', 'Spoofed gyro magnitude in degrees per second');
  spoofSlider.elt.disabled = true;

  spoofToggle.changed(() => {
    spoofSlider.elt.disabled = !spoofToggle.checked();
  });

  setupGyroscope();
  setupWakeLock();

  // Used by the profile UI in index.html.
  globalThis.__collectProfileSettings = collectProfileSettings;
  globalThis.__applyProfileSettings = applyProfileSettings;
  globalThis.__p5Ready = true;
  window.dispatchEvent(new Event('p5-ready'));
}

function draw() {
  background(220);
  drawCircles();

  const now = performance.now();
  const settings = readSettings();
  const gyroLive = gyroIsLive();
  const sliderValue = Number(debugSlider.value());

  syncSpoofRange(settings.gyroRange);

  let source;
  let magnitude;
  let normalized;

  if (spoofToggle.checked()) {
    source = 'spoof';
    magnitude = Number(spoofSlider.value());
    normalized = normalizeMagnitude(magnitude, settings);
  } else if (gyroLive) {
    source = 'gyro';
    magnitude = gyroMagnitude;
    normalized = normalizeMagnitude(magnitude, settings);
  } else {
    source = 'fallback slider';
    magnitude = 0;
    normalized = sliderValue;
  }

  // One smoothed input drives tempo, effects, and gain.
  smoothedInput = lerp(smoothedInput, normalized, LERP_AMOUNT);

  const cpm = lerp(settings.cpmMin, settings.cpmScale, smoothedInput);
  const dist = lerp(settings.distMin, settings.distMax, smoothedInput);
  const lpf = lerp(settings.lpfMin, settings.lpfMax, smoothedInput);
  const lpq = lerp(settings.lpqMin, settings.lpqMax, smoothedInput);
  const gain = lerp(settings.gainMin, settings.gainMax, smoothedInput);
  // Transpose moves in whole semitones.
  const transpose = Math.round(lerp(settings.transposeMin, settings.transposeMax, smoothedInput));

  // Consumed by the transform appended in index.html on each evaluation.
  globalThis.__gyroDist = dist;
  globalThis.__gyroLpf = lpf;
  globalThis.__gyroLpq = lpq;
  globalThis.__gyroGain = gain;
  globalThis.__gyroTranspose = transpose;

  if (now - lastCpmTime >= CPM_SEND_INTERVAL && Math.abs(cpm - lastSentCpm) > 0.001) {
    applyCpm(cpm, settings.cpmMin, settings.cpmScale);
    lastSentCpm = cpm;
    lastCpmTime = now;
  }

  if (now - lastReadoutTime >= READOUT_INTERVAL) {
    updateReadout(source, magnitude, normalized, cpm, dist, lpf, lpq, gain, transpose);
    lastReadoutTime = now;
  }
}

// Called by Strudel's onTrigger hook once for every scheduled sound.
function spawnCircle() {
  circles.push({
    x: random(width),
    y: random(height),
    radius: random(10, Math.min(width, height) * 0.15),
    born: millis(),
  });

  if (circles.length > MAX_CIRCLES) {
    circles.shift();
  }
}

function drawCircles() {
  const now = millis();
  noStroke();

  for (let i = circles.length - 1; i >= 0; i--) {
    const circleData = circles[i];
    const age = (now - circleData.born) / CIRCLE_LIFETIME;

    if (age >= 1) {
      circles.splice(i, 1);
      continue;
    }

    fill(40, 110, 200, 200 * (1 - age));
    circle(circleData.x, circleData.y, circleData.radius * 2);
  }
}

// Reads the editable values from the debug panel, falling back to defaults
// when an input is empty or invalid.
function readSettings() {
  const gyroMin = readNumber('gyro-min', DEFAULT_GYRO_MIN_DPS, 0, 10000);
  const gyroRange = readNumber('gyro-range', DEFAULT_GYRO_RANGE_DPS, 1, 10000);
  const cpmMin = readNumber('cpm-min', DEFAULT_CPM_MIN, 0, 1000);
  const cpmScale = readNumber('cpm-scale', DEFAULT_CPM_SCALE, 0, 1000);
  const distMin = readNumber('dist-min', DEFAULT_DIST_MIN, 0, 1);
  const distMax = readNumber('dist-max', DEFAULT_DIST_MAX, 0, 1);
  const lpfMin = readNumber('lpf-min', DEFAULT_LPF_MIN, 0, 20000);
  const lpfMax = readNumber('lpf-max', DEFAULT_LPF_MAX, 0, 20000);
  const lpqMin = readNumber('lpq-min', DEFAULT_LPQ_MIN, 0, 100);
  const lpqMax = readNumber('lpq-max', DEFAULT_LPQ_MAX, 0, 100);
  const gainMin = readNumber('gain-min', DEFAULT_GAIN_MIN, 0, 2);
  const gainMax = readNumber('gain-max', DEFAULT_GAIN_MAX, 0, 2);
  const transposeMin = readNumber('transpose-min', DEFAULT_TRANSPOSE_MIN, -48, 48);
  const transposeMax = readNumber('transpose-max', DEFAULT_TRANSPOSE_MAX, -48, 48);

  return {
    gyroMin,
    gyroRange,
    cpmMin,
    cpmScale,
    distMin,
    distMax,
    lpfMin,
    lpfMax,
    lpqMin,
    lpqMax,
    gainMin,
    gainMax,
    transposeMin,
    transposeMax,
  };
}

// Maps a gyro magnitude from the editable [gyroMin, gyroMax] window to 0–1.
function normalizeMagnitude(magnitude, settings) {
  const span = settings.gyroRange - settings.gyroMin;
  if (span <= 0) {
    return 0;
  }
  return constrain((magnitude - settings.gyroMin) / span, 0, 1);
}

// Snapshot of everything a profile should remember.
function collectProfileSettings() {
  const settings = readSettings();
  return {
    gyroMin: settings.gyroMin,
    gyroMax: settings.gyroRange,
    cpmMin: settings.cpmMin,
    cpmMax: settings.cpmScale,
    distMin: settings.distMin,
    distMax: settings.distMax,
    lpfMin: settings.lpfMin,
    lpfMax: settings.lpfMax,
    lpqMin: settings.lpqMin,
    lpqMax: settings.lpqMax,
    gainMin: settings.gainMin,
    gainMax: settings.gainMax,
    transposeMin: settings.transposeMin,
    transposeMax: settings.transposeMax,
    fallbackInput: Number(debugSlider.value()),
    spoofEnabled: spoofToggle.checked(),
    spoofValue: Number(spoofSlider.value()),
  };
}

// Applies a saved profile's settings to the debug controls.
function applyProfileSettings(settings) {
  if (!settings || typeof settings !== 'object') {
    return;
  }

  for (const [key, id] of PROFILE_FIELDS) {
    const value = settings[key];
    const el = document.getElementById(id);
    if (!el || value == null || !Number.isFinite(Number(value))) {
      continue;
    }
    el.value = String(value);
  }

  if (Number.isFinite(Number(settings.fallbackInput))) {
    debugSlider.value(settings.fallbackInput);
  }

  if (settings.spoofEnabled != null) {
    spoofToggle.checked(Boolean(settings.spoofEnabled));
    spoofSlider.elt.disabled = !spoofToggle.checked();
  }

  // Apply the gyro window before restoring the spoof value.
  syncSpoofRange(readSettings().gyroRange);

  if (Number.isFinite(Number(settings.spoofValue))) {
    spoofSlider.value(settings.spoofValue);
  }
}

function readNumber(id, fallback, min, max) {
  const el = document.getElementById(id);
  if (!el) {
    return fallback;
  }
  const value = parseFloat(el.value);
  if (!Number.isFinite(value)) {
    return fallback;
  }
  return constrain(value, min, max);
}

// Keep the spoof slider's range in sync with the editable gyro max.
function syncSpoofRange(gyroRange) {
  if (gyroRange === spoofSliderMax) {
    return;
  }
  spoofSliderMax = gyroRange;
  spoofSlider.elt.max = String(gyroRange);
  if (Number(spoofSlider.value()) > gyroRange) {
    spoofSlider.value(gyroRange);
  }
}

function setupGyroscope() {
  if (typeof DeviceMotionEvent === 'undefined') {
    return;
  }

  const listen = () => window.addEventListener('devicemotion', onDeviceMotion, true);

  // iOS 13+ requires explicit permission from a user gesture.
  if (typeof DeviceMotionEvent.requestPermission === 'function') {
    const ask = async () => {
      window.removeEventListener('pointerdown', ask);
      window.removeEventListener('keydown', ask);
      try {
        const permission = await DeviceMotionEvent.requestPermission();
        if (permission === 'granted') {
          listen();
        }
      } catch (error) {
        console.warn('Gyroscope permission was not granted:', error);
      }
    };
    window.addEventListener('pointerdown', ask);
    window.addEventListener('keydown', ask);
  } else {
    listen();
  }
}

function onDeviceMotion(event) {
  const rate = event.rotationRate;
  if (!rate) {
    return;
  }

  const alpha = rate.alpha ?? 0;
  const beta = rate.beta ?? 0;
  const gamma = rate.gamma ?? 0;

  if (rate.alpha == null && rate.beta == null && rate.gamma == null) {
    return;
  }

  gyroMagnitude = Math.sqrt(alpha * alpha + beta * beta + gamma * gamma);
  gyroLastSeen = performance.now();
  gyroHasRotationRate = true;
}

function gyroIsLive() {
  return gyroHasRotationRate && performance.now() - gyroLastSeen < GYRO_STALE_MS;
}

// ---- Screen wake lock ------------------------------------------------

// Keep the screen from dimming or locking while the sketch is open. Like the
// gyroscope, this needs a secure context (HTTPS or localhost).
function setupWakeLock() {
  wakeToggle = document.getElementById('wake-toggle');
  wakeStatusEl = document.getElementById('wake-status');

  let stored = null;
  try {
    stored = localStorage.getItem(WAKE_STORAGE_KEY);
  } catch (error) {
    // Storage may be unavailable; keep the default.
  }
  wakeEnabled = stored !== 'off';

  if (wakeToggle) {
    wakeToggle.checked = wakeEnabled;
    wakeToggle.addEventListener('change', () => {
      wakeEnabled = wakeToggle.checked;
      try {
        localStorage.setItem(WAKE_STORAGE_KEY, wakeEnabled ? 'on' : 'off');
      } catch (error) {
        // Ignore storage failures; the toggle still works for this visit.
      }

      if (wakeEnabled) {
        setWakeStatus('Requesting…');
        requestWakeLock();
      } else {
        releaseWakeLock();
      }
    });
  }

  if (!('wakeLock' in navigator)) {
    wakeEnabled = false;
    if (wakeToggle) {
      wakeToggle.checked = false;
      wakeToggle.disabled = true;
    }
    setWakeStatus(
      window.isSecureContext
        ? 'Not supported by this browser'
        : 'Needs HTTPS (or localhost)',
      true,
    );
    return;
  }

  // The browser releases the lock whenever the page is hidden, so ask for it
  // again when the page becomes visible.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      requestWakeLock();
    }
  });

  // A user gesture also retries after a rejected request (for example when the
  // device was in low-power mode while the page loaded).
  window.addEventListener('pointerdown', requestWakeLock);
  window.addEventListener('keydown', requestWakeLock);

  if (wakeEnabled) {
    requestWakeLock();
  } else {
    setWakeStatus('Off');
  }
}

async function requestWakeLock() {
  if (!wakeEnabled || !('wakeLock' in navigator)) {
    return;
  }
  if (wakeLock || wakeLockPending || document.visibilityState !== 'visible') {
    return;
  }

  wakeLockPending = true;
  try {
    const sentinel = await navigator.wakeLock.request('screen');
    wakeLock = sentinel;
    setWakeStatus('On', false, true);

    sentinel.addEventListener('release', () => {
      if (wakeLock === sentinel) {
        wakeLock = null;
      }
      if (!wakeEnabled) {
        setWakeStatus('Off');
      } else if (document.visibilityState !== 'visible') {
        setWakeStatus('Paused while hidden');
      } else {
        setWakeStatus('Released by the system', true);
      }
    });
  } catch (error) {
    console.warn('Could not keep the screen awake:', error);
    setWakeStatus(
      window.isSecureContext
        ? 'Could not acquire (power saving?)'
        : 'Needs HTTPS (or localhost)',
      true,
    );
  } finally {
    wakeLockPending = false;
  }
}

async function releaseWakeLock() {
  const sentinel = wakeLock;
  wakeLock = null;

  if (sentinel) {
    try {
      await sentinel.release();
    } catch (error) {
      // It may already have been released by the browser.
    }
  }

  setWakeStatus('Off');
}

function setWakeStatus(text, isError = false, isActive = false) {
  if (!wakeStatusEl) {
    return;
  }
  wakeStatusEl.textContent = text;
  wakeStatusEl.classList.toggle('error', isError);
  wakeStatusEl.classList.toggle('active', isActive);
}

function applyCpm(value, min, max) {
  const cpm = constrain(value, Math.min(min, max), Math.max(min, max));
  const editor = document.getElementById('repl')?.editor;

  if (typeof setcpm === 'function') {
    setcpm(cpm);
  } else if (editor?.repl?.setCps) {
    editor.repl.setCps(cpm / 60);
  }
}

function updateReadout(source, magnitude, normalized, cpm, dist, lpf, lpq, gain, transpose) {
  const readout = document.getElementById('debug-readout');
  if (!readout) {
    return;
  }

  const text =
    `source: ${source} · gyro: ${magnitude.toFixed(1)}°/s` +
    ` · input: ${normalized.toFixed(2)}` +
    ` · cpm: ${cpm.toFixed(2)}` +
    ` · dist: ${dist.toFixed(2)}` +
    ` · lpf: ${Math.round(lpf)} Hz` +
    ` · lpq: ${lpq.toFixed(1)}` +
    ` · gain: ${gain.toFixed(2)}` +
    ` · transpose: ${transpose} st`;

  if (text !== lastReadout) {
    readout.textContent = text;
    lastReadout = text;
  }
}

// True when the fullscreen element is the p5 canvas.
function isCanvasFullscreen() {
  const active = document.fullscreenElement || document.webkitFullscreenElement;
  return active === p5Canvas?.elt;
}

function handleFullscreenChange() {
  syncCanvasSize();
  // Some browsers only report the new viewport size on the next frame.
  requestAnimationFrame(syncCanvasSize);
}

// Match the drawing buffer to the viewport while fullscreen so the canvas
// fills the screen at native resolution instead of being stretched.
function syncCanvasSize() {
  const fullscreen = isCanvasFullscreen();
  const targetWidth = fullscreen ? window.innerWidth : CANVAS_WIDTH;
  const targetHeight = fullscreen ? window.innerHeight : CANVAS_HEIGHT;

  if (width !== targetWidth || height !== targetHeight) {
    resizeCanvas(targetWidth, targetHeight);
  }
}

// Canvas-only fullscreen, toggled by clicking the canvas.
function toggleFullscreen() {
  const active = document.fullscreenElement || document.webkitFullscreenElement;
  if (active) {
    if (document.exitFullscreen) {
      document.exitFullscreen();
    } else if (document.webkitExitFullscreen) {
      document.webkitExitFullscreen();
    }
    return;
  }

  const el = p5Canvas?.elt;
  if (el?.requestFullscreen) {
    el.requestFullscreen();
  } else if (el?.webkitRequestFullscreen) {
    el.webkitRequestFullscreen();
  } else {
    fullscreen(true);
  }
}
