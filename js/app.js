/* ============================================================
   Kiwrious Measure (HTML5) — main app
   ============================================================ */

import serialService from './kiwrious-webserial.esm.js';
import {
  SENSOR_TYPE,
  SAMPLE_RATE_BY_SENSOR,
  DEFAULT_SAMPLE_RATE,
  APP_VERSION,
  SERIES_ORDER,
  AXIS_CONFIG,
  INSIGHT_BANDS,
} from './constants.js';
import { renderSensor } from './sensor-views.js';
import { initTeaser, initAbout } from './teaser.js';
import {
  initChart,
  pushValues,
  resetBuffer,
  setSampleRate,
  snapshotSeries,
  isInitialized,
  setChartType,
  loadFile,
  setFileCursor,
} from './chart.js';
import { modesFor, findMode } from './chart-modes/registry.js';
import {
  saveRecording,
  listRecordings,
  renameRecording as renameRec,
  deleteRecording,
  exportRecording,
  exportBackup,
  importBackup,
  initRecordings,
  importDemoRecordings,
  cardElement,
} from './recordings.js';

/* ----- State ------------------------------------------------ */
const state = {
  isConnected: false,
  isRecording: false,
  sensorType: SENSOR_TYPE.UNKNOWN,
  latestValues: [],
  sampleRate: 1,
  isReady: false,
  isFirmwareOutdated: false,
  recordingStartedAt: null,
  chartIntervalId: null,
  chartType: 'line',
  firmwareCollapseTimer: null,
  // Graph source: 'live' (sensor) or 'file' (an opened recording).
  graphMode: 'live',
  // Opened recording + playback: { rec, cursor, playing, speed, timer, values }
  file: null,
};

const PLAY_SPEEDS = [1, 4, 10, 60, 600];

/* What the left pane is showing — the opened file in File mode,
   otherwise the connected sensor. */
function inFileView() { return state.graphMode === 'file' && !!state.file; }
function hasView() { return inFileView() || state.isConnected; }
function viewSensorType() {
  if (inFileView()) return state.file.rec.sensorType;
  return state.isConnected ? state.sensorType : SENSOR_TYPE.UNKNOWN;
}
function viewValues() { return inFileView() ? state.file.values : state.latestValues; }

const FIRMWARE_AUTO_COLLAPSE_MS = 10_000;

/* ----- DOM lookups ----------------------------------------- */
const $ = (sel) => document.querySelector(sel);

const els = {
  welcome: $('#welcome'),
  connected: $('#connected'),
  firmwareBanner: $('#firmware-banner'),
  sensorValueArea: $('#sensor-value-area'),
  chartContainer: $('#chart-container'),
  // Combined status + connect/disconnect
  statusBtn: $('#status-btn'),
  statusBtnLabel: $('#status-btn-label'),
  statusMenu: $('#status-menu'),
  // Combined record + sample-rate
  recordGroup: $('#record-group'),
  recordBtn: $('#record-btn'),
  recordRateLabel: $('#record-rate-label'),
  rateMenuBtn: $('#rate-menu-btn'),
  rateMenu: $('#rate-menu'),
  chartHost: $('#chart'),
  chartToolbar: $('#chart-toolbar'),
  chartToolbarOptions: $('#chart-toolbar-options'),
  chartToolbarToggle: $('#chart-toolbar-toggle'),
  chartToolbarActiveIcon: $('#chart-toolbar-active-icon'),
  recordingsList: $('#recordings-list'),
  recordingsEmpty: $('#recordings-empty'),
  recordingsNote: $('#recordings-note'),
  exportBtn: $('#export-btn'),
  importBtn: $('#import-btn'),
  demoBtn: $('#demo-btn'),
  importFile: $('#import-file'),
  sidePanel: $('#side-panel'),
  railTabs: document.querySelectorAll('.rail-tab'),
  sidePanes: document.querySelectorAll('.side-panel__pane'),
  rangesContent: $('#ranges-content'),
  linksContent: $('#links-content'),
  insightsContent: $('#insights-content'),
  firmwareExpandBtn: $('#firmware-expand-btn'),
  firmwareCollapseBtn: $('#firmware-collapse-btn'),
  sensorAnim: $('#sensor-anim'),
  appVersion: $('#app-version'),
  graphMode: $('#graph-mode'),
  graphModeBtns: document.querySelectorAll('#graph-mode .view-toggle__btn'),
  filePlayer: $('#file-player'),
  fpPlay: $('#fp-play'),
  fpName: $('#fp-name'),
  fpMeta: $('#fp-meta'),
  fpScrub: $('#fp-scrub'),
  fpTime: $('#fp-time'),
  fpSpeed: $('#fp-speed'),
};

/* ----- Wire SDK callbacks ---------------------------------- */
function setupSdk() {
  serialService.onSerialData = handleSensorData;
  serialService.onSerialConnection = handleConnectionChange;
  serialService.onFirmwareUpdateAvailable = handleFirmwareUpdate;
}

function handleConnectionChange(connected) {
  state.isConnected = connected;
  if (connected && inFileView()) setGraphMode('live');
  if (!connected) {
    // Auto-save in-progress recording
    if (state.isRecording) {
      stopRecording();
    }
    state.sensorType = SENSOR_TYPE.UNKNOWN;
    state.latestValues = [];
    state.isReady = false;
    state.isFirmwareOutdated = false;
    if (state.chartIntervalId) {
      clearInterval(state.chartIntervalId);
      state.chartIntervalId = null;
    }
    // Drop the firmware notice — it belongs to the disconnecting sensor
    els.firmwareBanner.style.display = 'none';
    if (state.firmwareCollapseTimer) {
      clearTimeout(state.firmwareCollapseTimer);
      state.firmwareCollapseTimer = null;
    }
    // Insights are sensor-specific; revert to empty state.
    renderInsights();
  }
  syncUi();
}

function handleSensorData(reading) {
  const newSensorType = state.sensorType !== reading.sensorType;
  state.sensorType = reading.sensorType;
  state.latestValues = reading.decodedValues;
  state.isReady = computeReady(reading);

  if (newSensorType) {
    onSensorTypeChange();
  }
  if (inFileView()) return;   // the left pane is showing a file
  renderSensorValueArea();
  updateSensorAnim();
  updateInsightsHighlight();
}

function handleFirmwareUpdate(outdated) {
  state.isFirmwareOutdated = !!outdated;
  els.firmwareBanner.style.display = outdated ? '' : 'none';
  if (state.firmwareCollapseTimer) {
    clearTimeout(state.firmwareCollapseTimer);
    state.firmwareCollapseTimer = null;
  }
  if (outdated) {
    setFirmwareCollapsed(false);
    state.firmwareCollapseTimer = setTimeout(() => {
      setFirmwareCollapsed(true);
    }, FIRMWARE_AUTO_COLLAPSE_MS);
  }
}

function setFirmwareCollapsed(collapsed) {
  els.firmwareBanner.classList.toggle('is-collapsed', collapsed);
}

function computeReady(reading) {
  for (const v of reading.decodedValues) {
    if (v.type === 'object' && v.value && v.value.status) {
      const s = v.value.status;
      if (v.label === 'Voc' && s !== 'READY') return false;
      if (v.label === 'HeartRate' && s !== 'READY') return false;
      // Conductivity is ready in any of MIN/READY/MAX
    }
  }
  return true;
}

function onSensorTypeChange() {
  const rates = SAMPLE_RATE_BY_SENSOR[state.sensorType] ?? { '1 sample / second': 1 };
  state.sampleRate = DEFAULT_SAMPLE_RATE[state.sensorType] ?? 1;
  populateRateMenu(rates);
  if (inFileView()) { syncUi(); return; }   // mounted when switching back to Live
  mountLiveChart();
  syncUi();
}

function mountLiveChart() {
  initChart(els.chartHost, state.sensorType, state.sampleRate, state.chartType);
  startChartInterval();
  // Insights bands depend on which sensor is connected — rebuild now.
  renderInsights();
  // Rebuild the chart-mode toolbar — modes available depend on sensor type.
  rebuildChartToolbar();
  syncUi();
}

/* Side panel collapse helpers ------------------------------- */
function setSidePanelCollapsed(collapsed) {
  els.sidePanel.classList.toggle('is-collapsed', collapsed);
  els.connected.classList.toggle('is-side-collapsed', collapsed);
  // Notify chart so it can re-measure to fill the wider/narrower left pane
  window.dispatchEvent(new Event('resize'));
}

function isSidePanelCollapsed() {
  return els.sidePanel.classList.contains('is-collapsed');
}

function getActiveTab() {
  const active = document.querySelector('.rail-tab.is-active');
  return active?.dataset.tab ?? 'recordings';
}

/* Click handler for a rail tab. Combines tab-switch + expand/collapse:
   - collapsed: expand the panel and activate the clicked tab
   - expanded + clicking the active tab: collapse
   - expanded + clicking another tab: switch tabs (stay expanded) */
function onRailTabClick(name) {
  if (isSidePanelCollapsed()) {
    activateTab(name);
    setSidePanelCollapsed(false);
  } else if (getActiveTab() === name) {
    setSidePanelCollapsed(true);
  } else {
    activateTab(name);
  }
}

function startChartInterval() {
  if (state.chartIntervalId) clearInterval(state.chartIntervalId);
  const ms = Math.max(50, 1000 / state.sampleRate);
  state.chartIntervalId = setInterval(() => {
    if (!state.isConnected || !state.isReady || inFileView()) return;
    pushValues(state.latestValues);
  }, ms);
}

/* ----- UI sync --------------------------------------------- */
function syncUi() {
  // Inside the left pane, swap the welcome message and the live sensor view.
  // The main grid (.connected) stays mounted so the side panel — recordings,
  // ranges, links — is always reachable, even before any sensor is plugged in.
  const showing = hasView();
  els.welcome.style.display = showing ? 'none' : '';
  els.sensorValueArea.style.display = showing ? '' : 'none';
  els.chartContainer.style.display = showing ? '' : 'none';
  els.filePlayer.style.display = inFileView() ? '' : 'none';
  // Chart-mode toolbar (now in the topbar) follows the chart's visibility
  els.chartToolbar.style.display = showing ? 'inline-flex' : 'none';
  syncGraphModeToggle();
  // Disconnects (or sensor swap) need the particle layer to keep up too.
  updateSensorAnim();

  // The welcome card has its own big Connect, so the top-bar one only shows
  // once connected (status + Disconnect menu) or when a recording is open.
  els.statusBtn.parentElement.style.display = !state.isConnected && !showing ? 'none' : '';

  // Status / Connect button — same element, two modes
  if (state.isConnected) {
    els.statusBtn.classList.add('status-btn--connected');
    els.statusBtn.classList.remove('status-btn--disconnected');
    els.statusBtnLabel.textContent = state.sensorType !== SENSOR_TYPE.UNKNOWN
      ? `connected • ${state.sensorType}`
      : 'connected';
  } else {
    els.statusBtn.classList.remove('status-btn--connected');
    els.statusBtn.classList.add('status-btn--disconnected');
    els.statusBtnLabel.textContent = 'Connect';
    closeMenu(els.statusMenu, els.statusBtn);
  }

  // Record + rate split button — only when connected and showing Live
  els.recordGroup.style.display = state.isConnected && !inFileView() ? 'inline-flex' : 'none';

  // Record button enable/disable + icon (rebuild innerHTML so the rate
  // chip stays alongside the label)
  const canRecord = state.isConnected && state.isReady && !!state.sampleRate;
  els.recordBtn.disabled = !canRecord && !state.isRecording;
  els.recordBtn.classList.toggle('is-recording', state.isRecording);
  els.recordBtn.innerHTML = state.isRecording
    ? `<span class="rec-ic rec-ic--stop" aria-hidden="true"></span>
       <span class="record-group__label">Stop</span>
       <span id="record-rate-label" class="record-group__rate">${formatHz(state.sampleRate)}</span>`
    : `<span class="rec-ic rec-ic--rec" aria-hidden="true"></span>
       <span class="record-group__label">Record</span>
       <span id="record-rate-label" class="record-group__rate">${formatHz(state.sampleRate)}</span>`;
  // Rebound after innerHTML — keep handle fresh
  els.recordRateLabel = $('#record-rate-label');

  // Sample-rate menu can't be changed mid-recording
  els.rateMenuBtn.disabled = state.isRecording;
  if (state.isRecording) closeMenu(els.rateMenu, els.rateMenuBtn);
}

function renderSensorValueArea() {
  if (!hasView()) return;
  els.sensorValueArea.innerHTML = renderSensor(viewSensorType(), viewValues());
}

/* Sensor-aware particle backdrop
   ------------------------------------------------------------
   Each particle is its own SVG element with a per-particle drift
   vector + animation phase, so the population reads as random
   motion rather than a single sliding sheet. All shapes are
   white at low alpha — colour comes from the sensor pebbles in
   the foreground, not the backdrop. */

// Tiny silhouettes (16×16 viewBox) — one per sensor. Just enough
// silhouette to feel sensor-themed without competing with the UI.
const PARTICLE_SHAPES = {
  [SENSOR_TYPE.HUMIDITY]:     'M8 2 C11 5 13 8 13 11 a5 5 0 0 1 -10 0 c0 -3 2 -6 5 -9 z',
  [SENSOR_TYPE.TEMPERATURE]:  'M8 2 C10 5 12 7 11 9 C12 11 11 13 9 13 C7 13 5 11 6 9 C7 7 6 5 8 2 z',
  [SENSOR_TYPE.UV]:           'M8 5 a3 3 0 1 1 0 6 a3 3 0 1 1 0 -6 z M8 1 v2 M8 13 v2 M1 8 h2 M13 8 h2 M3 3 l1.4 1.4 M11.6 11.6 l1.4 1.4 M3 13 l1.4 -1.4 M11.6 4.4 l1.4 -1.4',
  [SENSOR_TYPE.VOC]:          'M8 5 a1.6 1.6 0 1 1 0 3.2 a1.6 1.6 0 1 1 0 -3.2 z M5 10 a1.2 1.2 0 1 1 0 2.4 a1.2 1.2 0 1 1 0 -2.4 z M11 10 a1.2 1.2 0 1 1 0 2.4 a1.2 1.2 0 1 1 0 -2.4 z',
  [SENSOR_TYPE.CONDUCTIVITY]: 'M9 1 L4 8 L7 8 L6 14 L11 7 L8 7 z',
  [SENSOR_TYPE.HEART_RATE]:   'M8 13 C3 10 1 8 2 5 C4 2 6 4 8 6 C10 4 12 2 14 5 C15 8 13 10 8 13 z',
};

const PARTICLE_COUNT_BY_INTENSITY = { 0: 0, 1: 22, 2: 38, 3: 56 };

// Cheap deterministic-ish RNG so each population looks fresh on regen
// without seed plumbing — fine because we only regenerate on sensor
// type/intensity changes (handful of times per session).
function rand(min, max) { return min + Math.random() * (max - min); }

function intensityFor(sensorType, values) {
  if (sensorType === SENSOR_TYPE.UNKNOWN) return 0;
  if (sensorType === SENSOR_TYPE.HUMIDITY) {
    const hum = Number(values.find((v) => v.label === 'Hum')?.value ?? 0);
    if (hum >= 80) return 3;
    if (hum >= 50) return 2;
    if (hum >= 20) return 1;
    return 0;
  }
  return 1; // every other sensor gets a single quiet layer
}

function renderParticles(type, intensity) {
  if (!els.sensorAnim) return;
  const path = PARTICLE_SHAPES[type];
  const count = PARTICLE_COUNT_BY_INTENSITY[intensity] ?? 0;
  if (!path || !count) {
    els.sensorAnim.innerHTML = '';
    return;
  }
  const isLine = type === SENSOR_TYPE.UV; // UV path is sun-with-rays (stroke)
  const fragments = [];
  for (let i = 0; i < count; i++) {
    const left   = rand(-2, 102);   // slight overflow so edges don't look bare
    const top    = rand(-2, 102);
    // Wider size + speed spread so the population doesn't read as one
    // homogeneous swarm. Floor is the previous tight range; the new
    // ceiling lets a few particles be noticeably bigger or quicker.
    const size   = rand(7, 22);     // px — most still tiny, a few larger
    const opacity = rand(0.05, 0.14); // mostly transparent
    const dur    = rand(12, 42);    // s — most slow & relaxed, a few faster
    const delay  = -rand(0, dur);   // negative => phase already in motion
    const dx     = rand(-90, 90);
    const dy     = rand(-90, 90);
    const rot    = rand(0, 360);
    const stroke = isLine
      ? `stroke="white" stroke-width="1.4" stroke-linecap="round" fill="none"`
      : '';
    fragments.push(
      `<svg class="sensor-anim__p" viewBox="0 0 16 16"`
      + ` style="left:${left.toFixed(2)}%;top:${top.toFixed(2)}%;`
      + `width:${size.toFixed(1)}px;height:${size.toFixed(1)}px;`
      + `opacity:${opacity.toFixed(3)};`
      + `--d:${dur.toFixed(1)}s;--dl:${delay.toFixed(1)}s;`
      + `--dx:${dx.toFixed(0)}px;--dy:${dy.toFixed(0)}px;`
      + `--rot:${rot.toFixed(0)}deg;">`
      + `<path d="${path}" ${stroke}/></svg>`
    );
  }
  els.sensorAnim.innerHTML = fragments.join('');
}

function updateSensorAnim() {
  if (!els.sensorAnim) return;
  // Dev/QA escape hatch: `?particle=HUMIDITY[&intensity=2]` pins the
  // backdrop on with no sensor, so visual tweaks are testable without
  // plugging in hardware. Real sensor traffic always wins once it
  // arrives — the override only applies while disconnected.
  const params = new URLSearchParams(window.location.search);
  const forcedType = params.get('particle');
  const forcedIntensity = parseInt(params.get('intensity') ?? '2', 10);

  let type, intensity;
  if (forcedType && !state.isConnected) {
    type = forcedType.toUpperCase();
    intensity = Number.isFinite(forcedIntensity) ? forcedIntensity : 2;
  } else {
    const vt = viewSensorType();
    type = vt !== SENSOR_TYPE.UNKNOWN ? vt : '';
    intensity = type ? intensityFor(vt, viewValues()) : 0;
  }

  // Skip regenerating particles when nothing material has changed.
  // updateSensorAnim is called on every sample (~5/s), so blindly
  // resetting innerHTML would constantly nuke each particle's mid-air
  // animation phase and produce visible flicker.
  const prevType = els.sensorAnim.dataset.type;
  const prevIntensity = els.sensorAnim.dataset.intensity;
  const nextType = String(type);
  const nextIntensity = String(intensity);
  if (prevType === nextType && prevIntensity === nextIntensity) return;
  els.sensorAnim.dataset.type = nextType;
  els.sensorAnim.dataset.intensity = nextIntensity;
  renderParticles(nextType, intensity);
}

/* Sample-rate menu (split button dropdown) ------------------ */
/* Always display sample rate in Hz on the record button. The dropdown
   keeps the descriptive form (e.g. "1 sample / minute"). Sub-1 Hz values
   round to 3 sig figs so 1/60 → "0.017 Hz". */
function formatHz(hz) {
  if (!Number.isFinite(hz)) return '';
  if (hz >= 1) return `${hz} Hz`;
  if (hz >= 0.1) return `${hz.toFixed(1)} Hz`;
  // Trim trailing zeros so 0.200 → 0.2 (handled above), 0.017 stays
  const s = hz.toFixed(3).replace(/0+$/, '').replace(/\.$/, '');
  return `${s} Hz`;
}

function populateRateMenu(rates) {
  els.rateMenu.innerHTML = Object.entries(rates)
    .sort((a, b) => a[1] - b[1])
    .map(([label, hz]) => `
      <button class="menu__item" type="button" role="menuitem" data-rate="${hz}">${label}</button>
    `).join('');
  els.rateMenu.querySelectorAll('.menu__item').forEach((item) => {
    item.addEventListener('click', () => {
      const hz = parseFloat(item.dataset.rate);
      if (!Number.isFinite(hz)) return;
      state.sampleRate = hz;
      setSampleRate(hz);
      startChartInterval();
      updateRateMenuActive();
      closeMenu(els.rateMenu, els.rateMenuBtn);
      syncUi(); // refresh the record button's Hz chip
    });
  });
  updateRateMenuActive();
}

function updateRateMenuActive() {
  els.rateMenu.querySelectorAll('.menu__item').forEach((item) => {
    const hz = parseFloat(item.dataset.rate);
    item.classList.toggle('is-selected', Math.abs(hz - state.sampleRate) < 1e-9);
  });
}

/* Generic dropdown menu helpers ----------------------------- */
function openMenu(menu, trigger) {
  menu.hidden = false;
  if (trigger) trigger.setAttribute('aria-expanded', 'true');
}
function closeMenu(menu, trigger) {
  menu.hidden = true;
  if (trigger) trigger.setAttribute('aria-expanded', 'false');
}
function toggleMenu(menu, trigger) {
  if (menu.hidden) openMenu(menu, trigger);
  else closeMenu(menu, trigger);
}

/* Record / stop --------------------------------------------- */
function startRecording() {
  if (state.isRecording || inFileView()) return;
  state.isRecording = true;
  state.recordingStartedAt = Date.now();
  resetBuffer();
  syncUi();
}

function stopRecording() {
  if (!state.isRecording) return;
  state.isRecording = false;
  const snapshot = snapshotSeries();
  let saved = false;
  if (snapshot.length && snapshot[0].data.length) {
    saveRecording({
      sensorType: state.sensorType,
      sampleRate: state.sampleRate,
      startedAt: state.recordingStartedAt,
      snapshot,
    });
    rerenderRecordings();
    saved = true;
  }
  state.recordingStartedAt = null;
  syncUi();
  // Auto-expand the recordings panel and switch to the Recordings tab so the
  // user sees the new card immediately.
  if (saved) {
    activateTab('recordings');
    setSidePanelCollapsed(false);
  }
}

/* File mode — open a saved recording in the left pane ------- */
const OBJECT_VALUE_LABELS = new Set(['Con', 'Voc', 'HeartRate']);

/* Build SDK-shaped decodedValues for sample `i`, so the sensor views,
   insights and particles render a file exactly like live data. */
function fileValuesAt(rec, i) {
  return rec.series.map((s) => {
    const y = s.data[i]?.y;
    if (OBJECT_VALUE_LABELS.has(s.name)) {
      return { label: s.name, type: 'object', value: { status: 'READY', value: y, dataReadyPercentage: 100 } };
    }
    return { label: s.name, value: y };
  });
}

function sampleCount(rec) { return rec.series[0]?.data.length ?? 0; }

/* Default speed: real time for short clips, otherwise fast enough that
   playback takes about a minute. */
function defaultSpeed(rec) {
  const seconds = rec.durationS || sampleCount(rec) / rec.sampleRate;
  return PLAY_SPEEDS.find((sp) => seconds / sp <= 90) ?? PLAY_SPEEDS[PLAY_SPEEDS.length - 1];
}

function openFile(rec) {
  if (!sampleCount(rec)) return;
  if (state.isRecording) {
    alert('Stop the current recording before opening a file.');
    return;
  }
  stopPlaybackTimer();
  state.file = {
    rec,
    cursor: sampleCount(rec) - 1,
    playing: false,
    speed: defaultSpeed(rec),
    timer: null,
    values: [],
  };
  setGraphMode('file', true);
  rerenderRecordings();
}

function closeFile() {
  stopPlaybackTimer();
  state.file = null;
  setGraphMode('live', true);
}

function setGraphMode(mode, force = false) {
  const next = mode === 'file' && state.file ? 'file' : 'live';
  if (next === state.graphMode && !force) return;
  if (next === 'file' && state.isRecording) {
    alert('Stop the current recording before opening a file.');
    return;
  }
  state.graphMode = next;
  if (next === 'file') {
    loadFile(els.chartHost, state.file.rec, state.chartType);
    setCursor(state.file.cursor);
  } else {
    pausePlayback();
    if (state.isConnected && state.sensorType !== SENSOR_TYPE.UNKNOWN) {
      mountLiveChart();
    }
  }
  rebuildChartToolbar();
  renderInsights();
  syncUi();
  renderSensorValueArea();
  updateSensorAnim();
  syncPlayer();
  document.querySelectorAll('#recordings-list .card').forEach((c) => {
    c.classList.toggle('is-open', inFileView() && Number(c.dataset.id) === state.file.rec.id);
  });
}

function syncGraphModeToggle() {
  els.graphMode.style.display = state.file ? 'inline-flex' : 'none';
  els.graphModeBtns.forEach((btn) => {
    const active = btn.dataset.graph === state.graphMode;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-pressed', String(active));
  });
}

function setCursor(i) {
  const f = state.file;
  if (!f) return;
  f.cursor = Math.max(0, Math.min(sampleCount(f.rec) - 1, i));
  f.values = fileValuesAt(f.rec, f.cursor);
  if (!inFileView()) return;
  setFileCursor(f.cursor);
  renderSensorValueArea();
  updateSensorAnim();
  updateInsightsHighlight();
  syncPlayer();
}

function startPlayback() {
  const f = state.file;
  if (!f) return;
  if (f.cursor >= sampleCount(f.rec) - 1) setCursor(0);   // replay from the start
  f.playing = true;
  // Advance in real recording time × speed; tick at most ~20×/s.
  const samplesPerSec = f.rec.sampleRate * f.speed;
  const tickMs = Math.max(50, 1000 / samplesPerSec);
  const step = Math.max(1, Math.round(samplesPerSec * tickMs / 1000));
  f.timer = setInterval(() => {
    const last = sampleCount(f.rec) - 1;
    setCursor(Math.min(last, f.cursor + step));
    if (f.cursor >= last) pausePlayback();
  }, tickMs);
  syncPlayer();
}

function stopPlaybackTimer() {
  if (state.file?.timer) {
    clearInterval(state.file.timer);
    state.file.timer = null;
  }
}

function pausePlayback() {
  if (!state.file) return;
  stopPlaybackTimer();
  state.file.playing = false;
  syncPlayer();
}

function formatElapsed(s) {
  const t = Math.max(0, Math.round(s));
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const sec = String(t % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}

const PLAY_ICON = '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M4.5 2.8v10.4L13 8z" fill="currentColor"/></svg>';
const PAUSE_ICON = '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><rect x="3.5" y="2.5" width="3" height="11" rx="1" fill="currentColor"/><rect x="9.5" y="2.5" width="3" height="11" rx="1" fill="currentColor"/></svg>';

function syncPlayer() {
  const f = state.file;
  if (!f) return;
  const { rec } = f;
  const n = sampleCount(rec);
  els.fpPlay.innerHTML = f.playing ? PAUSE_ICON : PLAY_ICON;
  els.fpPlay.setAttribute('aria-label', f.playing ? 'Pause' : 'Play recording');
  els.fpName.textContent = rec.name;
  const d = new Date(rec.startedAt);
  els.fpMeta.textContent = `${d.toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' })}, `
    + `${d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })} · ${formatHz(rec.sampleRate)}`;
  els.fpScrub.max = String(Math.max(0, n - 1));
  els.fpScrub.value = String(f.cursor);
  const x = rec.series[0]?.data[f.cursor]?.x ?? 0;
  const total = rec.series[0]?.data[n - 1]?.x ?? rec.durationS;
  els.fpTime.textContent = `${formatElapsed(x)} / ${formatElapsed(total)}`;
  els.fpSpeed.textContent = `${f.speed}×`;
}

/* Ranges tab content ---------------------------------------- */
const SENSOR_DISPLAY_NAME = {
  UV: 'UV',
  HUMIDITY: 'Humidity',
  TEMPERATURE: 'Temperature',
  CONDUCTIVITY: 'Conductivity',
  VOC: 'Air Quality (VOC)',
  HEART_RATE: 'Heart Rate',
};

function formatRange(cfg) {
  const fmt = (v) => Number(v).toLocaleString();
  const lo = cfg.hardFloor;
  const hi = cfg.hardCeiling;
  let bounds;
  if (lo == null && hi == null) bounds = 'auto';
  else if (lo == null) bounds = `auto – ${fmt(hi)}`;
  else if (hi == null) bounds = `${fmt(lo)} – auto`;
  else bounds = `${fmt(lo)} – ${fmt(hi)}`;
  if (cfg.log) return `log · ${bounds}`;
  return cfg.step != null ? `${bounds} · step ${cfg.step}` : bounds;
}

function renderRanges() {
  if (!els.rangesContent) return;
  const sensorTypes = Object.keys(SERIES_ORDER);
  els.rangesContent.innerHTML = sensorTypes.map((type) => {
    const labels = SERIES_ORDER[type] ?? [];
    const rows = labels.map((label) => {
      const cfg = AXIS_CONFIG[label] ?? {};
      return `
        <div class="range-row">
          <div class="range-row__label">${escapeHtml(cfg.title ?? label)}</div>
          <span class="range-row__value">${escapeHtml(formatRange(cfg))}</span>
        </div>`;
    }).join('');
    return `
      <section class="range-group">
        <h3 class="range-group__title">${escapeHtml(SENSOR_DISPLAY_NAME[type] ?? type)}</h3>
        ${rows}
      </section>`;
  }).join('');
}

/* Links tab content ----------------------------------------- */
const KIWRIOUS_LINKS = [
  {
    title: 'Kiwrious',
    url: 'https://kiwrious.com',
    desc: 'Project home — about, sensors, learning resources.',
  },
  {
    title: 'Play',
    url: 'https://play.kiwrious.com',
    desc: 'Scratch playground for building projects with Kiwrious sensors.',
  },
  {
    title: 'Developer',
    url: 'https://dev.kiwrious.com',
    desc: 'Web Serial SDK, sample code, and developer documentation.',
  },
  {
    title: 'Docs',
    url: 'https://docs.kiwrious.com',
    desc: 'Reference documentation for Kiwrious sensors and SDKs.',
  },
];

function renderLinks() {
  if (!els.linksContent) return;
  els.linksContent.innerHTML = KIWRIOUS_LINKS.map((link) => `
    <a class="link-card" href="${escapeHtml(link.url)}" target="_blank" rel="noopener">
      <div class="link-card__title">
        <span>${escapeHtml(link.title)}</span>
        <span class="link-card__arrow" aria-hidden="true">↗</span>
      </div>
      <div class="link-card__url">${escapeHtml(link.url.replace(/^https?:\/\//, ''))}</div>
      <div class="link-card__desc">${escapeHtml(link.desc)}</div>
    </a>
  `).join('');
}

/* Insights tab — show reference bands per measurement for the connected
   sensor, highlight whichever band the live value falls in. ----------- */

function valueForLabel(values, label) {
  const entry = values?.find((v) => v.label === label);
  if (!entry || entry.value == null) return null;
  if (typeof entry.value === 'object') {
    if (entry.value.status && entry.value.status !== 'READY') return null;
    return Number(entry.value.value);
  }
  const n = Number(entry.value);
  return Number.isFinite(n) ? n : null;
}

function formatBandRange(band) {
  const fmt = (v) => {
    if (Math.abs(v) >= 1000) return Number(v).toLocaleString();
    // Keep one decimal only when there is a fractional part (e.g. 37.5).
    return v % 1 === 0 ? String(v) : v.toFixed(1);
  };
  if (band.from === -Infinity) return `< ${fmt(band.to)}`;
  if (band.to === Infinity) return `${fmt(band.from)}+`;
  return `${fmt(band.from)} – ${fmt(band.to)}`;
}

function renderInsights() {
  if (!els.insightsContent) return;
  const vt = viewSensorType();
  const labels = vt !== SENSOR_TYPE.UNKNOWN ? (SERIES_ORDER[vt] ?? []) : [];
  if (!labels.length) {
    els.insightsContent.innerHTML = `
      <p class="insight-empty">Connect a sensor to see live insights for its measurements.</p>`;
    return;
  }
  els.insightsContent.innerHTML = labels.map((label) => {
    const cfg = AXIS_CONFIG[label] ?? {};
    const bands = INSIGHT_BANDS[label] ?? [];
    if (!bands.length) return '';
    const bandsHtml = bands.map((b, i) => `
      <div class="insight-band" data-band="${i}">
        <div class="insight-band__range">${escapeHtml(formatBandRange(b))}</div>
        <div>
          <div class="insight-band__label">${escapeHtml(b.label)}</div>
          <div class="insight-band__desc">${escapeHtml(b.desc)}</div>
        </div>
      </div>
    `).join('');
    return `
      <section class="insight-group" data-label="${escapeHtml(label)}">
        <header class="insight-group__header">
          <h3 class="insight-group__title">${escapeHtml(cfg.title ?? label)}</h3>
          <div class="insight-group__value" data-current>—</div>
        </header>
        <div class="insight-group__bands">${bandsHtml}</div>
      </section>
    `;
  }).join('');
  updateInsightsHighlight();
}

function updateInsightsHighlight() {
  if (!els.insightsContent) return;
  if (!hasView()) return;
  const labels = SERIES_ORDER[viewSensorType()] ?? [];
  for (const label of labels) {
    const group = els.insightsContent.querySelector(`[data-label="${cssEscape(label)}"]`);
    if (!group) continue;
    const v = valueForLabel(viewValues(), label);
    const cfg = AXIS_CONFIG[label] ?? {};
    const valueEl = group.querySelector('[data-current]');
    if (valueEl) {
      valueEl.textContent = Number.isFinite(v) ? Number(v).toFixed(cfg.decimals ?? 1) : '—';
    }
    const bands = INSIGHT_BANDS[label] ?? [];
    const activeIdx = Number.isFinite(v) ? bands.findIndex((b) => v >= b.from && v < b.to) : -1;
    group.querySelectorAll('.insight-band').forEach((el, i) => {
      el.classList.toggle('is-active', i === activeIdx);
    });
  }
}

function cssEscape(s) {
  return (window.CSS && window.CSS.escape) ? window.CSS.escape(s) : String(s).replace(/["\\]/g, '\\$&');
}

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

function activateTab(name) {
  els.railTabs.forEach((t) => {
    const active = t.dataset.tab === name;
    t.classList.toggle('is-active', active);
    t.setAttribute('aria-selected', String(active));
  });
  els.sidePanes.forEach((p) => {
    p.classList.toggle('is-active', p.dataset.pane === name);
  });
  syncRecordingsActions();
}

/* Recordings list rendering --------------------------------- */
function rerenderRecordings() {
  const items = listRecordings();
  els.recordingsList.innerHTML = '';
  els.recordingsEmpty.style.display = items.length ? 'none' : '';
  els.recordingsNote.hidden = items.length === 0;
  items.forEach((rec, idx) => {
    const card = cardElement(rec, {
      onRename: (r, newName) => { renameRec(r.id, newName); rerenderRecordings(); },
      onExport: (r) => exportRecording(r),
      onDelete: (r) => {
        if (state.file?.rec.id === r.id) closeFile();
        deleteRecording(r.id);
        rerenderRecordings();
      },
      onOpen: (r) => openFile(r),
    });
    if (state.file?.rec.id === rec.id) card.classList.add('is-open');
    // First card stays fully expanded; older recordings collapse to mini.
    if (idx > 0 && state.file?.rec.id !== rec.id) card.classList.add('is-mini');
    els.recordingsList.appendChild(card);
  });
  syncRecordingsActions();
}

/* Show Import always (when on Recordings tab); show Export only when
   there is at least one recording to back up. Both buttons hide when
   the user is on a different tab. */
function syncRecordingsActions() {
  const onRecordings = getActiveTab() === 'recordings';
  const hasItems = listRecordings().length > 0;
  els.importBtn.style.display = onRecordings ? '' : 'none';
  els.demoBtn.style.display = onRecordings ? '' : 'none';
  els.exportBtn.style.display = onRecordings && hasItems ? '' : 'none';
}

/* Wire UI events -------------------------------------------- */
function wireUi() {
  els.appVersion.textContent = `v${APP_VERSION}`;
  els.firmwareBanner.style.display = 'none';

  // Status button — disconnected acts as Connect, connected opens menu
  els.statusBtn.addEventListener('click', () => {
    if (state.isConnected) {
      toggleMenu(els.statusMenu, els.statusBtn);
    } else {
      serialService.connectAndReadAsync().catch((err) => console.warn('connect failed', err));
    }
  });
  // Big Connect on the welcome card
  const welcomeConnect = document.getElementById('welcome-connect');
  if (welcomeConnect) {
    welcomeConnect.addEventListener('click', () => {
      serialService.connectAndReadAsync().catch((err) => console.warn('connect failed', err));
    });
  }
  els.statusMenu.addEventListener('click', (e) => {
    const item = e.target.closest('.menu__item');
    if (!item) return;
    if (item.dataset.action === 'disconnect') {
      serialService.disconnectAsync().catch((err) => console.warn('disconnect failed', err));
      closeMenu(els.statusMenu, els.statusBtn);
    }
  });

  // Record split button: main toggles recording; chevron opens rate menu
  els.recordBtn.addEventListener('click', () => {
    if (state.isRecording) stopRecording();
    else startRecording();
  });
  els.rateMenuBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleMenu(els.rateMenu, els.rateMenuBtn);
  });

  // Click anywhere outside an open menu closes it
  document.addEventListener('click', (e) => {
    if (!els.statusBtn.contains(e.target) && !els.statusMenu.contains(e.target)) {
      closeMenu(els.statusMenu, els.statusBtn);
    }
    if (!els.rateMenuBtn.contains(e.target) && !els.rateMenu.contains(e.target)) {
      closeMenu(els.rateMenu, els.rateMenuBtn);
    }
  });
  // Escape closes any open menu
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    closeMenu(els.statusMenu, els.statusBtn);
    closeMenu(els.rateMenu, els.rateMenuBtn);
  });

  els.exportBtn.addEventListener('click', () => {
    try {
      exportBackup();
    } catch (err) {
      console.warn('Export failed', err);
      alert(`Export failed: ${err?.message ?? err}`);
    }
  });

  els.importBtn.addEventListener('click', () => els.importFile.click());

  // Live / File graph source
  els.graphModeBtns.forEach((btn) => {
    btn.addEventListener('click', () => setGraphMode(btn.dataset.graph));
  });
  // File playback controls
  els.fpPlay.addEventListener('click', () => (state.file?.playing ? pausePlayback() : startPlayback()));
  els.fpScrub.addEventListener('input', () => {
    pausePlayback();
    setCursor(Number(els.fpScrub.value));
  });
  els.fpSpeed.addEventListener('click', () => {
    if (!state.file) return;
    const i = PLAY_SPEEDS.indexOf(state.file.speed);
    state.file.speed = PLAY_SPEEDS[(i + 1) % PLAY_SPEEDS.length];
    if (state.file.playing) { pausePlayback(); startPlayback(); }
    syncPlayer();
  });

  // Demos: fetch the sample recordings seeded on the Kiwrious CDN and keep
  // them in browser storage (skips any already imported).
  els.demoBtn.addEventListener('click', async () => {
    els.demoBtn.disabled = true;
    try {
      const { added, total } = await importDemoRecordings();
      rerenderRecordings();
      activateTab('recordings');
      setSidePanelCollapsed(false);
      alert(added
        ? `Added ${added} demo recording${added === 1 ? '' : 's'}. They stay in this browser until you delete them.`
        : `All ${total} demo recordings are already in your list.`);
    } catch (err) {
      console.warn('Demo import failed', err);
      alert(`Could not load demo recordings: ${err?.message ?? err}`);
    } finally {
      els.demoBtn.disabled = false;
    }
  });

  els.importFile.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const added = await importBackup(file);
      rerenderRecordings();
      activateTab('recordings');
      alert(`Imported ${added} recording${added === 1 ? '' : 's'} from ${file.name}.`);
    } catch (err) {
      console.warn('Import failed', err);
      alert(`Import failed: ${err?.message ?? err}`);
    } finally {
      // Reset so picking the same file again still triggers `change`.
      e.target.value = '';
    }
  });

  // Vertical rail tabs handle both tab switching and expand/collapse
  els.railTabs.forEach((tab) => {
    tab.addEventListener('click', () => onRailTabClick(tab.dataset.tab));
  });

  // Firmware notice expand/collapse — auto-collapses 10s after appearing.
  // Manual interactions cancel any pending auto-collapse.
  els.firmwareExpandBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (state.firmwareCollapseTimer) {
      clearTimeout(state.firmwareCollapseTimer);
      state.firmwareCollapseTimer = null;
    }
    setFirmwareCollapsed(false);
  });
  els.firmwareCollapseBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (state.firmwareCollapseTimer) {
      clearTimeout(state.firmwareCollapseTimer);
      state.firmwareCollapseTimer = null;
    }
    setFirmwareCollapsed(true);
  });
  els.firmwareBanner.addEventListener('click', () => {
    if (els.firmwareBanner.classList.contains('is-collapsed')) {
      setFirmwareCollapsed(false);
    }
  });

  // Chart-toolbar — toggle expanded state
  els.chartToolbarToggle.addEventListener('click', (e) => {
    e.stopPropagation();
    const expanded = els.chartToolbar.classList.toggle('is-expanded');
    els.chartToolbarToggle.setAttribute('aria-expanded', String(expanded));
  });

  // Chart-toolbar — option click switches mode and auto-collapses
  els.chartToolbarOptions.addEventListener('click', (e) => {
    const btn = e.target.closest('.chart-type-btn');
    if (!btn) return;
    const type = btn.dataset.type;
    if (!type || type === state.chartType) return;
    state.chartType = type;
    setChartType(type);
    syncChartToolbarActive();
    els.chartToolbar.classList.remove('is-expanded');
    els.chartToolbarToggle.setAttribute('aria-expanded', 'false');
  });

  // Outside click closes the chart-toolbar dropdown
  document.addEventListener('click', (e) => {
    if (!els.chartToolbar.contains(e.target)) {
      els.chartToolbar.classList.remove('is-expanded');
      els.chartToolbarToggle.setAttribute('aria-expanded', 'false');
    }
  });
}

/* Build the chart-toolbar option list for the connected sensor.
   Falls back to empty list when no sensor is connected. */
function rebuildChartToolbar() {
  const modes = hasView() ? modesFor(viewSensorType()) : [];
  els.chartToolbarOptions.innerHTML = modes.map((m) => `
    <button class="chart-type-btn ${m.id === state.chartType ? 'is-active' : ''}"
            data-type="${escapeHtml(m.id)}"
            type="button"
            title="${escapeHtml(m.label)}"
            aria-label="${escapeHtml(m.label)}">${m.iconSvg}</button>
  `).join('');
  // If the previously-active mode isn't valid for this sensor, fall back
  // to the first mode (always 'line').
  if (modes.length && !modes.find((m) => m.id === state.chartType)) {
    state.chartType = modes[0].id;
    setChartType(state.chartType);
  }
  syncChartToolbarActive();
}

function syncChartToolbarActive() {
  els.chartToolbarOptions.querySelectorAll('.chart-type-btn').forEach((b) => {
    b.classList.toggle('is-active', b.dataset.type === state.chartType);
  });
  // Mirror the active mode's icon onto the toggle button so the user can
  // see what's currently selected without opening the dropdown.
  const active = findMode(state.chartType);
  if (active && els.chartToolbarActiveIcon) {
    els.chartToolbarActiveIcon.innerHTML = active.iconSvg;
    els.chartToolbarToggle.setAttribute('aria-label',
      `Chart mode: ${active.label}. Click to choose another.`);
  }
}

/* Web Serial support detection ------------------------------ */
function checkSupport() {
  if (!('serial' in navigator)) {
    // Keep the start card and teaser; only swap the steps for the notice
    const guide = els.welcome.querySelector('.welcome__guide');
    const connect = document.getElementById('welcome-connect');
    if (connect) connect.hidden = true;
    if (guide) {
      guide.style.whiteSpace = 'normal';
      guide.innerHTML = `
        <strong style="display:block;color:var(--kw-ink);margin-bottom:6px">Web Serial is not supported in this browser</strong>
        <span style="font-size:14px;line-height:1.5;display:block">Please open this app in Chrome, Edge or Opera on a desktop, over HTTPS or localhost.</span>`;
    }
  }
}

/* ----- Boot ------------------------------------------------ */
document.addEventListener('DOMContentLoaded', () => {
  initTeaser();
  initAbout();
  wireUi();
  setupSdk();
  syncUi();
  checkSupport();
  renderRanges();
  renderLinks();
  renderInsights();
  rerenderRecordings();
  // Recordings are read from browser storage (IndexedDB) — render again
  // once they've loaded.
  initRecordings().then(rerenderRecordings);
  // Boot collapsed regardless of whether there are persisted recordings —
  // the user can click the rail tab to expand. We auto-expand when a new
  // recording is saved.
  setSidePanelCollapsed(true);
});
