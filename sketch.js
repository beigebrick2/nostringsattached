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

// ---- Background circle matrix ----
const MATRIX_MIN_SPACING = 26;
const MATRIX_MAX_SPACING = 46;
const MATRIX_TARGET_DIVISOR = 20; // shorter viewport edge / divisor = spacing
const OFF_RADIUS_RATIO = 0.2; // off circle radius relative to spacing
const ON_THRESHOLD = 0.15; // level above which a circle counts as "on"
const LEVEL_HALF_LIFE = 700; // ms for a lit circle to fade halfway
const BURST_SPEED = 340; // px/s the ring expands
const BURST_LIFETIME = 1200; // ms a ring lives
const BURST_BAND = 80; // px thickness of the ring that lights circles
const MAX_BURSTS = 24;
const CONNECT_MAX_RING = 10; // farthest grid ring searched for a neighbour

const WAKE_STORAGE_KEY = 'wake-lock-enabled'; // localStorage key for the toggle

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

const lerp = (from, to, amount) => from + (to - from) * amount;
const constrain = (value, min, max) => Math.min(Math.max(value, min), max);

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

let bgCanvas;
let bgCtx;
let offLayer;
let offCtx;
let onSprite;
let offSprite;
let matrixCols = 0;
let matrixRows = 0;
let matrixSpacing = MATRIX_MIN_SPACING;
let matrixOffsetX = 0;
let matrixOffsetY = 0;
let matrixLevels = new Float32Array(0);
let bursts = [];
let lastVisualTime = 0;

function init() {
  debugSlider = document.getElementById('debug-slider');
  spoofToggle = document.getElementById('spoof-enabled');
  spoofSlider = document.getElementById('spoof-slider');

  spoofToggle?.addEventListener('change', () => {
    if (spoofSlider) spoofSlider.disabled = !spoofToggle.checked;
  });

  setupGyroscope();
  setupWakeLock();
  setupBackground();

  // Strudel calls this once per scheduled sound (see FX_CODE in index.html).
  globalThis.__onStrudelTrigger = spawnBurst;

  // Used by the profile UI in index.html.
  globalThis.__collectProfileSettings = collectProfileSettings;
  globalThis.__applyProfileSettings = applyProfileSettings;

  requestAnimationFrame(tick);
}

function tick(now) {
  updateVisuals(now);

  const settings = readSettings();
  const gyroLive = gyroIsLive();
  const sliderValue = Number(debugSlider?.value ?? 0);

  syncSpoofRange(settings.gyroRange);

  let source;
  let magnitude;
  let normalized;

  if (spoofToggle?.checked) {
    source = 'spoof';
    magnitude = Number(spoofSlider?.value ?? 0);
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

  requestAnimationFrame(tick);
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
    fallbackInput: Number(debugSlider?.value ?? 0),
    spoofEnabled: Boolean(spoofToggle?.checked),
    spoofValue: Number(spoofSlider?.value ?? 0),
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

  if (debugSlider && Number.isFinite(Number(settings.fallbackInput))) {
    debugSlider.value = String(settings.fallbackInput);
  }

  if (spoofToggle && settings.spoofEnabled != null) {
    spoofToggle.checked = Boolean(settings.spoofEnabled);
    if (spoofSlider) spoofSlider.disabled = !spoofToggle.checked;
  }

  // Apply the gyro window before restoring the spoof value.
  syncSpoofRange(readSettings().gyroRange);

  if (spoofSlider && Number.isFinite(Number(settings.spoofValue))) {
    spoofSlider.value = String(settings.spoofValue);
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
  if (!spoofSlider || gyroRange === spoofSliderMax) {
    return;
  }
  spoofSliderMax = gyroRange;
  spoofSlider.max = String(gyroRange);
  if (Number(spoofSlider.value) > gyroRange) {
    spoofSlider.value = String(gyroRange);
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

// ---- Background circle matrix ---------------------------------------

function setupBackground() {
  bgCanvas = document.getElementById('background');
  if (!bgCanvas) {
    return;
  }
  bgCtx = bgCanvas.getContext('2d');
  onSprite = createMatrixSprite(true);
  offSprite = createMatrixSprite(false);
  resizeBackground();
  window.addEventListener('resize', resizeBackground);
}

function resizeBackground() {
  if (!bgCtx) {
    return;
  }

  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const viewWidth = window.innerWidth;
  const viewHeight = window.innerHeight;

  bgCanvas.width = Math.max(1, Math.round(viewWidth * dpr));
  bgCanvas.height = Math.max(1, Math.round(viewHeight * dpr));
  bgCtx.setTransform(dpr, 0, 0, dpr, 0, 0);

  matrixSpacing = constrain(
    Math.min(viewWidth, viewHeight) / MATRIX_TARGET_DIVISOR,
    MATRIX_MIN_SPACING,
    MATRIX_MAX_SPACING,
  );
  matrixCols = Math.ceil(viewWidth / matrixSpacing) + 1;
  matrixRows = Math.ceil(viewHeight / matrixSpacing) + 1;
  matrixOffsetX = (viewWidth - (matrixCols - 1) * matrixSpacing) / 2;
  matrixOffsetY = (viewHeight - (matrixRows - 1) * matrixSpacing) / 2;
  matrixLevels = new Float32Array(matrixCols * matrixRows);
  bursts = [];

  // The off state never changes, so render it once into its own layer.
  offLayer = document.createElement('canvas');
  offLayer.width = bgCanvas.width;
  offLayer.height = bgCanvas.height;
  offCtx = offLayer.getContext('2d');
  offCtx.setTransform(dpr, 0, 0, dpr, 0, 0);

  const size = matrixSpacing * OFF_RADIUS_RATIO * 2;
  for (let row = 0; row < matrixRows; row++) {
    for (let col = 0; col < matrixCols; col++) {
      const x = matrixOffsetX + col * matrixSpacing;
      const y = matrixOffsetY + row * matrixSpacing;
      offCtx.drawImage(offSprite, x - size / 2, y - size / 2, size, size);
    }
  }
}

// Pre-renders one circle: white with a light blue glow when on, dark blue
// with a black glow when off.
function createMatrixSprite(isOn) {
  const size = 128;
  const sprite = document.createElement('canvas');
  sprite.width = size;
  sprite.height = size;
  const ctx = sprite.getContext('2d');
  const center = size / 2;
  const gradient = ctx.createRadialGradient(center, center, 0, center, center, center);

  if (isOn) {
    gradient.addColorStop(0, 'rgba(255, 255, 255, 1)');
    gradient.addColorStop(0.28, 'rgba(235, 250, 255, 0.95)');
    gradient.addColorStop(0.5, 'rgba(125, 211, 252, 0.6)');
    gradient.addColorStop(0.75, 'rgba(56, 189, 248, 0.22)');
    gradient.addColorStop(1, 'rgba(56, 189, 248, 0)');
  } else {
    gradient.addColorStop(0, 'rgba(26, 55, 120, 1)');
    gradient.addColorStop(0.4, 'rgba(13, 32, 74, 0.9)');
    gradient.addColorStop(0.7, 'rgba(0, 0, 0, 0.65)');
    gradient.addColorStop(1, 'rgba(0, 0, 0, 0)');
  }

  ctx.fillStyle = gradient;
  ctx.beginPath();
  ctx.arc(center, center, center, 0, Math.PI * 2);
  ctx.fill();
  return sprite;
}

// Called by Strudel for every scheduled sound: a ring bursts outward from a
// random point and lights the matrix circles it passes over.
function spawnBurst() {
  if (!bgCtx) {
    return;
  }
  bursts.push({
    x: Math.random() * window.innerWidth,
    y: Math.random() * window.innerHeight,
    born: performance.now(),
  });
  if (bursts.length > MAX_BURSTS) {
    bursts.shift();
  }
}

function updateVisuals(now) {
  if (!bgCtx) {
    return;
  }

  const dt = lastVisualTime ? Math.min(0.1, (now - lastVisualTime) / 1000) : 0;
  lastVisualTime = now;

  // Fade every lit circle back towards off.
  const decay = Math.pow(0.5, (dt * 1000) / LEVEL_HALF_LIFE);
  if (decay < 1) {
    for (let i = 0; i < matrixLevels.length; i++) {
      const level = matrixLevels[i];
      if (level === 0) {
        continue;
      }
      const next = level * decay;
      matrixLevels[i] = next < 0.01 ? 0 : next;
    }
  }

  for (let i = bursts.length - 1; i >= 0; i--) {
    const burst = bursts[i];
    const age = now - burst.born;
    if (age > BURST_LIFETIME) {
      bursts.splice(i, 1);
      continue;
    }
    exciteBurst(burst, age);
  }

  drawMatrix();
}

function exciteBurst(burst, age) {
  const radius = (age / 1000) * BURST_SPEED;
  const fade = 1 - age / BURST_LIFETIME;
  const inner = radius - BURST_BAND;
  const outer = radius + BURST_BAND;

  const minCol = Math.max(
    0,
    Math.floor((burst.x - outer - matrixOffsetX) / matrixSpacing),
  );
  const maxCol = Math.min(
    matrixCols - 1,
    Math.ceil((burst.x + outer - matrixOffsetX) / matrixSpacing),
  );
  const minRow = Math.max(
    0,
    Math.floor((burst.y - outer - matrixOffsetY) / matrixSpacing),
  );
  const maxRow = Math.min(
    matrixRows - 1,
    Math.ceil((burst.y + outer - matrixOffsetY) / matrixSpacing),
  );

  for (let row = minRow; row <= maxRow; row++) {
    const dy = matrixOffsetY + row * matrixSpacing - burst.y;
    for (let col = minCol; col <= maxCol; col++) {
      const dx = matrixOffsetX + col * matrixSpacing - burst.x;
      const distance = Math.hypot(dx, dy);
      if (distance < inner || distance > outer) {
        continue;
      }
      const strength = fade * (1 - Math.abs(distance - radius) / BURST_BAND);
      if (strength <= 0) {
        continue;
      }
      const index = row * matrixCols + col;
      if (matrixLevels[index] < strength) {
        matrixLevels[index] = strength;
      }
    }
  }
}

function drawMatrix() {
  const viewWidth = window.innerWidth;
  const viewHeight = window.innerHeight;

  bgCtx.clearRect(0, 0, viewWidth, viewHeight);
  bgCtx.drawImage(offLayer, 0, 0, viewWidth, viewHeight);

  // Collect the lit circles once.
  const lit = [];
  for (let row = 0; row < matrixRows; row++) {
    for (let col = 0; col < matrixCols; col++) {
      const level = matrixLevels[row * matrixCols + col];
      if (level > ON_THRESHOLD) {
        lit.push({ col, row, level });
      }
    }
  }

  drawConnections(lit);

  for (const cell of lit) {
    const x = matrixOffsetX + cell.col * matrixSpacing;
    const y = matrixOffsetY + cell.row * matrixSpacing;
    const size = matrixSpacing * (0.6 + 0.45 * cell.level);

    bgCtx.globalAlpha = Math.min(1, 0.35 + 0.65 * cell.level);
    bgCtx.drawImage(onSprite, x - size / 2, y - size / 2, size, size);
  }
  bgCtx.globalAlpha = 1;
}

// Each on circle draws a line to its closest on circle, so bursts leave a
// glowing web behind them.
function drawConnections(lit) {
  if (lit.length < 2) {
    return;
  }

  bgCtx.lineCap = 'round';

  for (const cell of lit) {
    const nearest = findNearestLit(cell.col, cell.row);
    if (!nearest) {
      continue;
    }

    const x1 = matrixOffsetX + cell.col * matrixSpacing;
    const y1 = matrixOffsetY + cell.row * matrixSpacing;
    const x2 = matrixOffsetX + nearest.col * matrixSpacing;
    const y2 = matrixOffsetY + nearest.row * matrixSpacing;
    const alpha = Math.min(1, (cell.level + nearest.level) / 2);

    bgCtx.beginPath();
    bgCtx.moveTo(x1, y1);
    bgCtx.lineTo(x2, y2);

    // Wide, faint stroke for the glow, thin bright stroke for the core.
    bgCtx.strokeStyle = `rgba(56, 189, 248, ${0.22 * alpha})`;
    bgCtx.lineWidth = matrixSpacing * 0.22;
    bgCtx.stroke();

    bgCtx.strokeStyle = `rgba(214, 244, 255, ${0.8 * alpha})`;
    bgCtx.lineWidth = Math.max(1, matrixSpacing * 0.045);
    bgCtx.stroke();
  }
}

// Finds the closest lit cell by searching grid rings outward from (col, row).
function findNearestLit(col, row) {
  for (let ring = 1; ring <= CONNECT_MAX_RING; ring++) {
    let best = null;
    let bestDistance = Infinity;

    for (let dr = -ring; dr <= ring; dr++) {
      for (let dc = -ring; dc <= ring; dc++) {
        if (Math.max(Math.abs(dr), Math.abs(dc)) !== ring) {
          continue;
        }
        const r = row + dr;
        const c = col + dc;
        if (r < 0 || r >= matrixRows || c < 0 || c >= matrixCols) {
          continue;
        }
        const level = matrixLevels[r * matrixCols + c];
        if (level <= ON_THRESHOLD) {
          continue;
        }
        const distance = dr * dr + dc * dc;
        if (distance < bestDistance) {
          bestDistance = distance;
          best = { col: c, row: r, level };
        }
      }
    }

    if (best) {
      return best;
    }
  }
  return null;
}

init();
