// Repeatable full-scene geometry harness isolating correctness audit mode from
// zero-readback performance mode (2v2 A/A calibration, 6v6 3-round ABBA under
// matched quality, high-quality TAA+SSR reference, and moving-trajectory runs).

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import { extname, join, normalize, resolve } from 'node:path';
import { chromium } from 'playwright';
import { browserGpuLaunchOptions } from '../../ci/browser-executable.mjs';
import browserLaunch from '../../ci/browser-launch.json' with { type: 'json' };

export const PERCENTILE_ALGORITHM = 'nearest-rank-ceil:idx=ceil(q*N)-1';

export async function launchAlpineWebGpuBrowser() {
  const launchOpts = browserGpuLaunchOptions(browserLaunch, {
    ...process.env,
    FORGEAX_BROWSER_GPU: process.env.FORGEAX_BROWSER_GPU ?? 'native',
  });
  return chromium.launch({
    ...launchOpts,
    headless: true,
  });
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.jpg': 'image/jpeg',
  '.png': 'image/png',
  '.bin': 'application/octet-stream',
  '.clod': 'application/octet-stream',
  '.fxcr': 'application/octet-stream',
  '.fxcp': 'application/octet-stream',
  '.rgba': 'application/octet-stream',
  '.bytes': 'application/octet-stream',
};

export function computePercentiles(samples) {
  if (!Array.isArray(samples) || samples.length === 0) {
    return {
      algorithm: PERCENTILE_ALGORITHM,
      count: 0,
      min: 0,
      p50: 0,
      p95: 0,
      p99: 0,
      max: 0,
      mean: 0,
    };
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const pick = (q) => {
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
    return Number(sorted[idx].toFixed(4));
  };
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    algorithm: PERCENTILE_ALGORITHM,
    count: sorted.length,
    min: Number(sorted[0].toFixed(4)),
    p50: pick(0.5),
    p95: pick(0.95),
    p99: pick(0.99),
    max: Number(sorted[sorted.length - 1].toFixed(4)),
    mean: Number((sum / sorted.length).toFixed(4)),
  };
}

export function startStaticSiteServer(siteDir, serverOptions = {}) {
  const root = resolve(siteDir);
  const blockedPaths = new Set(serverOptions.blockedPaths ?? []);
  const requestLog = [];
  const server = createServer((req, res) => {
    const rawUrl = req.url ?? '/';
    const urlPath = decodeURIComponent(rawUrl.split('?')[0] || '/');
    const rel = normalize(urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '')).replace(
      /\\/g,
      '/',
    );
    if (rawUrl.includes('s02_fault=500')) {
      requestLog.push({
        method: req.method ?? 'GET',
        path: rel,
        rawUrl,
        status: 500,
        blocked: false,
        faultInjected: true,
        bytes: 0,
        timestampMs: Date.now(),
      });
      res.writeHead(500);
      res.end('Injected S02 HTTP 500 transfer fault');
      return;
    }
    if (blockedPaths.has(rel) || blockedPaths.has(`/${rel}`)) {
      requestLog.push({
        method: req.method ?? 'GET',
        path: rel,
        rawUrl,
        status: 404,
        blocked: true,
        bytes: 0,
        timestampMs: Date.now(),
      });
      res.writeHead(404);
      res.end('Blocked by physical asset disconnect policy');
      return;
    }
    const full = resolve(root, rel);
    if (!full.startsWith(root) || !existsSync(full) || statSync(full).isDirectory()) {
      requestLog.push({
        method: req.method ?? 'GET',
        path: rel,
        rawUrl,
        status: 404,
        blocked: false,
        bytes: 0,
        timestampMs: Date.now(),
      });
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    const payload = readFileSync(full);
    requestLog.push({
      method: req.method ?? 'GET',
      path: rel,
      rawUrl,
      status: 200,
      blocked: false,
      bytes: payload.byteLength,
      timestampMs: Date.now(),
    });
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[extname(full)] ?? 'application/octet-stream',
      'Cache-Control': 'no-store',
    });
    res.end(payload);
  });
  return new Promise((resolveServer, rejectServer) => {
    server.once('error', rejectServer);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolveServer({
        url: `http://127.0.0.1:${port}`,
        requestLog,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

export function buildBenchmarkSchedule(protocol, qualityPreset = 'matched-fxaa') {
  if (protocol === 'abba') {
    return [
      { label: 'R1-A', group: 'A', round: 1, slotInRound: 1, vb: false, qualityPreset },
      { label: 'R1-B', group: 'B', round: 1, slotInRound: 2, vb: true, qualityPreset },
      { label: 'R1-B2', group: 'B', round: 1, slotInRound: 3, vb: true, qualityPreset },
      { label: 'R1-A2', group: 'A', round: 1, slotInRound: 4, vb: false, qualityPreset },
      { label: 'R2-A', group: 'A', round: 2, slotInRound: 1, vb: false, qualityPreset },
      { label: 'R2-B', group: 'B', round: 2, slotInRound: 2, vb: true, qualityPreset },
      { label: 'R2-B2', group: 'B', round: 2, slotInRound: 3, vb: true, qualityPreset },
      { label: 'R2-A2', group: 'A', round: 2, slotInRound: 4, vb: false, qualityPreset },
      { label: 'R3-A', group: 'A', round: 3, slotInRound: 1, vb: false, qualityPreset },
      { label: 'R3-B', group: 'B', round: 3, slotInRound: 2, vb: true, qualityPreset },
      { label: 'R3-B2', group: 'B', round: 3, slotInRound: 3, vb: true, qualityPreset },
      { label: 'R3-A2', group: 'A', round: 3, slotInRound: 4, vb: false, qualityPreset },
    ];
  }
  if (protocol === 'aa') {
    return [
      { label: 'AA-R1-A', group: 'A', round: 1, slotInRound: 1, vb: false, qualityPreset },
      { label: 'AA-R1-B', group: 'B', round: 1, slotInRound: 2, vb: false, qualityPreset },
      { label: 'AA-R2-B', group: 'B', round: 2, slotInRound: 1, vb: false, qualityPreset },
      { label: 'AA-R2-A', group: 'A', round: 2, slotInRound: 2, vb: false, qualityPreset },
    ];
  }
  throw new Error(`Unsupported benchmark protocol: ${String(protocol)}`);
}

export function partitionDisjointBenchmarkGroups(windows, protocol) {
  assert.ok(Array.isArray(windows) && windows.length > 0, 'windows must be a non-empty array');
  const groupA = [];
  const groupB = [];
  const seenLabels = new Set();
  for (const w of windows) {
    assert.ok(
      typeof w.label === 'string' && w.label.length > 0 && !seenLabels.has(w.label),
      `duplicate or missing window label: ${String(w?.label)}`,
    );
    seenLabels.add(w.label);
    assert.ok(
      Number.isInteger(w.round) && w.round >= 1,
      `window ${w.label} missing positive integer round (${String(w.round)})`,
    );
    if (w.group === 'A') {
      groupA.push(w);
    } else if (w.group === 'B') {
      groupB.push(w);
    } else {
      throw new Error(`window ${w.label} has invalid explicit group '${String(w.group)}'`);
    }
  }
  const labelsB = new Set(groupB.map((w) => w.label));
  const duplicated = groupA.filter((w) => labelsB.has(w.label)).map((w) => w.label);
  assert.equal(
    duplicated.length,
    0,
    `overlapping window group membership: ${duplicated.join(',')}`,
  );
  assert.equal(
    groupA.length + groupB.length,
    windows.length,
    'every window must belong to exactly one group',
  );
  if (protocol === 'aa') {
    assert.equal(groupA.length, 2, `A/A group A must have 2 windows, got ${groupA.length}`);
    assert.equal(groupB.length, 2, `A/A group B must have 2 windows, got ${groupB.length}`);
  } else if (protocol === 'abba') {
    assert.equal(groupA.length, 6, `ABBA group A must have 6 windows, got ${groupA.length}`);
    assert.equal(groupB.length, 6, `ABBA group B must have 6 windows, got ${groupB.length}`);
  }
  return { groupA, groupB };
}

function appendWindowFrameViolationReasons(win, expected, reasons) {
  if (win.readbackOccurred) reasons.push('readback-contamination-in-performance-mode');
  if (win.resizeCount > 0) reasons.push('viewport-resized-during-window');
  if (win.width !== expected.width || win.height !== expected.height) {
    reasons.push(`resolution-mismatch:${win.width}x${win.height}`);
  }
  const doneCount = win.completedIntervals?.length ?? 0;
  if (doneCount < expected.frames) {
    reasons.push(`dropped-or-short-frames:${doneCount}<${expected.frames}`);
  }
  if ((win.unreadyPresentationFrames ?? 0) > 0) {
    reasons.push(`unready-presentation-frames:${win.unreadyPresentationFrames}`);
  }
  if ((win.failedCompletionFrames ?? 0) > 0) {
    reasons.push(`failed-completion-frames:${win.failedCompletionFrames}`);
  }
  if ((win.unexpectedFallbacks ?? 0) > 0) {
    reasons.push(`unexpected-overflow-fallbacks:${win.unexpectedFallbacks}`);
  }
}

function appendWindowConfigMismatchReasons(win, expected, reasons) {
  if ((win.pathMismatchFrames ?? 0) > 0) {
    reasons.push(`per-frame-path-mismatch:${win.pathMismatchFrames}`);
  }
  if ((win.qualityMismatchFrames ?? 0) > 0) {
    reasons.push(`per-frame-quality-mismatch:${win.qualityMismatchFrames}`);
  }
  if ((win.graphOrDeviceMismatchFrames ?? 0) > 0) {
    reasons.push(`per-frame-graph-or-device-change:${win.graphOrDeviceMismatchFrames}`);
  }
  if (win.actualVb !== expected.vb) {
    reasons.push(`heterogeneous-vb-path:${win.actualVb}!=${expected.vb}`);
  }
  if (
    expected.enabled !== undefined &&
    win.actualClusterLod !== undefined &&
    win.actualClusterLod !== expected.enabled
  ) {
    reasons.push(`cluster-lod-mismatch:${win.actualClusterLod}!=${expected.enabled}`);
  }
  if (expected.aa !== undefined && win.effectiveTemporalMode !== expected.aa) {
    reasons.push(`aa-mismatch:${win.effectiveTemporalMode}!=${expected.aa}`);
  }
  if (expected.ssr !== undefined && win.effectiveSsrStatus !== expected.ssr) {
    reasons.push(`ssr-mismatch:${win.effectiveSsrStatus}!=${expected.ssr}`);
  }
  if (expected.buildId !== undefined && win.buildId !== expected.buildId) {
    reasons.push(`build-id-mismatch:${win.buildId}!=${expected.buildId}`);
  }
}

export function validateWindowIntegrity(win, expected) {
  const reasons = [];
  appendWindowFrameViolationReasons(win, expected, reasons);
  appendWindowConfigMismatchReasons(win, expected, reasons);
  if (expected.executionThread && expected.executionThread !== win.executionThread)
    reasons.push('execution-thread-mismatch');
  if (expected.streamingMode && expected.streamingMode !== win.streamingMode)
    reasons.push('streaming-mode-mismatch');
  if (expected.streamingMode === 'live-streaming') {
    if (!(win.streamingStats?.gpuDispatchDelta > 0)) reasons.push('no-live-gpu-dispatch');
    if (win.streamingStats?.withinGpuBudget !== true) reasons.push('unverified-geometry-budget');
  } else if (expected.streamingMode && win.streamingStats?.gpuDispatchDelta > 0) {
    reasons.push('unexpected-streaming-dispatch');
  }
  return { valid: reasons.length === 0, invalidReasons: reasons };
}

async function runBrowserWindow(page, spec) {
  return page.evaluate(async (cfg) => {
    const app = window.alpine;
    if (!app?.ready) throw new Error('Alpine stage not ready');
    let resizeEvents = 0;
    const onResize = () => {
      resizeEvents += 1;
    };
    window.addEventListener('resize', onResize);
    try {
      const res = await app.benchWindow({
        t: cfg.t,
        vb: cfg.vb,
        px: cfg.px,
        enabled: cfg.enabled,
        warmup: cfg.warmup,
        frames: cfg.frames + 1,
        maxInFlight: 2,
        qualityPreset: cfg.qualityPreset,
        ...(cfg.trajectory !== undefined ? { trajectory: cfg.trajectory } : {}),
        ...(cfg.streamingControl !== undefined ? { streamingControl: cfg.streamingControl } : {}),
        ...(cfg.streamingSyncReadback !== undefined
          ? { streamingSyncReadback: cfg.streamingSyncReadback }
          : {}),
        ...(cfg.injectMiddleFrameFault !== undefined
          ? { injectMiddleFrameFault: cfg.injectMiddleFrameFault }
          : {}),
      });
      return {
        label: cfg.label,
        group: cfg.group,
        round: cfg.round,
        slotInRound: cfg.slotInRound,
        ...res,
        resizeCount: res.resizeCount + resizeEvents,
      };
    } finally {
      window.removeEventListener('resize', onResize);
    }
  }, spec);
}

function summarizeWindow(raw, expected) {
  const integrity = validateWindowIntegrity(raw, expected);
  const audits = Array.isArray(raw.frameAudits) ? raw.frameAudits : [];
  const failedFrameAudits = audits.filter(
    (a) =>
      a.presentation !== 'ready' ||
      !a.completedOk ||
      a.overflowFallbacks > 0 ||
      a.activeVb !== expected.vb ||
      (expected.aa !== undefined && a.temporalMode !== expected.aa) ||
      (expected.ssr !== undefined && a.ssrStatus !== expected.ssr),
  );
  return {
    label: raw.label,
    group: raw.group,
    round: raw.round,
    slotInRound: raw.slotInRound,
    valid: integrity.valid,
    invalidReasons: integrity.invalidReasons,
    buildId: raw.buildId,
    qualityPreset: raw.qualityPreset,
    effectiveTemporalMode: raw.effectiveTemporalMode,
    effectiveSsrStatus: raw.effectiveSsrStatus,
    resolution: [raw.width, raw.height],
    actualVb: raw.actualVb,
    actualClusterLod: raw.actualClusterLod,
    executionThread: raw.executionThread ?? 'main',
    streamingMode: raw.streamingMode ?? 'unknown',
    streamingStats: raw.streamingStats ?? null,
    perFrameAuditSummary: {
      auditedFrames: audits.length,
      firstFrameId: audits[0]?.frameId ?? null,
      lastFrameId: audits[audits.length - 1]?.frameId ?? null,
      unreadyPresentationFrames: raw.unreadyPresentationFrames ?? 0,
      failedCompletionFrames: raw.failedCompletionFrames ?? 0,
      pathMismatchFrames: raw.pathMismatchFrames ?? 0,
      qualityMismatchFrames: raw.qualityMismatchFrames ?? 0,
      graphOrDeviceMismatchFrames: raw.graphOrDeviceMismatchFrames ?? 0,
      unexpectedFallbacks: raw.unexpectedFallbacks ?? 0,
      failedFrameAudits,
    },
    metrics: {
      frameCompletionIntervalMs: computePercentiles(raw.completedIntervals),
      cpuMainSubmitMs:
        raw.executionThread === 'worker'
          ? { supported: false, reason: 'submission-owned-by-worker' }
          : computePercentiles(raw.cpuSubmitMs),
      streamingStepMs: computePercentiles(raw.streamingStepMs ?? []),
      readbackStallMs: computePercentiles(raw.readbackStallMs ?? []),
      cpuWorkerMs:
        raw.executionThread === 'worker'
          ? { supported: true, ...computePercentiles(raw.cpuSubmitMs) }
          : { supported: false, reason: 'single-thread-main-world-submission' },
      mainThreadRafMs:
        Array.isArray(raw.mainThreadRafIntervalsMs) && raw.mainThreadRafIntervalsMs.length > 0
          ? computePercentiles(raw.mainThreadRafIntervalsMs)
          : null,
      gpuTimestampMs: raw.gpuTimingSupported
        ? { supported: true }
        : { supported: false, reason: 'timestamp-query-not-enabled-in-performance-profile' },
      submissionQueueDepth: computePercentiles(raw.queueDepthSamples),
      heapAndGc: raw.heap,
    },
    rawIntervalsCount: raw.completedIntervals.length,
    rawFrameIntervalsMs: raw.completedIntervals,
    rawCpuSubmitMs: raw.cpuSubmitMs,
  };
}

function assembleBenchmarkResultPayload(ctx) {
  const { groupA, groupB } = partitionDisjointBenchmarkGroups(ctx.windows, ctx.protocol);
  const groupAP50s = groupA.map((w) => w.metrics.frameCompletionIntervalMs.p50);
  const groupBP50s = groupB.map((w) => w.metrics.frameCompletionIntervalMs.p50);
  const p50A = computePercentiles(groupAP50s).p50;
  const p50B = computePercentiles(groupBP50s).p50;
  const pooledA = computePercentiles(groupA.flatMap((w) => w.rawFrameIntervalsMs));
  const pooledB = computePercentiles(groupB.flatMap((w) => w.rawFrameIntervalsMs));
  const driftPct = p50A > 0 ? Number((((p50B - p50A) / p50A) * 100).toFixed(3)) : 0;
  const pooledDriftPct =
    pooledA.p50 > 0 ? Number((((pooledB.p50 - pooledA.p50) / pooledA.p50) * 100).toFixed(3)) : 0;
  return {
    schemaVersion: 'vg07-s06-bench-v3',
    percentileAlgorithm: PERCENTILE_ALGORITHM,
    mode: 'performance',
    protocol: ctx.protocol,
    qualityPreset: ctx.qualityPreset,
    workloadKind: ctx.trajectory !== undefined ? 'moving-trajectory' : 'fixed-pose',
    valid: ctx.allValid,
    invalidWindows: ctx.windows
      .filter((w) => !w.valid)
      .map((w) => ({ label: w.label, group: w.group, round: w.round, reasons: w.invalidReasons })),
    hostBoundary: {
      platform: process.platform,
      arch: process.arch,
      osRelease: os.release(),
      cpuModel: os.cpus()[0]?.model ?? 'unknown',
      cpuLogicalCores: os.cpus().length,
      totalMemoryBytes: os.totalmem(),
      browserHost: 'Playwright Headless Chromium WebGPU',
      gpuAdapter: ctx.gpuAdapterInfo,
      resolution: [ctx.width, ctx.height],
      scopeNote:
        'Local host calibration only; frame completion intervals measure end-to-end GPU queue completion cadence without substituting CPU submit or sync readback time.',
    },
    parameters: {
      t: ctx.t,
      ...(ctx.trajectory !== undefined ? { trajectory: ctx.trajectory } : {}),
      qualityPreset: ctx.qualityPreset,
      expectedTemporalMode: ctx.expectedAa,
      expectedSsrStatus: ctx.expectedSsr,
      buildId: ctx.buildId,
      width: ctx.width,
      height: ctx.height,
      warmupFramesPerWindow: ctx.warmup,
      measuredIntervalsPerWindow: ctx.frames,
      px: 1.5,
    },
    groupMembership: {
      groupALabels: groupA.map((w) => w.label),
      groupBLabels: groupB.map((w) => w.label),
      groupACount: groupA.length,
      groupBCount: groupB.length,
      disjointVerified: true,
    },
    calibrationSummary: {
      percentileAlgorithm: PERCENTILE_ALGORITHM,
      groupAWindowP50sMs: groupAP50s,
      groupBWindowP50sMs: groupBP50s,
      group1MedianP50Ms: p50A,
      group2MedianP50Ms: p50B,
      relativeDriftPercent: driftPct,
      pooledGroupAIntervalsMs: pooledA,
      pooledGroupBIntervalsMs: pooledB,
      pooledRelativeDriftPercent: pooledDriftPct,
    },
    windows: ctx.windows,
  };
}

async function verifyAlpineTriangleSwitch(page) {
  return page.evaluate(async () => {
    const app = window.alpine;
    const snapshot = async () => {
      const s = await (app.summaryAsync?.() ?? app.summary());
      return {
        frame: s.frameId,
        mode: s.viewport?.effectiveMode,
        visibility: s.visibilityBuffer?.active === true,
        temporal: s.temporal?.mode,
        ssr: s.ssr?.status,
        failure: app.failure,
      };
    };
    await app.choose({ display: 'lit', qualityPreset: 'high-taa-ssr', vb: false }, false);
    const before = await snapshot();
    await app.choose({ display: 'visibility-triangles' }, false);
    const triangles = await snapshot();
    await app.choose({ display: 'lit' }, false);
    const after = await snapshot();
    const lit = (s) =>
      !s.failure &&
      s.mode === 'lit' &&
      !s.visibility &&
      s.temporal === 'taa' &&
      s.ssr === 'admitted';
    const valid =
      lit(before) &&
      lit(after) &&
      before.frame < triangles.frame &&
      triangles.frame < after.frame &&
      !triangles.failure &&
      triangles.mode === 'visibility-triangles' &&
      triangles.visibility &&
      triangles.temporal === 'fxaa';
    return { valid, before, triangles, after };
  });
}

function alpineRunOptions(options) {
  const width = options.width ?? 1600;
  const height = options.height ?? 900;
  const warmup = Math.max(60, options.warmup ?? 60);
  const frames = Math.max(240, options.frames ?? 240);
  const mode = options.mode ?? 'performance';
  const protocol = options.protocol ?? 'aa';
  const t = options.t ?? 8;
  const qualityPreset = options.qualityPreset ?? 'matched-fxaa';
  const trajectory = options.trajectory;
  if (protocol === 'abba' && qualityPreset === 'high-taa-ssr') {
    throw new Error(
      'VB ABBA comparison requires matched-fxaa qualityPreset; run high-taa-ssr via protocol=aa',
    );
  }

  const executionThread = options.executionThread ?? 'main';
  const streamingMode = options.streamingMode ?? 'live-streaming';
  assert.ok(['main', 'worker'].includes(executionThread), 'Unknown --thread');
  assert.ok(
    ['live-streaming', 'frozen-resident', 'full-resident-ref', 'disabled'].includes(streamingMode),
    'Unknown --streaming',
  );
  const enabled = streamingMode !== 'disabled';
  const query = new URLSearchParams({ t: String(t), quality: 'lean', clean: '1', autoStep: '0' });
  if (executionThread === 'worker') query.set('worker', '1');
  if (streamingMode === 'full-resident-ref') query.set('fullRef', '1');
  if (!enabled) {
    query.set('s05', '0');
    query.set('full', '1');
  }
  return {
    width,
    height,
    warmup,
    frames,
    mode,
    protocol,
    t,
    qualityPreset,
    trajectory,
    executionThread,
    streamingMode,
    enabled,
    query,
  };
}

export async function runAlpineS01Benchmark(options) {
  const siteDir = resolve(options.siteDir);
  const outDir = resolve(options.outDir);
  mkdirSync(outDir, { recursive: true });
  const {
    width,
    height,
    warmup,
    frames,
    mode,
    protocol,
    t,
    qualityPreset,
    trajectory,
    executionThread,
    streamingMode,
    enabled,
    query,
  } = alpineRunOptions(options);
  const srv = await startStaticSiteServer(siteDir);
  const browser = await launchAlpineWebGpuBrowser();
  try {
    const context = await browser.newContext({
      viewport: { width, height },
      deviceScaleFactor: 1,
    });
    const page = await context.newPage();
    await page.goto(`${srv.url}/?${query}`, { waitUntil: 'networkidle' });
    await page.waitForFunction(
      () => window.alpine?.ready === true || Boolean(window.alpine?.failure),
      null,
      { timeout: 90000 },
    );
    const failure = await page.evaluate(() => window.alpine?.failure ?? '');
    if (failure) throw new Error(`Alpine boot failed: ${failure}`);

    const bootSummary = await page.evaluate(() => window.alpine.summary());
    assert.equal(bootSummary.executionThread, executionThread, 'Unexpected render thread');
    if (streamingMode === 'frozen-resident' || (mode === 'correctness' && bootSummary.streaming)) {
      await page.evaluate(async () => {
        await window.alpine.s05FullScene.settleCurrentView(16);
      });
    }
    const buildId = bootSummary?.buildId;
    const expectedAa = qualityPreset === 'high-taa-ssr' ? 'taa' : 'fxaa';
    const expectedSsr = qualityPreset === 'high-taa-ssr' ? 'admitted' : 'not-requested';

    const gpuAdapterInfo = await page.evaluate(async () => {
      const adapter = await navigator.gpu?.requestAdapter();
      const info = adapter?.info;
      return info
        ? {
            vendor: info.vendor,
            architecture: info.architecture,
            device: info.device,
            description: info.description,
          }
        : null;
    });

    if (mode === 'correctness') {
      const audit = await page.evaluate(async () =>
        window.alpine.inventory({ readbackPixels: true }),
      );
      const outPath = join(
        outDir,
        `alpine-correctness-${executionThread}-${streamingMode}-t${t}.json`,
      );
      const viewSwitch = enabled ? await verifyAlpineTriangleSwitch(page) : undefined;
      writeFileSync(outPath, JSON.stringify({ ...audit, viewSwitch }, null, 2));
      const valid = Boolean(audit.validation?.ok) && viewSwitch?.valid !== false;
      return { mode, valid, outPath, audit, viewSwitch };
    }

    const schedule = buildBenchmarkSchedule(protocol, qualityPreset);
    const windows = [];
    for (const item of schedule) {
      const raw = await runBrowserWindow(page, {
        ...item,
        t,
        px: 1.5,
        enabled,
        streamingControl:
          streamingMode === 'frozen-resident' ? 'frozen-resident' : 'live-streaming',
        warmup,
        frames,
        trajectory,
      });
      windows.push(
        summarizeWindow(raw, {
          width,
          height,
          frames,
          vb: item.vb,
          enabled,
          executionThread,
          streamingMode,
          aa: expectedAa,
          ssr: expectedSsr,
          buildId,
        }),
      );
    }

    const allValid = windows.every((w) => w.valid);
    const result = assembleBenchmarkResultPayload({
      windows,
      allValid,
      protocol,
      qualityPreset,
      trajectory,
      t,
      expectedAa,
      expectedSsr,
      buildId,
      width,
      height,
      warmup,
      frames,
      gpuAdapterInfo,
    });
    const suffix = [
      executionThread,
      streamingMode,
      trajectory !== undefined ? `traj-${trajectory.startT}to${trajectory.endT}` : `t${t}`,
      qualityPreset === 'high-taa-ssr' ? 'high-taa-ssr' : 'matched-fxaa',
    ].join('-');
    const fileName =
      protocol === 'abba' ? `alpine-abba-${suffix}.json` : `alpine-aa-calibration-${suffix}.json`;
    const outPath = join(outDir, fileName);
    writeFileSync(outPath, JSON.stringify(result, null, 2));
    return { mode, protocol, valid: allValid, outPath, result };
  } finally {
    await browser.close();
    await srv.close();
  }
}
