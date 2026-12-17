#!/usr/bin/env node
/**
 * Native V8 Host timeline, sub-phase X-Ray, and automatic confounder/bottleneck diagnostics.
 *
 * Consumes stdout logs or direct JSON produced by `native_v8_probe_entry.mjs`
 * (`FRAME_BREAKDOWN_JSON=...` + optional `[v8-native] PASS` and `footprint --wide` lines)
 * and produces:
 *   - `timeline.trace.json` (Chrome Trace Event Format for Perfetto v59.1 / Chrome DevTools)
 *   - `timeline.html`       (Pinned Perfetto v59.1 embedded viewer via `./perfetto_view.mjs`)
 *   - `summary.json`        (Machine-queryable JSON compatible with `render_metric_report.mjs`)
 *
 * Usage:
 *   node native_v8_trace.mjs report <input.log|input.json> --out-dir <dir> [--case <tag>] [--name <label>] [--perfetto-ui <url>]
 *   node native_v8_trace.mjs compare <baseline> <candidate> --out-dir <dir> [--case-a <tag>] [--case-b <tag>]
 *   node native_v8_trace.mjs serve <report-dir> [--port <n>]
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { perfettoHtml } from './perfetto_view.mjs';
import { serveReport } from './report_server.mjs';

const REPORT_FILES = new Map([
  ['timeline.html', 'text/html; charset=utf-8'],
  ['timeline.trace.json', 'application/json; charset=utf-8'],
  ['summary.json', 'application/json; charset=utf-8'],
  ['report.html', 'text/html; charset=utf-8'],
  ['report.svg', 'image/svg+xml; charset=utf-8'],
]);

function round(v, digits = 3) {
  if (!Number.isFinite(v)) return 0;
  const f = 10 ** digits;
  return Math.round(v * f) / f;
}

function parseBytesToken(numStr, unit) {
  const n = Number(numStr);
  if (!Number.isFinite(n)) return 0;
  switch (unit) {
    case 'GB':
      return n * 1024;
    case 'MB':
      return n;
    case 'KB':
      return n / 1024;
    case 'B':
      return n / (1024 * 1024);
    default:
      return 0;
  }
}

const PID_MAIN = 1;
const PID_RENDER = 2;
const TID_MAIN = 1;
const TID_CABI = 2;
const TID_RENDER = 1;

function parseFootprintLine(line, activeFp) {
  const totalM = line.match(/Footprint:\s+([0-9.]+)\s+(GB|MB|KB|B)/);
  if (totalM) {
    activeFp.totalMb = round(parseBytesToken(totalM[1], totalM[2]), 1);
    return true;
  }
  const rowM = line.match(
    /^([0-9.]+)\s+(GB|MB|KB|B)\s+(?:[0-9.]+\s+(?:GB|MB|KB|B)\s+){4}(\d+)\s+(.+)$/,
  );
  if (!rowM) return false;
  const mb = round(parseBytesToken(rowM[1], rowM[2]), 1);
  const regions = Number(rowM[3]);
  const name = rowM[4].trim();
  if (name === 'IOAccelerator (graphics)') {
    activeFp.ioAcceleratorMb = mb;
    activeFp.ioAcceleratorRegions = regions;
  } else if (name === 'Malloc Small') {
    activeFp.mallocSmallMb = mb;
  } else if (name === 'Malloc Large') {
    activeFp.mallocLargeMb = mb;
  } else if (name === 'Owned physical footprint (unmapped) (graphics)') {
    activeFp.ownedGraphicsMb = mb;
  }
  return true;
}

function parsePassKeyValues(rest) {
  const kv = {};
  for (const m of rest.matchAll(/(\w+)=([^\s]+)/g)) {
    const v = Number(m[2]);
    kv[m[1]] = Number.isFinite(v) && m[2] !== '' ? v : m[2];
  }
  return kv;
}

/**
 * Parse a `native_v8_probe_entry.mjs` log (single-case or multi-case `=== CASE <tag> ===`)
 * or direct breakdown JSON into an array of normalized capture records.
 */
export function parseNativeV8Log(text, sourceLabel = 'input') {
  const trimmed = text.trim();
  if (trimmed.startsWith('{')) {
    return [
      {
        caseTag: sourceLabel,
        scene: null,
        passSummary: null,
        breakdown: JSON.parse(trimmed),
        footprints: [],
      },
    ];
  }

  const cases = [];
  let current = null;
  const ensureCase = (tag) => {
    if (!current || (tag && current.caseTag !== tag)) {
      current = {
        caseTag: tag || `case_${cases.length + 1}`,
        scene: null,
        passSummary: null,
        breakdown: null,
        footprints: [],
        headerLine: null,
      };
      cases.push(current);
    }
    return current;
  };

  let activeFp = null;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    const caseMatch = line.match(/^===\s*(?:CASE|FOOTPRINT)\s+([^\s(]+)(?:\s*\(([^)]*)\))?\s*===$/);
    if (caseMatch) {
      activeFp = null;
      current = null;
      const rec = ensureCase(caseMatch[1]);
      rec.headerLine = caseMatch[2] || '';
      const scM = rec.headerLine.match(/scene=([^\s,)]+)/);
      if (scM) rec.scene = scM[1];
      continue;
    }

    const fpHdr = line.match(/^---\s*FP\s+(\S+)\s+(.+?)\s*---$/);
    if (fpHdr) {
      const rec = ensureCase(fpHdr[1]);
      activeFp = { label: fpHdr[2], totalMb: null, ioAcceleratorMb: null, ioAcceleratorRegions: null, mallocSmallMb: null, mallocLargeMb: null, ownedGraphicsMb: null };
      rec.footprints.push(activeFp);
      continue;
    }

    if (activeFp && parseFootprintLine(line, activeFp)) continue;

    const passIdx = line.indexOf('[v8-native] PASS ');
    if (passIdx !== -1) {
      const rec = ensureCase(current?.caseTag || sourceLabel);
      const kv = parsePassKeyValues(line.slice(passIdx + '[v8-native] PASS '.length));
      rec.passSummary = kv;
      if (typeof kv.scene === 'string' && !rec.scene) rec.scene = kv.scene;
      continue;
    }

    const jsonIdx = line.indexOf('FRAME_BREAKDOWN_JSON=');
    if (jsonIdx !== -1) {
      const rec = ensureCase(current?.caseTag || sourceLabel);
      rec.breakdown = JSON.parse(line.slice(jsonIdx + 'FRAME_BREAKDOWN_JSON='.length));
    }
  }

  return cases.filter((c) => c.breakdown !== null);
}

function checkOccludedSwapchain(warnings, rust, raw) {
  const surfaceFmt = raw?.surfaceFormat ?? null;
  const presents = rust?.presents ?? raw?.surfacePresents ?? null;
  const encodeSubmit = rust?.encodeSubmitMsPerFrame ?? null;
  if (surfaceFmt !== null && presents === 0) {
    warnings.push({
      code: 'OCCLUDED_SWAPCHAIN_ZERO_PRESENTS',
      severity: 'error',
      summary:
        'Windowed surface reported surfacePresents=0 (Occluded/Timeout); main swapchain render pass was skipped on GPU. FPS reflects CPU-only floor, not real GPU cost. Re-run with --headless=1 (async pipelined) or an unoccluded display.',
      evidence: { surfaceFormat: surfaceFmt, presents, encodeSubmitMsPerFrame: encodeSubmit },
    });
  }
}

function checkTimerCoalescing(warnings, b) {
  const sleepP50 = b.sleepWait?.p50Ms ?? 0;
  const wallP50 = b.wallInterval?.p50Ms ?? 0;
  if (!b.zeroSleepAblation && sleepP50 >= 3.0) {
    warnings.push({
      code: 'MACOS_TIMER_COALESCING_SLEEP',
      severity: 'warn',
      summary: `Inter-frame sleepWait P50 is ${sleepP50} ms (${wallP50 > 0 ? round((sleepP50 / wallP50) * 100, 1) : 0}% of wall P50), indicating OS timer coalescing (e.g. macOS pthread_cond_timedwait stretching sub-2ms waits to ~5ms and downclocking P-cores).`,
      evidence: { sleepP50Ms: sleepP50, sleepMeanMs: b.sleepWait?.meanMs ?? 0, wallP50Ms: wallP50 },
    });
  }
}

function checkVelloPerFrameRaster(warnings, rust) {
  if (!rust || rust.completedFrames <= 0 || typeof rust.velloUiRasters !== 'number') return;
  const ratio = rust.velloUiRasters / rust.completedFrames;
  const submitMs = rust.submitMsPerFrame ?? 0;
  const velloMs = rust.velloUiMsPerFrame ?? 0;
  if (ratio >= 0.9 && (velloMs >= 0.25 || submitMs >= 1.5)) {
    warnings.push({
      code: 'VELLO_100PCT_PER_FRAME_RASTER',
      severity: 'error',
      summary: `Vello GPU UI rasterized ${rust.velloUiRasters}/${rust.completedFrames} (${round(ratio * 100, 1)}%) frames (velloUi=${velloMs} ms/f, queue.submit=${submitMs} ms/f). Check live backdrop-filter forcing full Vello compute passes on static UI frames and run --ui=1 vs --ui=0 ablation with footprint --wide.`,
      evidence: {
        velloUiRasters: rust.velloUiRasters,
        completedFrames: rust.completedFrames,
        ratio: round(ratio, 3),
        velloUiMsPerFrame: velloMs,
        submitMsPerFrame: submitMs,
      },
    });
  }
}

function checkSyncRtPipelineDrain(warnings, fnMap) {
  const commitDelta = fnMap.get('kernelCommitSceneDelta');
  const submitSync = fnMap.get('kernelSubmitFrameSyncJson');
  const submitAsync = fnMap.get('kernelSubmitPipelinedFrameAsync');
  const commitMs = commitDelta?.msPerFrame ?? 0;
  const syncMs = submitSync?.msPerFrame ?? 0;
  if (submitAsync && (commitMs >= 1.0 || syncMs >= 1.0)) {
    warnings.push({
      code: 'SYNC_RT_PIPELINE_DRAIN',
      severity: 'error',
      summary: `Synchronous secondary pass interleaved with async main pass is draining the render-thread queue (kernelCommitSceneDelta=${commitMs} ms/f, kernelSubmitFrameSyncJson=${syncMs} ms/f). Route non-readback secondary RenderTargets through pipelined async submission or skip when camera is static.`,
      evidence: {
        commitSceneDeltaMs: commitMs,
        submitSyncMs: syncMs,
        submitAsyncCallsPerFrame: submitAsync.callsPerFrame,
      },
    });
  }
}

function checkKernelFlush(warnings, fnMap) {
  const flushFn = fnMap.get('kernelFlush');
  if (flushFn && flushFn.msPerFrame >= 0.5) {
    warnings.push({
      code: 'HIGH_KERNEL_FLUSH',
      severity: 'warn',
      summary: `kernelFlush averaged ${flushFn.msPerFrame} ms/f (${flushFn.totalMs} ms total across ${flushFn.callsPerFrame} calls/f), blocking the JS main thread on synchronous GPU/render-thread drains.`,
      evidence: flushFn,
    });
  }
}

function checkIoAcceleratorFootprint(warnings, record) {
  const lastFp = record.footprints?.[record.footprints.length - 1] ?? null;
  if (lastFp && lastFp.ioAcceleratorMb != null && lastFp.ioAcceleratorMb >= 500) {
    warnings.push({
      code: 'HIGH_IOACCELERATOR_FOOTPRINT',
      severity: 'warn',
      summary: `Steady IOAccelerator (graphics) footprint reached ${lastFp.ioAcceleratorMb} MB across ${lastFp.ioAcceleratorRegions ?? '?'} regions (${lastFp.totalMb ?? '?'} MB total). Compare --ui=1 vs --ui=0 and inspect transient staging/Vello buffer churn.`,
      evidence: lastFp,
    });
  }
}

/**
 * Detect known native V8 host confounders and architectural bottlenecks automatically.
 */
export function diagnoseNativeV8Capture(record) {
  const b = record.breakdown || {};
  const rust = b.rustThread || null;
  const raw = b.rustStatsEndRaw || null;
  const topFns = Array.isArray(b.topCabiFns) ? b.topCabiFns : [];
  const fnMap = new Map(topFns.map((f) => [f.fn, f]));
  const warnings = [];
  checkOccludedSwapchain(warnings, rust, raw);
  checkTimerCoalescing(warnings, b);
  checkVelloPerFrameRaster(warnings, rust);
  checkSyncRtPipelineDrain(warnings, fnMap);
  checkKernelFlush(warnings, fnMap);
  checkIoAcceleratorFootprint(warnings, record);
  return warnings;
}

function buildLegacySteadyDefaults(b) {
  const steadyActive = b.activeTick?.p50Ms ?? b.activeTick?.meanMs ?? 1;
  const steadySleep = b.sleepWait?.p50Ms ?? b.sleepWait?.meanMs ?? 0;
  const layers = b.layersMsPerFrame || {};
  return {
    activeMs: steadyActive,
    sleepMs: steadySleep,
    rafMs: round(layers.rafTotalMs ?? steadyActive, 3),
    renderMs: round(layers.rendererRenderTotalMs ?? 0, 3),
    cabiMs: round((layers.cabiInsideRafMs ?? 0) + (layers.cabiOutsideRafMs ?? 0), 3),
    cabiSubmitMs: round(layers.cabiKernelSubmitMs ?? 0, 3),
    uiCabiMs: round(layers.cabiUiMs ?? 0, 3),
  };
}

function synthesizeLegacyTimelineFrames(b) {
  const spikes = Array.isArray(b.topSpikes) ? b.topSpikes : [];
  const steady = buildLegacySteadyDefaults(b);
  const spikeByIdx = new Map();
  for (let i = 0; i < spikes.length; i++) spikeByIdx.set(i * 4 + 2, spikes[i]);
  const frames = [];
  let cursor = 0;
  const count = Math.max(12, spikes.length * 4 + 4);
  for (let i = 0; i < count; i++) {
    const sp = spikeByIdx.get(i);
    const activeMs = sp ? sp.activeMs : steady.activeMs;
    frames.push({
      f: sp ? sp.f : i,
      startMs: round(cursor, 3),
      activeMs: round(activeMs, 3),
      sleepMs: round(steady.sleepMs, 3),
      rafMs: sp ? sp.rafMs : steady.rafMs,
      renderMs: sp ? sp.renderMs : steady.renderMs,
      cabiMs: sp ? sp.cabiMs : steady.cabiMs,
      cabiSubmitMs: sp ? sp.cabiSubmitMs : steady.cabiSubmitMs,
      uiCabiMs: sp ? sp.uiCabiMs : steady.uiCabiMs,
      synthesized: !sp,
      isSpike: Boolean(sp),
    });
    cursor += activeMs + steady.sleepMs;
  }
  return frames;
}

function emitMainThreadFrameEvents(events, fr, b, tsUs, activeMs, sleepMs, activeUs, sleepUs) {
  events.push({
    ph: 'X',
    pid: PID_MAIN,
    tid: TID_MAIN,
    cat: 'frame',
    name: fr.isSpike ? `activeTick [SPIKE #${fr.f}]` : `activeTick #${fr.f}`,
    ts: tsUs,
    dur: activeUs,
    args: {
      frame: fr.f,
      activeMs,
      sleepMs,
      rafMs: fr.rafMs,
      renderMs: fr.renderMs,
      cabiMs: fr.cabiMs,
      synthesized: Boolean(fr.synthesized),
    },
  });

  const rafMs = Math.min(activeMs, Math.max(0, Number(fr.rafMs) || 0));
  if (rafMs > 0.005) {
    events.push({
      ph: 'X',
      pid: PID_MAIN,
      tid: TID_MAIN,
      cat: 'raf',
      name: 'requestAnimationFrame',
      ts: tsUs,
      dur: Math.round(rafMs * 1000),
      args: { frame: fr.f, rafMs, gameJsExclRenderMs: round(Math.max(0, rafMs - (fr.renderMs || 0)), 3) },
    });
    const renderMs = Math.min(rafMs, Math.max(0, Number(fr.renderMs) || 0));
    if (renderMs > 0.005) {
      events.push({
        ph: 'X',
        pid: PID_MAIN,
        tid: TID_MAIN,
        cat: 'render',
        name: 'renderer.render',
        ts: tsUs + Math.round(Math.max(0, rafMs - renderMs) * 1000),
        dur: Math.round(renderMs * 1000),
        args: { frame: fr.f, renderMs },
      });
    }
  }

  if (sleepMs >= 0.02) {
    events.push({
      ph: 'X',
      pid: PID_MAIN,
      tid: TID_MAIN,
      cat: 'sleep',
      name: sleepMs >= 3.0 ? 'sleepWait (COALESCED)' : 'sleepWait',
      ts: tsUs + activeUs,
      dur: sleepUs,
      args: { frame: fr.f, sleepMs, zeroSleepAblation: Boolean(b.zeroSleepAblation) },
    });
  }
}

function emitCabiSubBucketEvents(events, fr, tsUs) {
  let cabiCursor = tsUs;
  const uiMs = Math.max(0, Number(fr.uiCabiMs) || 0);
  const subMs = Math.max(0, Number(fr.cabiSubmitMs) || 0);
  const otherCabiMs = Math.max(0, (Number(fr.cabiMs) || 0) - uiMs - subMs);
  if (uiMs > 0.005) {
    const d = Math.round(uiMs * 1000);
    events.push({ ph: 'X', pid: PID_MAIN, tid: TID_CABI, cat: 'cabi', name: 'cabi:ui', ts: cabiCursor, dur: d, args: { frame: fr.f, uiCabiMs: uiMs } });
    cabiCursor += d;
  }
  if (otherCabiMs > 0.005) {
    const d = Math.round(otherCabiMs * 1000);
    events.push({ ph: 'X', pid: PID_MAIN, tid: TID_CABI, cat: 'cabi', name: 'cabi:kernelOther', ts: cabiCursor, dur: d, args: { frame: fr.f, otherCabiMs: round(otherCabiMs, 3) } });
    cabiCursor += d;
  }
  if (subMs > 0.005) {
    const d = Math.round(subMs * 1000);
    events.push({ ph: 'X', pid: PID_MAIN, tid: TID_CABI, cat: 'cabi', name: 'cabi:kernelSubmit', ts: cabiCursor, dur: d, args: { frame: fr.f, cabiSubmitMs: subMs } });
  }
  return { uiMs, subMs };
}

function resolveFrameRustSlice(fr, rust) {
  if (fr.rust) return fr.rust;
  if (!rust) return null;
  return {
    planMs: rust.planMsPerFrame,
    syncGpuMs: rust.syncGpuMsPerFrame,
    encodeOnlyMs: rust.encodeOnlyMsPerFrame,
    velloUiMs: rust.velloUiMsPerFrame,
    submitMs: rust.submitMsPerFrame,
    gpuWaitMs: rust.gpuWaitMsPerFrame,
    velloUiRasters: rust.completedFrames > 0 ? round((rust.velloUiRasters || 0) / rust.completedFrames, 2) : 0,
    inFlight: rust.inFlightEnd ?? 0,
    projectedAverage: true,
  };
}

function emitRustRenderFrameEvents(events, fr, r, rust, raw, occluded, tsUs) {
  if (!r) return;
  let rtCursor = tsUs;
  const pushStage = (name, ms, extra = {}) => {
    if (!ms || ms <= 0.001) return;
    const dur = Math.round(ms * 1000);
    events.push({
      ph: 'X',
      pid: PID_RENDER,
      tid: TID_RENDER,
      cat: 'rust-render',
      name,
      ts: rtCursor,
      dur,
      args: { frame: fr.f, ms: round(ms, 3), projectedAverage: Boolean(r.projectedAverage), ...extra },
    });
    rtCursor += dur;
  };
  pushStage('plan', r.planMs);
  pushStage('syncGpu', r.syncGpuMs);
  pushStage('encode', r.encodeOnlyMs, {
    passes: rust?.lastPassCount ?? 0,
    draws: rust?.lastDrawCount ?? 0,
    occluded,
  });
  pushStage('velloUi', r.velloUiMs, { velloUiRasters: r.velloUiRasters });
  pushStage('queue.submit', r.submitMs);
  pushStage('gpuWait (poll)', r.gpuWaitMs);
  if (occluded) {
    events.push({
      ph: 'i',
      s: 't',
      pid: PID_RENDER,
      tid: TID_RENDER,
      cat: 'warning',
      name: 'OCCLUDED (presents=0)',
      ts: rtCursor,
      args: { surfaceFormat: raw?.surfaceFormat },
    });
  }
}

/**
 * Convert a parsed capture record into Chrome Trace Event Format (`timeline.trace.json`)
 * compatible with Perfetto v59.1 (`perfetto_view.mjs`).
 */
export function buildNativePerfettoTrace(record) {
  const b = record.breakdown || {};
  const rust = b.rustThread || null;
  const raw = b.rustStatsEndRaw || null;
  const events = [
    { ph: 'M', pid: PID_MAIN, tid: 0, name: 'process_name', args: { name: 'V8 Native Host (JS / C-ABI)' } },
    { ph: 'M', pid: PID_MAIN, tid: TID_MAIN, name: 'thread_name', args: { name: 'Main Thread (Event Loop / rAF / Game JS)' } },
    { ph: 'M', pid: PID_MAIN, tid: TID_CABI, name: 'thread_name', args: { name: 'Main Thread C-ABI Sub-buckets' } },
    { ph: 'M', pid: PID_RENDER, tid: 0, name: 'process_name', args: { name: 'Rust Render Thread (kernel-wgpu)' } },
    { ph: 'M', pid: PID_RENDER, tid: TID_RENDER, name: 'thread_name', args: { name: `GPU Submit / Execute (${raw?.backendName || 'wgpu'})` } },
  ];

  const hasExactTimeline = Array.isArray(b.timelineFrames) && b.timelineFrames.length > 0;
  const frames = hasExactTimeline ? b.timelineFrames : synthesizeLegacyTimelineFrames(b);
  const frameIntervals = [];
  let maxEndMs = 0;
  const occluded = raw?.surfaceFormat != null && (rust?.presents ?? raw?.surfacePresents ?? 0) === 0;

  for (const fr of frames) {
    const startMs = Number(fr.startMs) || 0;
    const activeMs = Math.max(0.001, Number(fr.activeMs) || 0);
    const sleepMs = Math.max(0, Number(fr.sleepMs) || 0);
    const tsUs = Math.round(startMs * 1000);
    const activeUs = Math.round(activeMs * 1000);
    const sleepUs = Math.round(sleepMs * 1000);

    emitMainThreadFrameEvents(events, fr, b, tsUs, activeMs, sleepMs, activeUs, sleepUs);
    const { uiMs, subMs } = emitCabiSubBucketEvents(events, fr, tsUs);
    const r = resolveFrameRustSlice(fr, rust);
    emitRustRenderFrameEvents(events, fr, r, rust, raw, occluded, tsUs);

    events.push(
      { ph: 'C', pid: PID_MAIN, name: 'activeTickMs', ts: tsUs, args: { ms: activeMs } },
      { ph: 'C', pid: PID_MAIN, name: 'sleepWaitMs', ts: tsUs, args: { ms: sleepMs } },
      { ph: 'C', pid: PID_MAIN, name: 'cabiSubmitMs', ts: tsUs, args: { ms: subMs } },
      { ph: 'C', pid: PID_MAIN, name: 'uiCabiMs', ts: tsUs, args: { ms: uiMs } },
    );
    if (r) {
      events.push({
        ph: 'C',
        pid: PID_RENDER,
        name: 'inFlightFrames',
        ts: tsUs,
        args: { count: r.inFlight ?? 0 },
      });
    }

    const endMs = startMs + activeMs + sleepMs;
    if (endMs > maxEndMs) maxEndMs = endMs;
    frameIntervals.push({ id: fr.f, startMs: round(startMs, 3), endMs: round(endMs, 3) });
  }

  return {
    trace: { displayTimeUnit: 'ms', traceEvents: events },
    startMs: 0,
    endMs: round(maxEndMs, 3),
    frames: frameIntervals,
    hasExactTimeline,
    hasPerFrameRustStats: frames.some((f) => Boolean(f.rust)),
  };
}

function buildMainThreadStages(b, layers) {
  return [
    { stage: 'sleepWait (P50)', group: 'main-thread', msPerFrame: b.sleepWait?.p50Ms ?? 0 },
    { stage: 'gameJs (excl render)', group: 'main-thread', msPerFrame: layers.gameJsExclRenderMs ?? 0 },
    { stage: 'threeDirectJs', group: 'main-thread', msPerFrame: layers.threeDirectJsOnlyMs ?? 0 },
    { stage: 'cabiKernelSubmit', group: 'main-thread', msPerFrame: layers.cabiKernelSubmitMs ?? 0 },
    { stage: 'cabiKernelOther', group: 'main-thread', msPerFrame: layers.cabiKernelOtherMs ?? 0 },
    { stage: 'cabiUi', group: 'main-thread', msPerFrame: layers.cabiUiMs ?? 0 },
  ];
}

function buildRustThreadStages(rust) {
  if (!rust) return [];
  return [
    { stage: 'plan', group: 'rust-render-thread', msPerFrame: rust.planMsPerFrame ?? 0 },
    { stage: 'syncGpu', group: 'rust-render-thread', msPerFrame: rust.syncGpuMsPerFrame ?? 0 },
    { stage: 'encodeOnly', group: 'rust-render-thread', msPerFrame: rust.encodeOnlyMsPerFrame ?? 0 },
    { stage: 'velloUi', group: 'rust-render-thread', msPerFrame: rust.velloUiMsPerFrame ?? 0 },
    { stage: 'queue.submit', group: 'rust-render-thread', msPerFrame: rust.submitMsPerFrame ?? 0 },
    { stage: 'gpuWait', group: 'rust-render-thread', msPerFrame: rust.gpuWaitMsPerFrame ?? 0 },
  ];
}

function buildSummaryMetadata(record, raw, options) {
  return {
    schemaVersion: 1,
    kind: 'native-v8-timeline-summary',
    name: options.name || record.caseTag,
    scene: record.scene || record.passSummary?.scene || null,
    sourceSha256: options.sourceSha256 || null,
    adapter: raw?.adapterName || null,
    backend: raw?.backendName || null,
    surfaceFormat: raw?.surfaceFormat ?? null,
  };
}

/**
 * Build machine-queryable summary JSON compatible with `render_metric_report.mjs`.
 */
export function buildNativeSummary(record, options = {}) {
  const b = record.breakdown || {};
  const layers = b.layersMsPerFrame || {};
  const rust = b.rustThread || null;
  const raw = b.rustStatsEndRaw || null;

  return {
    ...buildSummaryMetadata(record, raw, options),
    zeroSleepAblation: Boolean(b.zeroSleepAblation),
    framesCaptured: b.frames ?? 0,
    wallInterval: b.wallInterval || null,
    activeTick: b.activeTick || null,
    sleepWait: b.sleepWait || null,
    passSummary: record.passSummary || null,
    stages: buildMainThreadStages(b, layers),
    rustStages: buildRustThreadStages(rust),
    rustThread: rust,
    topCabiFns: b.topCabiFns || [],
    topSpikes: b.topSpikes || [],
    footprints: record.footprints || [],
    diagnostics: diagnoseNativeV8Capture(record),
    frames: (b.timelineFrames || []).map((f) => ({
      frame: f.f,
      startMs: f.startMs,
      activeMs: f.activeMs,
      sleepMs: f.sleepMs,
      rafMs: f.rafMs,
      renderMs: f.renderMs,
      cabiSubmitMs: f.cabiSubmitMs,
      uiCabiMs: f.uiCabiMs,
    })),
  };
}

/**
 * Compare baseline vs candidate native V8 captures on matched metrics.
 */
export function compareNativeCaptures(baseRec, candRec) {
  const bA = baseRec.breakdown || {};
  const bB = candRec.breakdown || {};
  const rA = bA.rustThread || {};
  const rB = bB.rustThread || {};

  const metricRow = (metric, unit, a, b) => {
    const numA = typeof a === 'number' && Number.isFinite(a) ? a : null;
    const numB = typeof b === 'number' && Number.isFinite(b) ? b : null;
    const delta = numA !== null && numB !== null ? round(numB - numA, 3) : null;
    const pctChange = numA !== null && numB !== null && numA !== 0 ? round(((numB - numA) / numA) * 100, 1) : null;
    return { metric, unit, baseline: numA, candidate: numB, delta, pctChange };
  };

  const rows = [
    metricRow('wall.meanMs', 'ms', bA.wallInterval?.meanMs, bB.wallInterval?.meanMs),
    metricRow('wall.p50Ms', 'ms', bA.wallInterval?.p50Ms, bB.wallInterval?.p50Ms),
    metricRow('wall.p95Ms', 'ms', bA.wallInterval?.p95Ms, bB.wallInterval?.p95Ms),
    metricRow('activeTick.p50Ms', 'ms', bA.activeTick?.p50Ms, bB.activeTick?.p50Ms),
    metricRow('sleepWait.p50Ms', 'ms', bA.sleepWait?.p50Ms, bB.sleepWait?.p50Ms),
    metricRow('rust.encodeSubmitMs', 'ms', rA.encodeSubmitMsPerFrame, rB.encodeSubmitMsPerFrame),
    metricRow('rust.syncGpuMs', 'ms', rA.syncGpuMsPerFrame, rB.syncGpuMsPerFrame),
    metricRow('rust.encodeOnlyMs', 'ms', rA.encodeOnlyMsPerFrame, rB.encodeOnlyMsPerFrame),
    metricRow('rust.velloUiMs', 'ms', rA.velloUiMsPerFrame, rB.velloUiMsPerFrame),
    metricRow('rust.submitMs', 'ms', rA.submitMsPerFrame, rB.submitMsPerFrame),
    metricRow('rust.gpuWaitMs', 'ms', rA.gpuWaitMsPerFrame, rB.gpuWaitMsPerFrame),
    metricRow('rust.velloUiRasters', 'count', rA.velloUiRasters, rB.velloUiRasters),
  ];

  const fpA = baseRec.footprints?.[baseRec.footprints.length - 1] ?? null;
  const fpB = candRec.footprints?.[candRec.footprints.length - 1] ?? null;
  if (fpA || fpB) {
    rows.push(
      metricRow('footprint.totalMb', 'MB', fpA?.totalMb, fpB?.totalMb),
      metricRow('footprint.ioAcceleratorMb', 'MB', fpA?.ioAcceleratorMb, fpB?.ioAcceleratorMb),
      metricRow('footprint.ioAcceleratorRegions', 'count', fpA?.ioAcceleratorRegions, fpB?.ioAcceleratorRegions),
    );
  }

  return {
    schemaVersion: 1,
    kind: 'native-v8-compare',
    baseline: { caseTag: baseRec.caseTag, scene: baseRec.scene, diagnostics: diagnoseNativeV8Capture(baseRec) },
    candidate: { caseTag: candRec.caseTag, scene: candRec.scene, diagnostics: diagnoseNativeV8Capture(candRec) },
    rows,
  };
}

function parseCliArgs(argv) {
  const pos = [];
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq !== -1) {
        opts[a.slice(2, eq)] = a.slice(eq + 1);
      } else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
        opts[a.slice(2)] = argv[++i];
      } else {
        opts[a.slice(2)] = true;
      }
    } else {
      pos.push(a);
    }
  }
  return { pos, opts };
}

function selectCase(cases, tag, sourcePath) {
  if (!cases.length) throw Error(`No FRAME_BREAKDOWN_JSON entries found in ${sourcePath}`);
  if (!tag) return cases[0];
  const exact = cases.find((c) => c.caseTag === tag);
  if (!exact) {
    const available = cases.map((c) => c.caseTag).join(', ');
    throw Error(`Case '${tag}' not found in ${sourcePath}. Available: ${available}`);
  }
  return exact;
}

async function cmdReport(inputPath, opts) {
  const outDir = resolve(opts['out-dir'] || '.');
  const rawBytes = await readFile(inputPath);
  const sourceSha256 = createHash('sha256').update(rawBytes).digest('hex');
  const cases = parseNativeV8Log(rawBytes.toString('utf8'), basename(inputPath));
  const record = selectCase(cases, opts.case, inputPath);
  const name = opts.name || record.caseTag;

  const built = buildNativePerfettoTrace(record);
  const summary = buildNativeSummary(record, { name, sourceSha256 });
  const html = perfettoHtml(
    {
      title: `Native V8 Timeline · ${name}`,
      identity: {
        name,
        scene: summary.scene,
        adapter: summary.adapter,
        backend: summary.backend,
        surfaceFormat: summary.surfaceFormat,
        sourcePath: resolve(inputPath),
        sourceSha256,
      },
      captureScope: {
        framesCaptured: summary.framesCaptured,
        zeroSleepAblation: summary.zeroSleepAblation,
        hasExactTimeline: built.hasExactTimeline,
        hasPerFrameRustStats: built.hasPerFrameRustStats,
        diagnostics: summary.diagnostics.map((d) => `${d.severity.toUpperCase()}: ${d.code}`),
      },
      startMs: built.startMs,
      endMs: built.endMs,
      fromMs: built.startMs,
      toMs: Math.min(built.endMs, built.startMs + 250),
      frames: built.frames.slice(0, 200),
      interpretation: built.hasExactTimeline
        ? 'Main-thread spans are exact per-frame measurements; Rust render-thread bars are per-frame when --probe-per-frame-stats=1 else run averages.'
        : 'Legacy log without per-frame timelineFrames: synthesized steady frames interleaved with exact recorded topSpikes.',
      links: [
        ['timeline.trace.json', 'Download Perfetto trace'],
        ['summary.json', 'Machine-readable summary JSON'],
      ],
      hint: 'Native V8 Host + kernel-wgpu timeline.',
    },
    built.trace,
    opts['perfetto-ui'] ? { ui: opts['perfetto-ui'] } : {},
  );

  await mkdir(outDir, { recursive: true });
  await Promise.all([
    writeFile(join(outDir, 'timeline.trace.json'), JSON.stringify(built.trace)),
    writeFile(join(outDir, 'timeline.html'), html),
    writeFile(join(outDir, 'summary.json'), JSON.stringify(summary, null, 2) + '\n'),
  ]);

  console.log(
    JSON.stringify(
      {
        outDir,
        caseTag: record.caseTag,
        availableCases: cases.map((c) => c.caseTag),
        files: ['timeline.trace.json', 'timeline.html', 'summary.json'],
        wallInterval: summary.wallInterval,
        rustThread: summary.rustThread,
        diagnostics: summary.diagnostics,
      },
      null,
      2,
    ),
  );
}

async function cmdCompare(pathA, pathB, opts) {
  const outDir = resolve(opts['out-dir'] || '.');
  const casesA = parseNativeV8Log(await readFile(pathA, 'utf8'), basename(pathA));
  const casesB = parseNativeV8Log(await readFile(pathB, 'utf8'), basename(pathB));
  const recA = selectCase(casesA, opts['case-a'], pathA);
  const recB = selectCase(casesB, opts['case-b'], pathB);
  const diff = compareNativeCaptures(recA, recB);

  await mkdir(outDir, { recursive: true });
  const outPath = join(outDir, 'compare.json');
  await writeFile(outPath, JSON.stringify(diff, null, 2) + '\n');
  console.log(JSON.stringify({ outPath, ...diff }, null, 2));
}

async function cmdServe(reportDir, opts) {
  const port = opts.port !== undefined ? Number(opts.port) : 0;
  const { url } = await serveReport(reportDir, { port, entry: 'timeline.html', files: REPORT_FILES });
  console.log(`Serving native V8 timeline at ${url}`);
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const { pos, opts } = parseCliArgs(process.argv.slice(2));
  const cmd = pos[0];
  try {
    if (cmd === 'report' && pos[1]) {
      await cmdReport(pos[1], opts);
    } else if (cmd === 'compare' && pos[1] && pos[2]) {
      await cmdCompare(pos[1], pos[2], opts);
    } else if (cmd === 'serve' && pos[1]) {
      await cmdServe(pos[1], opts);
    } else {
      console.error(
        'Usage:\n' +
          '  node native_v8_trace.mjs report <input.log|json> --out-dir <dir> [--case <tag>] [--name <label>]\n' +
          '  node native_v8_trace.mjs compare <baseline> <candidate> --out-dir <dir> [--case-a <tag>] [--case-b <tag>]\n' +
          '  node native_v8_trace.mjs serve <report-dir> [--port <n>]',
      );
      process.exit(1);
    }
  } catch (err) {
    console.error(err?.message || err);
    process.exit(1);
  }
}
