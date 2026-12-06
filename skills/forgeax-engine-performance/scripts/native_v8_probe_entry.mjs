// Zero-repo-edit instrumentation entry wrapper for ForgeaX native V8 hosts.
// Wraps globalThis.__forgeaxNative C-ABI calls, globalThis.requestAnimationFrame,
// renderer.render, setTimeout(cb, 1|0) sleep/wake boundaries, and kernelStatsJson
// render-thread sub-phase counters, then emits FRAME_BREAKDOWN_JSON for
// native_v8_trace.mjs (Perfetto timeline + metric report).
//
// CLI flags (passed after `--` to forgeax-v8-host):
//   --probe-entry=<path>          Target entry module to import (default: ./v8-native.mjs)
//   --warmup=<N>                  Warmup frames before measuring (default: 30)
//   --probe-zero-sleep=1          Controlled ablation: convert setTimeout(cb, 1) -> 0
//   --probe-per-frame-stats=1     Poll kernelStatsJson each frame for exact render-thread bars
//   --probe-trace-limit=<N>       Max per-frame timeline records retained (default: 600)
//   --probe-out=<path>            Optional path written via ioWriteDataAtomic

const g = globalThis;
const host = g.__forgeaxHost;
const native = g.__forgeaxNative;

let phase = 'boot'; // boot -> warmup -> measure -> done
let warmupLeft = 30;
let measuring = false;
let kernelHandle = null;
let rawGetThreadStats = null;
let rawWriteDataAtomic = null;
let zeroSleepAblation = false;
let perFrameStats = false;
let traceLimit = 600;
let entryTarget = './v8-native.mjs';
let probeOutPath = '';

try {
  const args = host?.args || [];
  for (let i = 0; i < args.length; i++) {
    const a = String(args[i]);
    if (a.startsWith('--warmup=')) warmupLeft = Math.max(1, Number(a.slice(9)) || 30);
    else if (a === '--warmup' && i + 1 < args.length) warmupLeft = Math.max(1, Number(args[i + 1]) || 30);
    else if (a === '--probe-zero-sleep=1' || a === '--profile-zero-sleep=1') zeroSleepAblation = true;
    else if (a === '--probe-per-frame-stats=1') perFrameStats = true;
    else if (a.startsWith('--probe-trace-limit=')) traceLimit = Math.max(0, Number(a.slice(20)) || 600);
    else if (a.startsWith('--probe-entry=')) entryTarget = a.slice(14) || './v8-native.mjs';
    else if (a.startsWith('--probe-out=')) probeOutPath = a.slice(12);
  }
} catch {}

let tMeasureStart = 0;
let statsStart = null;
let prevFrameStats = null;
let frameCount = 0;
let activeTickMsSum = 0;
let sleepMsSum = 0;
const activeTickSamples = [];
const sleepSamples = [];
const wallSamples = [];
const frameRecords = [];
const timelineFrames = [];
let curFrameRafMs = 0;
let curFrameRenderMs = 0;
let curFrameCabiMs = 0;
let curFrameCabiSubmitMs = 0;
let curFrameUiMs = 0;
let lastWakeMs = 0;
let lastFrameStartMs = 0;
let pendingFrameRecord = null;

let rendererHooked = false;
let inRenderDepth = 0;
let renderWallMsSum = 0;
let renderCabiMsSum = 0;
let renderCallCount = 0;
let lastCounts = null;

let inRafDepth = 0;
let rafWallMsSum = 0;
let rafCabiMsSum = 0;
let rafCallCount = 0;
let outsideRafCabiMsSum = 0;

const fnMs = Object.create(null);
const fnCalls = Object.create(null);
let wrappedNativeCount = 0;

function tryCaptureKernelHandle(key, args, ret) {
  if (kernelHandle !== null) return;
  if (/^kernelCreate/i.test(key) && ret != null) {
    if (typeof ret === 'number' || typeof ret === 'bigint') {
      kernelHandle = ret;
    } else if (typeof ret === 'object' && ret.handle != null) {
      kernelHandle = ret.handle;
    }
    return;
  }
  if (
    /^kernel(StatsJson|GetThreadStats|Submit|CreatePass|Ensure|Destroy|Trim|Present|Poll|Flush|Resize|Set|Update|Upload)/i.test(
      key,
    ) &&
    args.length > 0 &&
    args[0] != null
  ) {
    if (typeof args[0] === 'number' || typeof args[0] === 'bigint') {
      kernelHandle = args[0];
    }
  }
}

function wrapObjectFns(obj, prefix) {
  if (!obj || typeof obj !== 'object') return 0;
  let count = 0;
  for (const key of Object.getOwnPropertyNames(obj)) {
    let orig;
    try {
      orig = obj[key];
    } catch {
      continue;
    }
    if (typeof orig !== 'function') continue;
    if (key === 'kernelStatsJson' || key === 'kernelGetThreadStatsJson') {
      rawGetThreadStats = orig.bind(obj);
    }
    if (key === 'ioWriteDataAtomic') {
      rawWriteDataAtomic = orig.bind(obj);
    }
    const label = prefix ? `${prefix}.${key}` : key;
    const isSubmit = /^kernel(Submit|Cull|Flush|Wait|Poll|Present|Readback)/i.test(key);
    const isUi = /^(ui|blitz|canvas2d|dom|layout|vello)/i.test(key);
    const wrapped = function (...args) {
      if (!measuring) {
        const ret = orig.apply(this, args);
        tryCaptureKernelHandle(key, args, ret);
        return ret;
      }
      const t0 = performance.now();
      const ret = orig.apply(this, args);
      const dt = performance.now() - t0;
      tryCaptureKernelHandle(key, args, ret);
      fnMs[label] = (fnMs[label] || 0) + dt;
      fnCalls[label] = (fnCalls[label] || 0) + 1;
      curFrameCabiMs += dt;
      if (isSubmit) curFrameCabiSubmitMs += dt;
      if (isUi) curFrameUiMs += dt;
      if (inRenderDepth > 0) renderCabiMsSum += dt;
      if (inRafDepth > 0) rafCabiMsSum += dt;
      else outsideRafCabiMsSum += dt;
      return ret;
    };
    try {
      obj[key] = wrapped;
      count++;
    } catch {
      try {
        Object.defineProperty(obj, key, { value: wrapped, writable: true, configurable: true, enumerable: true });
        count++;
      } catch {}
    }
  }
  return count;
}

wrappedNativeCount = wrapObjectFns(native, '');
wrapObjectFns(host, 'host');

// Intercept globalThis.requestAnimationFrame before target entry assigns it.
function wrapRafImpl(impl) {
  if (typeof impl !== 'function') return impl;
  return function wrappedRequestAnimationFrame(cb) {
    if (typeof cb !== 'function') return impl.call(this, cb);
    return impl.call(this, function (ts) {
      if (!measuring) return cb(ts);
      const t0 = performance.now();
      inRafDepth++;
      try {
        return cb(ts);
      } finally {
        inRafDepth--;
        const dt = performance.now() - t0;
        rafWallMsSum += dt;
        curFrameRafMs += dt;
        rafCallCount++;
      }
    });
  };
}
try {
  let storedRaf = wrapRafImpl(g.requestAnimationFrame);
  Object.defineProperty(g, 'requestAnimationFrame', {
    configurable: true,
    enumerable: true,
    get() {
      return storedRaf;
    },
    set(v) {
      storedRaf = wrapRafImpl(v);
    },
  });
} catch {}

function tryHookView() {
  const win = g.window || g;
  const view = win?.__view;
  const renderer = view?.renderer || g.__FORGEAX_ACTIVE_RENDERER__ || null;
  if (!rendererHooked && renderer && typeof renderer.render === 'function') {
    rendererHooked = true;
    const origRender = renderer.render.bind(renderer);
    renderer.render = function (...args) {
      if (!measuring) return origRender(...args);
      const t0 = performance.now();
      inRenderDepth++;
      try {
        return origRender(...args);
      } finally {
        inRenderDepth--;
        const dt = performance.now() - t0;
        renderWallMsSum += dt;
        curFrameRenderMs += dt;
        renderCallCount++;
        try {
          const dh = renderer.directHost;
          if (dh && typeof dh.lastFrameCounts === 'function') lastCounts = dh.lastFrameCounts();
        } catch {}
      }
    };
  }
}

function readThreadStats() {
  if (!rawGetThreadStats || kernelHandle === null) return null;
  try {
    const raw = rawGetThreadStats(kernelHandle);
    return typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch {
    return null;
  }
}

function round(v, digits = 3) {
  const f = 10 ** digits;
  return Math.round(v * f) / f;
}

function pct(arr, p) {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  return round(s[Math.min(s.length - 1, Math.floor(s.length * p))], 2);
}

function mean(arr) {
  if (!arr.length) return 0;
  return round(arr.reduce((a, b) => a + b, 0) / arr.length, 2);
}

function readStatNum(stats, camel, snake) {
  if (stats[camel] !== undefined && stats[camel] !== null) return stats[camel];
  if (snake && stats[snake] !== undefined && stats[snake] !== null) return stats[snake];
  return 0;
}

function statDelta(start, end, camel, snake) {
  return readStatNum(end, camel, snake) - readStatNum(start, camel, snake);
}

function readGpuCounts(end) {
  return {
    meshes: readStatNum(end, 'gpuMeshCount'),
    textures: readStatNum(end, 'gpuTextureCount'),
    materials: readStatNum(end, 'gpuMaterialCount'),
    poolTextures: readStatNum(end, 'gpuPoolTextureCount'),
    frameBgCacheLen: readStatNum(end, 'frameBgCacheLen'),
  };
}

function diffRustStats(start, end) {
  if (!start || !end) return null;
  const dComp = Math.max(1, statDelta(start, end, 'completedFrames', 'completed_frames'));
  const perFrameMs = (camel, snake) => round(statDelta(start, end, camel, snake) / dComp / 1000, 3);
  return {
    completedFrames: dComp,
    presents: statDelta(start, end, 'surfacePresents', 'surface_presents'),
    planMsPerFrame: perFrameMs('totalPlanUs', 'total_plan_us'),
    encodeSubmitMsPerFrame: perFrameMs('totalEncodeSubmitUs', 'total_encode_submit_us'),
    syncGpuMsPerFrame: perFrameMs('totalSyncGpuUs'),
    encodeOnlyMsPerFrame: perFrameMs('totalEncodeUs'),
    velloUiMsPerFrame: perFrameMs('totalVelloUiUs'),
    submitMsPerFrame: perFrameMs('totalSubmitUs'),
    gpuWaitMsPerFrame: perFrameMs('totalGpuWaitUs'),
    velloUiRasters: statDelta(start, end, 'velloUiRasterCount'),
    lastPassCount: readStatNum(end, 'lastPassCount'),
    lastDrawCount: readStatNum(end, 'lastDrawCount'),
    gpuCounts: readGpuCounts(end),
    dirtyRowsPerFrame: round(statDelta(start, end, 'dirtyRowsUploaded', 'dirty_rows_uploaded') / dComp, 1),
    dirtyRangeWritesPerFrame: round(statDelta(start, end, 'dirtyRangeWrites', 'dirty_range_writes') / dComp, 1),
    materialUploadsPerFrame: round(statDelta(start, end, 'materialUploads', 'material_uploads') / dComp, 2),
    inFlightEnd: readStatNum(end, 'inFlightFrames', 'in_flight_frames'),
  };
}

const origSetTimeout = g.setTimeout;
g.setTimeout = function (cb, delay, ...rest) {
  if (typeof cb === 'function' && (delay === 1 || delay === 0)) {
    const effectiveDelay = zeroSleepAblation && delay === 1 ? 0 : delay;
    const tSleepStart = performance.now();
    if (measuring && lastWakeMs > 0) {
      const activeDt = tSleepStart - lastWakeMs;
      activeTickMsSum += activeDt;
      activeTickSamples.push(activeDt);
      const rec = {
        f: frameCount,
        startMs: round(lastWakeMs - tMeasureStart, 3),
        activeMs: round(activeDt, 3),
        sleepMs: 0,
        rafMs: round(curFrameRafMs, 3),
        renderMs: round(curFrameRenderMs, 3),
        cabiMs: round(curFrameCabiMs, 3),
        cabiSubmitMs: round(curFrameCabiSubmitMs, 3),
        uiCabiMs: round(curFrameUiMs, 3),
      };
      if (perFrameStats) {
        const curStats = readThreadStats();
        if (prevFrameStats && curStats) {
          const d = diffRustStats(prevFrameStats, curStats);
          rec.rust = {
            planMs: d.planMsPerFrame,
            syncGpuMs: d.syncGpuMsPerFrame,
            encodeOnlyMs: d.encodeOnlyMsPerFrame,
            velloUiMs: d.velloUiMsPerFrame,
            submitMs: d.submitMsPerFrame,
            gpuWaitMs: d.gpuWaitMsPerFrame,
            velloUiRasters: d.velloUiRasters,
            inFlight: d.inFlightEnd,
          };
        }
        prevFrameStats = curStats;
      }
      frameRecords.push(rec);
      if (timelineFrames.length < traceLimit) timelineFrames.push(rec);
      pendingFrameRecord = rec;
      curFrameRafMs = 0;
      curFrameRenderMs = 0;
      curFrameCabiMs = 0;
      curFrameCabiSubmitMs = 0;
      curFrameUiMs = 0;
    }
    return origSetTimeout.call(
      this,
      function (...a) {
        const tWake = performance.now();
        if (phase === 'warmup') {
          tryHookView();
          if (--warmupLeft <= 0) {
            phase = 'measure';
            measuring = true;
            tMeasureStart = tWake;
            lastWakeMs = tWake;
            lastFrameStartMs = tWake;
            statsStart = readThreadStats();
            prevFrameStats = statsStart;
          }
        } else if (measuring) {
          tryHookView();
          const sleepDt = tWake - tSleepStart;
          sleepMsSum += sleepDt;
          sleepSamples.push(sleepDt);
          if (pendingFrameRecord) {
            pendingFrameRecord.sleepMs = round(sleepDt, 3);
            pendingFrameRecord = null;
          }
          if (lastFrameStartMs > 0) {
            wallSamples.push(tWake - lastFrameStartMs);
          }
          lastFrameStartMs = tWake;
          lastWakeMs = tWake;
          frameCount++;
        }
        return cb.apply(this, a);
      },
      effectiveDelay,
      ...rest,
    );
  }
  return origSetTimeout.call(this, cb, delay, ...rest);
};

const origLog = console.log.bind(console);
console.log = function (...args) {
  const msg = args.map((x) => String(x)).join(' ');
  if (phase === 'boot' && msg.includes('[v8-native] Scene ') && msg.includes(' loaded in ')) {
    phase = 'warmup';
    tryHookView();
  } else if (measuring && msg.includes('[v8-native] PASS ')) {
    measuring = false;
    phase = 'done';
    const tEnd = performance.now();
    const statsEnd = readThreadStats();
    const totalWallMs = tEnd - tMeasureStart;
    const n = Math.max(1, frameCount);

    let cabiKernelSubmitMs = 0;
    let cabiKernelOtherMs = 0;
    let cabiUiMs = 0;
    let cabiWindowMs = 0;
    let cabiOtherMs = 0;
    const topFns = [];
    for (const [k, ms] of Object.entries(fnMs)) {
      const c = fnCalls[k] || 0;
      topFns.push({
        fn: k,
        msPerFrame: round(ms / n, 3),
        callsPerFrame: round(c / n, 2),
        totalMs: round(ms, 1),
      });
      if (/^kernel(Submit|Cull|Flush|Wait|Poll|Present|Readback)/i.test(k)) cabiKernelSubmitMs += ms;
      else if (/^kernel/i.test(k)) cabiKernelOtherMs += ms;
      else if (/^(ui|blitz|canvas2d|dom|layout|vello)/i.test(k)) cabiUiMs += ms;
      else if (/^(window|input|event|poll)/i.test(k)) cabiWindowMs += ms;
      else cabiOtherMs += ms;
    }
    topFns.sort((a, b) => b.msPerFrame - a.msPerFrame);

    const report = {
      schemaVersion: 1,
      kind: 'native-v8-frame-breakdown',
      zeroSleepAblation,
      perFrameStats,
      wrappedNativeCount,
      kernelHandleCaptured: kernelHandle !== null,
      frames: frameCount,
      totalWallMs: round(totalWallMs, 1),
      wallInterval: { meanMs: mean(wallSamples), p50Ms: pct(wallSamples, 0.5), p95Ms: pct(wallSamples, 0.95) },
      activeTick: {
        meanMs: mean(activeTickSamples),
        p50Ms: pct(activeTickSamples, 0.5),
        p95Ms: pct(activeTickSamples, 0.95),
      },
      sleepWait: { meanMs: mean(sleepSamples), p50Ms: pct(sleepSamples, 0.5), p95Ms: pct(sleepSamples, 0.95) },
      layersMsPerFrame: {
        rafTotalMs: round(rafWallMsSum / n, 3),
        gameJsExclRenderMs: round((rafWallMsSum - renderWallMsSum) / n, 3),
        rendererRenderTotalMs: round(renderWallMsSum / n, 3),
        threeDirectJsOnlyMs: round((renderWallMsSum - renderCabiMsSum) / n, 3),
        cabiInsideRenderMs: round(renderCabiMsSum / n, 3),
        cabiInsideRafMs: round(rafCabiMsSum / n, 3),
        cabiOutsideRafMs: round(outsideRafCabiMsSum / n, 3),
        uiAndHostOverheadOutsideRafMs: round((activeTickMsSum - rafWallMsSum) / n, 3),
        cabiKernelSubmitMs: round(cabiKernelSubmitMs / n, 3),
        cabiKernelOtherMs: round(cabiKernelOtherMs / n, 3),
        cabiUiMs: round(cabiUiMs / n, 3),
        cabiWindowMs: round(cabiWindowMs / n, 3),
        cabiOtherMs: round(cabiOtherMs / n, 3),
      },
      renderCallsPerFrame: round(renderCallCount / n, 2),
      rafCallsPerFrame: round(rafCallCount / n, 2),
      lastFrameCounts: lastCounts,
      rustThread: diffRustStats(statsStart, statsEnd),
      rustStatsEndRaw: statsEnd,
      topSpikes: [...frameRecords].sort((a, b) => b.activeMs - a.activeMs).slice(0, 12),
      topCabiFns: topFns.slice(0, 15),
      timelineFrames,
    };

    const json = JSON.stringify(report);
    if (probeOutPath && rawWriteDataAtomic) {
      try {
        const bytes = new TextEncoder().encode(json);
        rawWriteDataAtomic(probeOutPath, bytes);
      } catch {}
    }
    origLog(...args);
    origLog('FRAME_BREAKDOWN_JSON=' + json);
    return;
  }
  return origLog(...args);
};

await import(entryTarget);
