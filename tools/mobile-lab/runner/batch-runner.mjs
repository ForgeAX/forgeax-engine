import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import {
  assertAuthorizedTarget,
  DEFAULT_OWNER,
  DEFAULT_USB_LOCK_BIN,
  PHASE1_DEVICE_CATALOG,
  probeDeviceFacts,
  resolvePhase1DeviceStates,
} from '../devices/pool.mjs';
import { runAndroidChromeCell } from '../hosts/chrome-android.mjs';
import { runIosChromeSupplementaryCell } from '../hosts/chrome-ios.mjs';
import { DEFAULT_HTTPS_PORT, startMobileLabHttpsServer } from '../hosts/https-server.mjs';
import { runIosSafariCell } from '../hosts/safari-ios.mjs';
import {
  buildGame3dWebBundle,
  DEFAULT_BUNDLE_DIR,
  DEFAULT_LAB_ROOT,
  readExistingBundleManifest,
} from '../scenarios/build-game-3d-web.mjs';

/**
 * 12 primary Phase-1 matrix cells = 4 target devices x 3 primary hosts:
 * - browser: Chrome on Android, Safari on iOS
 * - webview: Tauri 2 system WebView shell (Android WebView / iOS WKWebView)
 * - native:  Pure native Player app
 */
export const PHASE1_HOSTS = Object.freeze(['browser', 'webview', 'native']);

export function normalizeHostSelector(rawHost) {
  const h = String(rawHost ?? '')
    .trim()
    .toLowerCase();
  if (h === 'chrome' || h === 'safari' || h === 'browser') return 'browser';
  if (h === 'ios-chrome' || h === 'chrome-ios') return 'ios-chrome';
  return h;
}

export function primaryBrowserLabelForPlatform(platform) {
  return platform === 'ios' ? 'Safari' : 'Chrome';
}

function atomicWriteJson(filePath, value) {
  mkdirSync(join(filePath, '..'), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  renameSync(tmp, filePath);
}

function cellFileName(deviceAlias, host) {
  return `${deviceAlias}__${host}.json`;
}

export function createInitialCellRecord({ batchId, device, host, build, supplementary = false }) {
  const browserKind =
    host === 'browser'
      ? device.platform === 'ios'
        ? 'safari'
        : 'chrome'
      : host === 'ios-chrome'
        ? 'chrome-ios'
        : null;
  return {
    schemaVersion: 'forgeax-mobile-lab-cell/v2',
    batchId,
    cellId: `${device.alias}:${host}`,
    supplementary,
    deviceAlias: device.alias,
    poolAlias: device.poolAlias ?? null,
    serial: device.serial ?? null,
    platform: device.platform,
    chipFamily: device.chipFamily ?? null,
    expectedModel: device.expectedModel ?? null,
    host,
    browserKind,
    status: 'pending',
    statusReason: 'not-yet-executed',
    runId: null,
    attemptCount: 0,
    updatedAt: new Date().toISOString(),
    deviceFacts: null,
    hostInfo: null,
    build: {
      bundleSha256: build.bundleSha256,
      engineCommit: build.engineCommit,
      templateGitTree: build.templateGitTree,
    },
    checkpoints: [],
    perfWindows: [],
    metricsSummary: null,
    evidencePaths: null,
    history: [],
  };
}

function summarizeStartupMilestones(cold, restart) {
  const cm = cold.milestones ?? {};
  const rm = restart?.milestones ?? {};
  const rc = restart?.cache ?? {};
  return {
    coldFirstSubmittedFrameMs: cm.firstSubmittedFrameMs ?? null,
    coldFirstSceneFrameMs: cm.firstSceneFrameMs ?? null,
    coldInteractiveMs: cm.interactiveMs ?? null,
    coldFrame60Ms: cm.frame60Ms ?? null,
    restartFirstSceneFrameMs: rm.firstSceneFrameMs ?? null,
    restartInteractiveMs: rm.interactiveMs ?? null,
    restartFrame60Ms: rm.frame60Ms ?? null,
    restartCachedResources: rc.cachedCount ?? null,
    restartNetworkResources: rc.networkCount ?? null,
  };
}

function summarizeSteadyPerf(perfWindows, cold) {
  const perfFrameCols = (perfWindows ?? [])
    .map((w) => w.columns?.completedFrameInterval)
    .filter(Boolean);
  if (perfFrameCols.length === 0) {
    return { repeats: 0, columns: cold.timingColumns };
  }
  const meanOf = (key) =>
    Number(
      (
        perfFrameCols.reduce((acc, item) => acc + (item[key] ?? 0), 0) / perfFrameCols.length
      ).toFixed(2),
    );
  return {
    repeats: perfFrameCols.length,
    meanIntervalMs: meanOf('meanMs'),
    p50IntervalMs: meanOf('p50Ms'),
    p95IntervalMs: meanOf('p95Ms'),
    p99IntervalMs: meanOf('p99Ms'),
    maxIntervalMs: Math.max(...perfFrameCols.map((c) => c.maxMs ?? 0)),
    worst1sWindowMs: Math.max(...perfFrameCols.map((c) => c.worst1sWindow?.meanIntervalMs ?? 0)),
    columns: perfWindows[0]?.columns ?? cold.timingColumns,
  };
}

export function summarizeCellMetrics(execResult) {
  const cold = execResult.telemetry?.coldLaunchSnapshot;
  if (!cold) return null;
  const restart = execResult.telemetry?.coldRestartSnapshot;
  const disp = cold.display;
  return {
    requestedBackend: cold.backend?.requestedBackend ?? 'auto',
    actualBackend: cold.backend?.actualBackend ?? null,
    fallbackReason: cold.backend?.fallbackReason ?? null,
    executionMode: cold.executionTopology?.mode ?? null,
    workerCount: cold.executionTopology?.workerCount ?? 0,
    effectiveQuality: cold.quality?.standardProfile ?? 'device-default',
    qualityProfileId: cold.quality?.profileId ?? null,
    canvasDrawingSize: disp?.canvas
      ? `${disp.canvas.drawingWidth}x${disp.canvas.drawingHeight}`
      : null,
    cssViewportSize: disp ? `${disp.innerWidth}x${disp.innerHeight}` : null,
    devicePixelRatio: disp?.devicePixelRatio ?? null,
    orientation: disp?.orientation ?? null,
    safeAreaInsets: disp?.safeAreaInsets ?? null,
    startup: summarizeStartupMilestones(cold, restart),
    completedReadyFramesCold: cold.frames?.completedReadyFrames ?? 0,
    completedReadyFramesRestart: restart?.frames?.completedReadyFrames ?? null,
    steadyPerfSummary: summarizeSteadyPerf(execResult.perfWindows, cold),
  };
}

function checkBrowserDeviceAvailability(deviceState, expectedBrowserName) {
  if (!deviceState.serial || deviceState.availability === 'not-connected') {
    return {
      status: 'pending',
      statusReason: `Target device ${deviceState.alias} (${deviceState.expectedModel}) is not yet connected to the USB pool.`,
      hostInfo: { browserKind: expectedBrowserName.toLowerCase(), installed: null, version: null },
    };
  }
  if (!deviceState.online) {
    return {
      status: 'pending',
      statusReason: `Device ${deviceState.alias} (${deviceState.serial}) is currently offline.`,
      hostInfo: null,
    };
  }
  if (deviceState.busy) {
    return {
      status: 'pending',
      statusReason: `Device ${deviceState.alias} is currently leased by '${deviceState.lease?.owner || 'other'}' (${deviceState.lease?.task || 'active task'}); skipped without preemption.`,
      hostInfo: null,
    };
  }
  return null;
}

async function executeIosSafariPrimaryBrowser({
  batchId,
  cell,
  deviceState,
  facts,
  httpsServer,
  cellDir,
  perfRepeats,
  owner,
  lockBin,
}) {
  const safariFacts = facts?.hosts?.safari ?? facts?.hosts?.browser;
  if (!safariFacts?.installed) {
    return {
      status: 'blocked',
      statusReason: `Safari (com.apple.mobilesafari) was not detected on ${facts?.model || deviceState.alias}.`,
      hostInfo: safariFacts ?? { packageName: 'com.apple.mobilesafari', installed: false },
    };
  }
  const runId = `${batchId}-${deviceState.alias}-safari-a${cell.attemptCount + 1}`;
  const execRes = await runIosSafariCell({
    serial: deviceState.serial,
    udid: deviceState.udid || facts?.udid || null,
    deviceAlias: deviceState.alias,
    runId,
    hostHttpsPort: httpsServer.port,
    outDir: cellDir,
    perfRepeats,
    owner,
    lockBin,
  });
  return {
    status: execRes.status,
    statusReason:
      execRes.failureReason ||
      'All 5 real-device iOS Safari checkpoints passed with >= 60 completed scene frames.',
    runId,
    hostInfo: {
      browserKind: 'safari',
      packageName: 'com.apple.mobilesafari',
      installed: true,
      version: safariFacts.version || execRes.capabilities?.browserVersion || null,
    },
    checkpoints: execRes.checkpoints,
    perfWindows: execRes.perfWindows,
    metricsSummary: summarizeCellMetrics(execRes),
    evidencePaths: execRes.evidencePaths,
  };
}

async function executeAndroidChromePrimaryBrowser({
  batchId,
  cell,
  deviceState,
  facts,
  httpsServer,
  cellDir,
  perfRepeats,
  owner,
  lockBin,
}) {
  const chromeFacts = facts?.hosts?.chrome ?? facts?.hosts?.browser;
  if (!chromeFacts?.installed) {
    return {
      status: 'blocked',
      statusReason: `Android Chrome (com.android.chrome) is not installed on ${facts?.model || deviceState.alias} (${facts?.osSummary || 'Android'}).`,
      hostInfo: chromeFacts ?? {
        packageName: 'com.android.chrome',
        installed: false,
        version: null,
      },
    };
  }
  const runId = `${batchId}-${deviceState.alias}-chrome-a${cell.attemptCount + 1}`;
  const execRes = await runAndroidChromeCell({
    serial: deviceState.serial,
    deviceAlias: deviceState.alias,
    runId,
    hostHttpsPort: httpsServer.port,
    outDir: cellDir,
    perfRepeats,
    deviceFacts: facts,
    owner,
    lockBin,
  });
  return {
    status: execRes.status,
    statusReason:
      execRes.failureReason ||
      'All 5 real-device Android Chrome checkpoints passed with >= 60 completed scene frames.',
    runId,
    hostInfo: {
      browserKind: 'chrome',
      packageName: 'com.android.chrome',
      installed: true,
      version: chromeFacts.version,
    },
    checkpoints: execRes.checkpoints,
    perfWindows: execRes.perfWindows,
    metricsSummary: summarizeCellMetrics(execRes),
    evidencePaths: execRes.evidencePaths,
  };
}

async function defaultPrimaryBrowserExecutor(ctx) {
  const expectedBrowserName = primaryBrowserLabelForPlatform(ctx.deviceState.platform);
  const unavailable = checkBrowserDeviceAvailability(ctx.deviceState, expectedBrowserName);
  if (unavailable) return unavailable;
  if (ctx.deviceState.platform === 'ios') return executeIosSafariPrimaryBrowser(ctx);
  return executeAndroidChromePrimaryBrowser(ctx);
}

async function defaultSupplementaryIosChromeExecutor({
  batchId,
  cell,
  deviceState,
  facts,
  cellDir,
  perfRepeats,
  owner,
  lockBin,
  labRoot,
  bundleDir,
}) {
  if (
    deviceState.platform !== 'ios' ||
    !deviceState.serial ||
    !deviceState.online ||
    deviceState.busy
  ) {
    return {
      status: 'pending',
      statusReason: 'iOS device unavailable for supplementary Chrome iOS check.',
      hostInfo: null,
    };
  }
  const chromeFacts = facts?.hosts?.chrome;
  if (!chromeFacts?.installed) {
    return {
      status: 'blocked',
      statusReason:
        'Chrome for iOS (com.google.chrome.ios) is not installed (supplementary, non-blocking).',
      hostInfo: { packageName: 'com.google.chrome.ios', installed: false, version: null },
    };
  }
  const runId = `${batchId}-${deviceState.alias}-ios-chrome-a${cell.attemptCount + 1}`;
  const execRes = await runIosChromeSupplementaryCell({
    serial: deviceState.serial,
    udid: deviceState.udid || facts?.udid || null,
    deviceAlias: deviceState.alias,
    runId,
    outDir: cellDir,
    perfRepeats,
    labRoot,
    bundleDir,
    owner,
    lockBin,
  });
  return {
    status: execRes.status,
    statusReason:
      execRes.failureReason ||
      'All 5 supplementary iOS Chrome checkpoints passed with >= 60 completed scene frames.',
    runId,
    hostInfo: {
      browserKind: 'chrome-ios',
      packageName: 'com.google.chrome.ios',
      installed: true,
      version: chromeFacts.version,
    },
    checkpoints: execRes.checkpoints,
    perfWindows: execRes.perfWindows,
    metricsSummary: summarizeCellMetrics(execRes),
    evidencePaths: execRes.evidencePaths,
  };
}

function unimplementedHostPlaceholder(host) {
  return async ({ deviceState, facts }) => {
    if (!deviceState.serial || deviceState.availability === 'not-connected') {
      return {
        status: 'pending',
        statusReason: `Target device ${deviceState.alias} is not yet connected to the USB pool.`,
        hostInfo: null,
      };
    }
    return {
      status: 'pending',
      statusReason: `Host '${host}' is queued for its dedicated Phase-1 host stream on ${facts?.model || deviceState.alias}.`,
      hostInfo: facts?.hosts?.[host] ?? null,
    };
  };
}

export function loadBatchState(batchDir) {
  const batchJsonPath = join(batchDir, 'batch.json');
  if (!existsSync(batchJsonPath)) {
    throw new Error(`Batch manifest not found at ${batchJsonPath}`);
  }
  const batch = JSON.parse(readFileSync(batchJsonPath, 'utf8'));
  const cellsDir = join(batchDir, 'cells');
  const cells = [];
  if (existsSync(cellsDir)) {
    for (const file of readdirSync(cellsDir).sort()) {
      if (!file.endsWith('.json')) continue;
      const parsed = JSON.parse(readFileSync(join(cellsDir, file), 'utf8'));
      if (PHASE1_HOSTS.includes(parsed.host)) {
        cells.push(parsed);
      }
    }
  }
  const suppDir = join(batchDir, 'supplementary');
  const supplementaryCells = [];
  if (existsSync(suppDir)) {
    for (const file of readdirSync(suppDir).sort()) {
      if (!file.endsWith('.json')) continue;
      supplementaryCells.push(JSON.parse(readFileSync(join(suppDir, file), 'utf8')));
    }
  }
  return { batch, cells, supplementaryCells };
}

export function computeBatchCounts(cells) {
  const counts = {
    totalCells: cells.length,
    concludedCells: 0,
    passedCells: 0,
    failedCells: 0,
    blockedCells: 0,
    pendingCells: 0,
    interruptedCells: 0,
  };
  for (const c of cells) {
    if (c.status === 'pass') {
      counts.passedCells += 1;
      counts.concludedCells += 1;
    } else if (c.status === 'fail') {
      counts.failedCells += 1;
      counts.concludedCells += 1;
    } else if (c.status === 'blocked') {
      counts.blockedCells += 1;
      counts.concludedCells += 1;
    } else if (c.status === 'interrupted') {
      counts.interruptedCells += 1;
      counts.pendingCells += 1;
    } else {
      counts.pendingCells += 1;
    }
  }
  return counts;
}

export function validateResumeCompatibility(
  existingBatch,
  existingCells,
  currentBuild,
  liveDevicesByAlias,
) {
  if (existingBatch.build.bundleSha256 !== currentBuild.bundleSha256) {
    throw new Error(
      `Build digest mismatch on resume: batch expected ${existingBatch.build.bundleSha256}, current build is ${currentBuild.bundleSha256}. Create a new batch instead of stitching builds.`,
    );
  }
  for (const cell of existingCells) {
    if (cell.status !== 'pass' && cell.status !== 'fail' && cell.status !== 'blocked') continue;
    const live = liveDevicesByAlias.get(cell.deviceAlias);
    if (live?.serial && cell.serial && live.serial !== cell.serial) {
      throw new Error(
        `Device identity changed for slot '${cell.deviceAlias}': recorded serial ${cell.serial}, connected serial ${live.serial}. Start a new batch instead of mixing devices.`,
      );
    }
  }
}

function isConcludedCellStatus(status) {
  return status === 'pass' || status === 'fail' || status === 'blocked';
}

function deviceHasPendingBatchWork({
  deviceState,
  primaryHostsToRun,
  runSuppIosChrome,
  cellMap,
  mode,
}) {
  if (runSuppIosChrome) return true;
  return primaryHostsToRun.some((host) => {
    const existing = cellMap.get(`${deviceState.alias}:${host}`);
    if (!existing) return true;
    if (mode === 'resume')
      return existing.status === 'pending' || existing.status === 'interrupted';
    return true;
  });
}

function mergeOutcomeIntoCellRecord(current, outcome, deviceState, facts, extra = {}) {
  const isExecutedAttempt = outcome.status === 'pass' || outcome.status === 'fail';
  const nextAttemptCount = isExecutedAttempt ? current.attemptCount + 1 : current.attemptCount;
  const historyEntry = {
    attempt: nextAttemptCount,
    recordedAt: new Date().toISOString(),
    status: outcome.status,
    statusReason: outcome.statusReason,
    runId: outcome.runId ?? null,
  };
  return {
    ...current,
    ...extra,
    serial: deviceState.serial ?? current.serial,
    deviceFacts: facts ?? current.deviceFacts,
    hostInfo: outcome.hostInfo ?? current.hostInfo,
    browserKind: extra.browserKind ?? outcome.hostInfo?.browserKind ?? current.browserKind,
    status: outcome.status,
    statusReason: outcome.statusReason,
    runId: outcome.runId ?? current.runId,
    attemptCount: nextAttemptCount,
    updatedAt: new Date().toISOString(),
    checkpoints: outcome.checkpoints ?? [],
    perfWindows: outcome.perfWindows ?? [],
    metricsSummary: outcome.metricsSummary ?? null,
    evidencePaths: outcome.evidencePaths ?? null,
    history: [...(current.history ?? []), historyEntry],
  };
}

async function runSupplementaryIosChromeForDevice(ctx) {
  const {
    deviceState,
    batchDir,
    suppDir,
    effectiveBatchId,
    manifest,
    executors,
    facts,
    httpsServer,
    perfRepeats,
    owner,
    lockBin,
    labRoot,
    bundleDir,
  } = ctx;
  const suppOutDir = join(batchDir, 'evidence', `${deviceState.alias}__ios-chrome`);
  mkdirSync(suppOutDir, { recursive: true });
  const suppFilePath = join(suppDir, cellFileName(deviceState.alias, 'ios-chrome'));
  const prevSupp = existsSync(suppFilePath)
    ? JSON.parse(readFileSync(suppFilePath, 'utf8'))
    : createInitialCellRecord({
        batchId: effectiveBatchId,
        device: deviceState,
        host: 'ios-chrome',
        build: manifest,
        supplementary: true,
      });
  const outcome = await executors['ios-chrome']({
    batchId: effectiveBatchId,
    cell: prevSupp,
    deviceState,
    facts,
    httpsServer,
    cellDir: suppOutDir,
    perfRepeats,
    owner,
    lockBin,
    labRoot,
    bundleDir,
  });
  const updatedSupp = mergeOutcomeIntoCellRecord(prevSupp, outcome, deviceState, facts, {
    supplementary: true,
    browserKind: 'chrome-ios',
  });
  atomicWriteJson(suppFilePath, updatedSupp);
}

async function runSinglePrimaryCellStep(ctx, host, facts) {
  const {
    deviceState,
    cellMap,
    effectiveBatchId,
    manifest,
    mode,
    cellsDir,
    batchDir,
    executors,
    httpsServer,
    perfRepeats,
    owner,
    lockBin,
  } = ctx;
  const cellId = `${deviceState.alias}:${host}`;
  const current =
    cellMap.get(cellId) ??
    createInitialCellRecord({
      batchId: effectiveBatchId,
      device: deviceState,
      host,
      build: manifest,
    });
  if (mode === 'resume' && isConcludedCellStatus(current.status)) return false;

  const cellOutDir = join(batchDir, 'evidence', `${deviceState.alias}__${host}`);
  mkdirSync(cellOutDir, { recursive: true });
  atomicWriteJson(join(cellsDir, cellFileName(deviceState.alias, host)), {
    ...current,
    serial: deviceState.serial ?? current.serial,
    status: 'interrupted',
    statusReason: 'in-progress-interrupted-before-completion',
    deviceFacts: facts ?? current.deviceFacts,
    updatedAt: new Date().toISOString(),
  });

  const executor = executors[host] ?? unimplementedHostPlaceholder(host);
  const outcome = await executor({
    batchId: effectiveBatchId,
    cell: current,
    deviceState,
    facts,
    httpsServer,
    cellDir: cellOutDir,
    perfRepeats,
    owner,
    lockBin,
  });
  const updated = mergeOutcomeIntoCellRecord(current, outcome, deviceState, facts);
  cellMap.set(cellId, updated);
  atomicWriteJson(join(cellsDir, cellFileName(deviceState.alias, host)), updated);
  return true;
}

async function runDeviceSerialPipeline(ctx) {
  const {
    deviceState,
    deviceFilter,
    hostFilter,
    executors,
    cellMap,
    mode,
    probeFn,
    owner,
    lockBin,
    stopAfterDeviceCells,
    effectiveBatchId,
    manifest,
    cellsDir,
  } = ctx;
  if (
    deviceFilter &&
    !deviceFilter.has(deviceState.alias) &&
    !deviceFilter.has(deviceState.poolAlias)
  )
    return;
  const primaryHostsToRun = PHASE1_HOSTS.filter((h) => hostFilter.has(h));
  const runSuppIosChrome =
    deviceState.platform === 'ios' &&
    hostFilter.has('ios-chrome') &&
    Boolean(executors['ios-chrome']);
  if (
    !deviceHasPendingBatchWork({ deviceState, primaryHostsToRun, runSuppIosChrome, cellMap, mode })
  )
    return;

  const facts =
    deviceState.serial && deviceState.online && !deviceState.busy
      ? await probeFn(deviceState, { owner, lockBin })
      : null;
  let executedForDevice = 0;
  const maxCells = stopAfterDeviceCells?.[deviceState.alias] ?? Number.POSITIVE_INFINITY;

  for (const host of primaryHostsToRun) {
    const cellId = `${deviceState.alias}:${host}`;
    const existing = cellMap.get(cellId);
    if (mode === 'resume' && existing && isConcludedCellStatus(existing.status)) continue;
    if (executedForDevice >= maxCells) {
      const baseCell =
        existing ??
        createInitialCellRecord({
          batchId: effectiveBatchId,
          device: deviceState,
          host,
          build: manifest,
        });
      const preempted = {
        ...baseCell,
        status: 'interrupted',
        statusReason: `Device ${deviceState.alias} yielded after ${executedForDevice} cell(s) for external scheduling preemption; ready for resume.`,
        deviceFacts: facts ?? baseCell.deviceFacts,
        updatedAt: new Date().toISOString(),
      };
      cellMap.set(cellId, preempted);
      atomicWriteJson(join(cellsDir, cellFileName(deviceState.alias, host)), preempted);
      break;
    }
    const didRun = await runSinglePrimaryCellStep(ctx, host, facts);
    if (didRun) executedForDevice += 1;
  }

  if (runSuppIosChrome) {
    await runSupplementaryIosChromeForDevice({ ...ctx, facts });
  }
}

export async function runOrResumeBatch({
  mode = 'run',
  batchId = null,
  labRoot = DEFAULT_LAB_ROOT,
  bundleDir = DEFAULT_BUNDLE_DIR,
  selectedDevices = null,
  selectedHosts = ['browser'],
  perfRepeats = 3,
  owner = DEFAULT_OWNER,
  lockBin = DEFAULT_USB_LOCK_BIN,
  catalog = PHASE1_DEVICE_CATALOG,
  poolStatus = null,
  probeFn = probeDeviceFacts,
  hostExecutors = null,
  startServerFn = startMobileLabHttpsServer,
  buildManifest = null,
  stopAfterDeviceCells = null,
} = {}) {
  const effectiveBatchId =
    batchId || `phase1-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}`;
  const batchDir = join(labRoot, 'runs', effectiveBatchId);
  const cellsDir = join(batchDir, 'cells');
  const suppDir = join(batchDir, 'supplementary');
  mkdirSync(cellsDir, { recursive: true });
  mkdirSync(suppDir, { recursive: true });

  const manifest =
    buildManifest ??
    readExistingBundleManifest(bundleDir) ??
    buildGame3dWebBundle({ outDir: bundleDir }).manifest;

  const deviceStates = resolvePhase1DeviceStates({ poolStatus, lockBin, catalog });
  for (const d of deviceStates) {
    if (d.serial) assertAuthorizedTarget(d.serial);
  }
  const liveByAlias = new Map(deviceStates.map((d) => [d.alias, d]));

  let batchMeta;
  const cellMap = new Map();

  if (mode === 'resume') {
    const loaded = loadBatchState(batchDir);
    validateResumeCompatibility(loaded.batch, loaded.cells, manifest, liveByAlias);
    batchMeta = {
      ...loaded.batch,
      hostsMatrix: [...PHASE1_HOSTS],
      resumedCount: (loaded.batch.resumedCount ?? 0) + 1,
      lastResumedAt: new Date().toISOString(),
    };
    for (const c of loaded.cells) {
      cellMap.set(c.cellId, c);
    }
  } else {
    batchMeta = {
      schemaVersion: 'forgeax-mobile-lab-batch/v2',
      batchId: effectiveBatchId,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      resumedCount: 0,
      owner,
      labRoot,
      build: {
        bundleDir,
        bundleSha256: manifest.bundleSha256,
        engineCommit: manifest.engineCommit,
        engineBranch: manifest.engineBranch,
        templateGitTree: manifest.templateGitTree,
      },
      targetDevices: catalog.map((d) => d.alias),
      hostsMatrix: [...PHASE1_HOSTS],
      browserPolicy: {
        androidPrimary: 'com.android.chrome',
        iosPrimary: 'com.apple.mobilesafari',
        iosSupplementary: 'com.google.chrome.ios (recorded separately, non-blocking)',
      },
    };
    for (const dev of deviceStates) {
      for (const host of PHASE1_HOSTS) {
        const initial = createInitialCellRecord({
          batchId: effectiveBatchId,
          device: dev,
          host,
          build: manifest,
        });
        const cellPath = join(cellsDir, cellFileName(dev.alias, host));
        if (existsSync(cellPath)) {
          cellMap.set(initial.cellId, JSON.parse(readFileSync(cellPath, 'utf8')));
        } else {
          atomicWriteJson(cellPath, initial);
          cellMap.set(initial.cellId, initial);
        }
      }
    }
  }

  atomicWriteJson(join(batchDir, 'batch.json'), batchMeta);

  const normalizedCustomExecutors = {};
  for (const [k, fn] of Object.entries(hostExecutors ?? {})) {
    normalizedCustomExecutors[normalizeHostSelector(k)] = fn;
  }
  const executors = {
    browser: defaultPrimaryBrowserExecutor,
    'ios-chrome': defaultSupplementaryIosChromeExecutor,
    webview: unimplementedHostPlaceholder('webview'),
    native: unimplementedHostPlaceholder('native'),
    ...normalizedCustomExecutors,
  };

  const deviceFilter = selectedDevices ? new Set(selectedDevices) : null;
  const normalizedSelectedHosts = (selectedHosts ?? ['browser']).map(normalizeHostSelector);
  const hostFilter = new Set(normalizedSelectedHosts);

  let httpsServer = null;
  try {
    try {
      httpsServer = await startServerFn({
        labRoot,
        bundleDir,
        port: DEFAULT_HTTPS_PORT,
        writeContract: true,
      });
    } catch {
      httpsServer = await startServerFn({
        labRoot,
        bundleDir,
        port: 0,
        writeContract: false,
      });
    }

    await Promise.all(
      deviceStates.map((deviceState) =>
        runDeviceSerialPipeline({
          deviceState,
          deviceFilter,
          hostFilter,
          executors,
          cellMap,
          mode,
          probeFn,
          owner,
          lockBin,
          stopAfterDeviceCells,
          effectiveBatchId,
          manifest,
          cellsDir,
          suppDir,
          batchDir,
          httpsServer,
          perfRepeats,
          labRoot,
          bundleDir,
        }),
      ),
    );
  } finally {
    if (httpsServer) {
      await httpsServer.close();
    }
  }

  const reloaded = loadBatchState(batchDir);
  const finalCells = reloaded.cells.sort((a, b) => a.cellId.localeCompare(b.cellId));
  const counts = computeBatchCounts(finalCells);
  const finalBatch = {
    ...batchMeta,
    updatedAt: new Date().toISOString(),
    counts,
  };
  atomicWriteJson(join(batchDir, 'batch.json'), finalBatch);
  atomicWriteJson(join(labRoot, 'runs/latest.json'), {
    batchId: effectiveBatchId,
    batchDir,
    updatedAt: finalBatch.updatedAt,
    counts,
  });
  return {
    batchDir,
    batch: finalBatch,
    cells: finalCells,
    supplementaryCells: reloaded.supplementaryCells,
  };
}

export function compareBatches(baseDir, candidateDir) {
  const base = loadBatchState(baseDir);
  const cand = loadBatchState(candidateDir);
  const baseMap = new Map(base.cells.map((c) => [c.cellId, c]));
  const candMap = new Map(cand.cells.map((c) => [c.cellId, c]));
  const allIds = Array.from(new Set([...baseMap.keys(), ...candMap.keys()])).sort();

  const diffs = allIds.map((cellId) => {
    const b = baseMap.get(cellId) ?? null;
    const c = candMap.get(cellId) ?? null;
    const bMean = b?.metricsSummary?.steadyPerfSummary?.meanIntervalMs ?? null;
    const cMean = c?.metricsSummary?.steadyPerfSummary?.meanIntervalMs ?? null;
    const bP95 = b?.metricsSummary?.steadyPerfSummary?.p95IntervalMs ?? null;
    const cP95 = c?.metricsSummary?.steadyPerfSummary?.p95IntervalMs ?? null;
    return {
      cellId,
      baseStatus: b?.status ?? 'missing',
      candidateStatus: c?.status ?? 'missing',
      statusChanged: (b?.status ?? 'missing') !== (c?.status ?? 'missing'),
      baseBackend: b?.metricsSummary?.actualBackend ?? null,
      candidateBackend: c?.metricsSummary?.actualBackend ?? null,
      meanIntervalDeltaMs:
        bMean !== null && cMean !== null ? Number((cMean - bMean).toFixed(2)) : null,
      p95IntervalDeltaMs: bP95 !== null && cP95 !== null ? Number((cP95 - bP95).toFixed(2)) : null,
    };
  });

  return {
    baseBatchId: base.batch.batchId,
    candidateBatchId: cand.batch.batchId,
    baseBuildSha256: base.batch.build.bundleSha256,
    candidateBuildSha256: cand.batch.build.bundleSha256,
    cells: diffs,
  };
}
