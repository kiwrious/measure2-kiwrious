/* ============================================================
   Chart orchestrator
   ------------------------------------------------------------
   Owns the rolling time-series buffer (used by recordings) and
   the cluster-band tracking. Delegates rendering to a chart-
   mode component (see chart-modes/registry.js).
   ============================================================ */

import { AXIS_CONFIG, SERIES_ORDER, INSIGHT_BANDS } from './constants.js';
import { findMode, modesFor } from './chart-modes/registry.js';

const X_AXIS_RANGE_S = 60;

let modeHost = null;
let activeMode = null;

let series = [];        // [{ name, data: [{x,y}] }] — rolling time-series
let seriesLabels = [];  // ['Temp', 'Hum'] — labels for current sensor
let xCounter = 0;
let timeDelta = 1;
let currentSensorType = null;
let currentSampleRate = 1;
let currentChartType = 'line';
let currentRanges = {}; // { label: { min, max } }
let latestValues = null;
// File mode: the chart shows a saved recording instead of live data.
// `fileSeries` holds the full recording; `series` is the slice up to the
// playback cursor, so modes draw it exactly as they would live data.
let fileMode = false;
let fileSeries = null;
let fileXMax = null;

/* ----- cluster-band tracking ------------------------------- */

/* Log axes snap to whole decades (1, 10, 100 …), at least one decade
   wide. Without an explicit range ApexCharts derives the log scale from
   the data, and a flat signal (e.g. a steady 10 lux) collapses it to
   zero width — it then draws hundreds of ticks and grid lines, which
   show up as a stray bar of stacked labels by the y-axis and dense
   stripes behind the chart. */
function logRangeFor(label) {
  const i = seriesLabels.indexOf(label);
  let dataMin = Infinity, dataMax = -Infinity;
  for (const p of series[i]?.data ?? []) {
    if (Number.isFinite(p.y)) {
      const y = Math.max(p.y, 1);
      if (y < dataMin) dataMin = y;
      if (y > dataMax) dataMax = y;
    }
  }
  if (!Number.isFinite(dataMin)) return null;
  // Nudge so a value sitting exactly on a decade (10, 100 …) lands
  // inside the axis rather than on its edge, where the line would hide.
  const min = Math.max(1, 10 ** Math.floor(Math.log10(dataMin * 0.999)));
  let max = 10 ** Math.ceil(Math.log10(dataMax * 1.001));
  if (max <= min) max = min * 10;
  return { min, max };
}

function clusterRangeFor(label) {
  const cfg = AXIS_CONFIG[label] ?? {};
  if (cfg.log) return logRangeFor(label);
  if (cfg.step == null) return null;
  let dataMin = Infinity, dataMax = -Infinity;
  for (let i = 0; i < seriesLabels.length; i++) {
    const otherLabel = seriesLabels[i];
    const otherCfg = AXIS_CONFIG[otherLabel] ?? {};
    const sameAxis = otherLabel === label
      || (cfg.axisGroup && otherCfg.axisGroup === cfg.axisGroup);
    if (!sameAxis) continue;
    for (const p of series[i].data) {
      if (Number.isFinite(p.y)) {
        if (p.y < dataMin) dataMin = p.y;
        if (p.y > dataMax) dataMax = p.y;
      }
    }
  }
  if (!Number.isFinite(dataMin)) return null;
  const step = cfg.step;
  let min = Math.floor(dataMin / step) * step;
  let max = Math.ceil(dataMax / step) * step;
  if (cfg.hardFloor != null && min < cfg.hardFloor) min = cfg.hardFloor;
  if (cfg.hardCeiling != null && max > cfg.hardCeiling) max = cfg.hardCeiling;
  if (max <= min) max = min + step;
  return { min, max };
}

function updateClusterRanges() {
  if (!seriesLabels.length) return;
  for (const label of seriesLabels) {
    const range = clusterRangeFor(label);
    if (range) currentRanges[label] = range;
  }
}

/* ----- mode lifecycle helpers ------------------------------ */

function makeCtx() {
  return {
    sensorType: currentSensorType,
    seriesLabels,
    series,
    currentRanges,
    latestValues,
    sampleRate: currentSampleRate,
    timeDelta,
    axisConfig: AXIS_CONFIG,
    insightBands: INSIGHT_BANDS,
    fileMode,
    xMax: fileXMax,
  };
}

function ensureValidMode() {
  const valid = modesFor(currentSensorType ?? '');
  if (!valid.find((m) => m.id === currentChartType)) {
    currentChartType = 'line';
  }
}

function activateMode() {
  if (activeMode) {
    try { activeMode.destroy(); } catch (_) {}
    activeMode = null;
  }
  if (!modeHost) return;
  ensureValidMode();
  const mode = findMode(currentChartType) ?? findMode('line');
  if (!mode) return;
  activeMode = mode;
  mode.mount(modeHost, makeCtx());
}

/* ----- public API ------------------------------------------ */

export function initChart(host, sensorType, sampleRate, chartType) {
  modeHost = host;
  series = SERIES_ORDER[sensorType]?.map((l) => ({ name: l, data: [] })) ?? [];
  seriesLabels = SERIES_ORDER[sensorType] ?? [];
  xCounter = 0;
  timeDelta = 1 / sampleRate;
  currentSensorType = sensorType;
  currentSampleRate = sampleRate;
  if (chartType) currentChartType = chartType;
  currentRanges = {};
  latestValues = null;
  fileMode = false;
  fileSeries = null;
  fileXMax = null;
  activateMode();
}

/* Show a saved recording. Axis ranges are computed from the whole file
   so they stay still while playback reveals it. */
export function loadFile(host, rec, chartType) {
  modeHost = host;
  seriesLabels = rec.series.map((s) => s.name);
  fileSeries = rec.series.map((s) => ({ name: s.name, data: s.data.map((p) => ({ x: p.x, y: p.y })) }));
  series = fileSeries;
  currentSensorType = rec.sensorType;
  currentSampleRate = rec.sampleRate;
  timeDelta = 1 / rec.sampleRate;
  xCounter = 0;
  if (chartType) currentChartType = chartType;
  currentRanges = {};
  updateClusterRanges();
  latestValues = null;
  fileMode = true;
  const lastX = fileSeries[0]?.data.at(-1)?.x ?? 0;
  fileXMax = Math.max(lastX, rec.durationS || 0, timeDelta);
  series = fileSeries.map((s) => ({ name: s.name, data: s.data }));
  activateMode();
}

/* Reveal the file up to sample index `cursor` (inclusive). */
export function setFileCursor(cursor) {
  if (!fileMode || !fileSeries) return;
  series = fileSeries.map((s) => ({ name: s.name, data: s.data.slice(0, cursor + 1) }));
  if (activeMode) activeMode.update(makeCtx());
}

export function isFileMode() { return fileMode; }

export function setChartType(chartType) {
  if (chartType === currentChartType) return;
  const mode = findMode(chartType);
  if (!mode || !mode.appliesTo(currentSensorType)) return;
  currentChartType = chartType;
  activateMode();
}

export function pushValues(decodedValues) {
  if (fileMode || seriesLabels.length === 0) return;
  latestValues = decodedValues;
  xCounter += timeDelta;
  const x = +xCounter.toFixed(3);
  for (let i = 0; i < seriesLabels.length; i++) {
    const label = seriesLabels[i];
    const v = valueForLabel(decodedValues, label);
    series[i].data.push({ x, y: v });
    const maxPoints = Math.ceil(X_AXIS_RANGE_S / timeDelta) + 8;
    if (series[i].data.length > maxPoints) series[i].data.shift();
  }
  updateClusterRanges();
  if (activeMode) activeMode.update(makeCtx());
}

export function snapshotSeries() {
  return series.map((s) => ({
    name: s.name,
    data: s.data.map((p) => ({ x: p.x, y: p.y })),
  }));
}

export function resetBuffer() {
  xCounter = 0;
  series = seriesLabels.map((l) => ({ name: l, data: [] }));
  if (activeMode) activeMode.update(makeCtx());
}

export function setSampleRate(sampleRate) {
  timeDelta = 1 / sampleRate;
  currentSampleRate = sampleRate;
  if (activeMode) activeMode.update(makeCtx());
}

export function getChartType() { return currentChartType; }
export function getChartElement() { return modeHost; }
export function isInitialized() { return !!modeHost; }

/* ----- internals ------------------------------------------- */

function valueForLabel(decodedValues, label) {
  const entry = decodedValues.find((v) => v.label === label);
  if (!entry) return null;
  const raw = entry.value;
  if (raw == null) return null;
  if (typeof raw === 'object') {
    if (raw.status && raw.status !== 'READY') return null;
    return Number(raw.value);
  }
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}
