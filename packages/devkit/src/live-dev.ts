import { type ChildProcess, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createWriteStream } from 'node:fs';
import { copyFile, mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { homedir, totalmem } from 'node:os';
import { dirname, resolve } from 'node:path';
import type { AnimationPlaybackOptions } from '@forgeax/engine-animation';
import type {
  ExecutionReport,
  ExecutionSelection,
  ExecutionWorkersOptions,
} from '@forgeax/engine-app';
import { sha256 } from '@forgeax/engine-types';
import type { JSHandle } from 'playwright';
import { WebSocket, WebSocketServer } from 'ws';
import { animationPlayback, environmentAnimationPlayback } from './animation-playback.js';
import type {
  BrowserCapture,
  BrowserCaptureSession,
  BrowserExecutionTarget,
} from './browser-capture.js';
import { captureRenderFailure, type LatchedShaderError } from './capture-render-failure.js';
import { backendHeapEnv, stopChildProcess } from './child-process.js';
import { liveDevBrowserHeadless } from './chromium-sandbox.js';
import { pruneCompileCache } from './compile-cache.js';
import { environmentExecutionWorkers } from './execution-workers.js';
import {
  compactLiveFailureErrorDetail,
  executionHealth,
  extractRootCause,
  failureSummary,
  formatLiveNotReadyHint,
  formatRootCauseSummary,
  isGenericWrapperCode,
} from './failure-summary.js';
import { isFilesystemPathWithin, writeFileAtomic } from './filesystem-path.js';
import { observeBrowserStartup, readStartupObservation } from './host/startup-ui.js';
import { LIVE_BRIDGE_OWNER_PARAM, ownerPageUrl } from './live-bridge-url.js';
import {
  CLI_ENTRY,
  commandError,
  createLiveDevClient,
  currentLiveDevBuild,
  isReadOnlyLibraryFailure,
  LIVE_DEV_POLL_INTERVAL_MS,
  LIVE_READY_WAIT_MS,
  type LiveDevBackend,
  type LiveDevSessionFile,
  liveDevStatus,
  readSession,
  readStartupBudget,
  readyResult,
  removeLiveDevSession,
  sameSessionOwner,
  sessionPath,
} from './live-dev-client.js';
import {
  createDebouncedProjectWatcher,
  type DebouncedProjectWatcher,
  deserializeProjectChildError,
  detectFlatCanvasFailure,
  executeExplicitLiveReload,
  inspectLiveShaderFault as inspectLiveShaderFaultImpl,
  isPlainRecord,
  isSourceRevisionConflictError,
  isValidReadyTimeoutMs,
  LIVE_INPUT_WATCH_DEBOUNCE_MS,
  type LiveShaderFault,
  liveShaderFaultDetail,
  type ProjectChildStructuredError,
  parseProjectChildLine,
  selectReloadProjectMode,
  serializeProjectChildError,
  startOnPreferredPort,
  wrapLiveEvalCode,
} from './live-dev-guards.js';

export {
  currentLiveDevBuild,
  type LiveDevBackend,
  liveDevStatus,
  removeLiveDevSession,
  startOnPreferredPort,
  wrapLiveEvalCode,
};

import {
  type LookDriver,
  LookRequestError,
  type LookResult,
  lookAtLive,
  parseLookRequest,
  resolveLookStartupWaitMs,
} from './live-look.js';
import {
  createFastImmutableRunSnapshot,
  liveProjectReadyLogLine,
  readLiveProjectInputs,
} from './live-project-inputs.js';
import { probeLoopbackPort, readLoopbackJson, writeLoopbackJson } from './loopback.js';
import type { LuminanceObservation } from './luminance-heatmap.js';
import type { PlayOptions } from './play.js';
import { createRunSnapshot, runStateDirectory } from './run-snapshot.js';

export { safeJsonValue } from './safe-json.js';

import {
  beforeDeadline,
  DEV_EXECUTION_TIMEOUT_MS,
  DEV_PREPARATION_TIMEOUT_MS,
} from './startup-budget.js';
import { logLiveInputTiming, traceDevStartup } from './startup-timing.js';
import { TargetRequests } from './target-requests.js';
import type { CommandError } from './types.js';
import { completeCommand, rejectCommand } from './types.js';

export type LiveDevStartupStage =
  | 'scanning-inputs'
  | 'building-packs'
  | 'starting-vite'
  | 'launching-browser'
  | 'waiting-first-frame'
  | 'connecting-bridge';

export interface LiveDevStatus {
  readonly schemaVersion: '1.0.0';
  readonly inputVersion?: string;
  readonly runId?: string;
  readonly root: string;
  readonly endpoint: string;
  readonly pid: number;
  readonly generation: number;
  readonly revision: string;
  readonly loadId: string;
  readonly phase: 'starting' | 'ready' | 'waiting' | 'reloading' | 'failed' | 'stopped';
  readonly startupStage?: LiveDevStartupStage | undefined;
  readonly url: string | undefined;
  readonly unfinishedEval: boolean;
  readonly frameId: number | undefined;
  readonly worldIdentity: string | undefined;
  readonly workers: ExecutionSelection | undefined;
  readonly execution?: ExecutionReport | undefined;
  readonly backendRequested: LiveDevBackend;
  readonly backend: 'hardware' | 'software' | 'unknown';
  readonly fallbackReason: string | undefined;
  readonly carrier: 'private-browser';
  readonly headless: boolean;
  readonly bridgeConnected: boolean;
  /**
   * Whether this owner attached the RHI recorder. The recorder wraps the device at
   * creation, so it cannot be toggled on a running session: `rhi capture` needs
   * `dev start --rhi-capture true`, which restarts the owner.
   */
  readonly rhiCapture: boolean;
  readonly shaderError?: LatchedShaderError | undefined;
  readonly error: string | undefined;
  readonly errorDetail?: ProjectChildStructuredError | undefined;
}

export interface LiveDevDaemonOptions {
  /** Pin inputs and use detached Engine-owned resources, independent of presentation. */
  readonly snapshot?: boolean;
  readonly signal?: AbortSignal;
  readonly onReady?: (status: LiveDevStatus) => void;
  readonly headless?: boolean;
  readonly backend?: LiveDevBackend;
  readonly workers?: ExecutionWorkersOptions;
  readonly animation?: AnimationPlaybackOptions;
  readonly rhiCapture?: boolean;
  readonly port?: number;
  /**
   * True when running inside the dedicated `--__forgeax-live-daemon` process.
   * Allows hosting the project Vite + Pack server directly in-process without
   * spawning a third Node process or serializing structured errors over stdout JSON.
   */
  readonly dedicatedProcess?: boolean;
}

type LiveOwnerStatus = Omit<LiveDevStatus, 'unfinishedEval'>;

interface LiveEvaluation {
  /** Its caller wait ended (`live-eval-continuing`); release depends on the realm returning. */
  continuing: boolean;
}

type LiveObservationScript = (args: Readonly<Record<string, unknown>>) => string;
type LiveOperationPolicy =
  | { readonly readiness?: never; readonly observation?: never; readonly startOwner?: never }
  | {
      readonly readiness: 'observe' | 'mutate';
      readonly observation?: LiveObservationScript;
      readonly startOwner?: true;
    };

/** One policy determines readiness waiting, replay safety and the observation route. */
const liveOperationPolicies = {
  status: {},
  observe: {},
  reload: {},
  stop: {},
  capture: { readiness: 'observe', startOwner: true },
  look: { readiness: 'observe', startOwner: true },
  verify: { readiness: 'observe', startOwner: true },
  'rhi/capture': { readiness: 'observe' },
  'profile/capture': { readiness: 'observe' },
  eval: { readiness: 'mutate', startOwner: true },
  'camera/get': {
    readiness: 'observe',
    observation: () => 'return simulation.observation?.camera.get();',
  },
  'camera/set': {
    readiness: 'mutate',
    observation: (args) => `return simulation.observation?.camera.set(${JSON.stringify(args)});`,
  },
  'camera/release': {
    readiness: 'mutate',
    observation: () =>
      'simulation.observation.release(); return simulation.observation.camera.get();',
  },
  find: {
    readiness: 'observe',
    observation: (args) => `return simulation.observation.find(${JSON.stringify(args)});`,
  },
  focus: {
    readiness: 'mutate',
    observation: (args) => `return simulation.observation?.focus(${JSON.stringify(args)});`,
  },
  play: { readiness: 'mutate' },
} as const satisfies Readonly<Record<string, LiveOperationPolicy>>;

type LiveOperation = keyof typeof liveOperationPolicies;

function liveOperationPolicy(operation: string): LiveOperationPolicy | undefined {
  return Object.hasOwn(liveOperationPolicies, operation)
    ? liveOperationPolicies[operation as LiveOperation]
    : undefined;
}

interface LiveDevDaemonState {
  stopPromise?: Promise<void>;
  ownerClaimed: boolean;
  readonly snapshot: boolean;
  readonly dedicatedProcess: boolean;
  readonly controlToken: string | undefined;
  executionRoot: string;
  inputSnapshot: Awaited<ReturnType<typeof createRunSnapshot>> | undefined;
  readonly snapshotAbort: AbortController;
  snapshotInFlight: Promise<unknown> | undefined;
  observation:
    | {
        capturedAt: string;
        revision: string;
        frameId: number | undefined;
        runId?: string;
        worldIdentity?: string;
        viewport?: { width: number; height: number };
        backend?: 'hardware' | 'software' | 'unknown';
        objectIdentityAvailable: false;
        objectIdentityUnavailableReason: 'observer-stream-has-no-hit-data';
        referenceKind: 'frame';
        png: string;
      }
    | undefined;
  observationTimer: ReturnType<typeof setTimeout> | undefined;
  observationInFlight: Promise<void> | undefined;
  readonly logs: Array<{ sequence: number; level: string; text: string }>;
  logSequence: number;
  captureRunning: boolean;
  readonly root: string;
  readonly sessionPath: string;
  browser: BrowserCapture | undefined;
  pendingBrowserClose?: Promise<void> | undefined;
  readonly requestedWorkers: ExecutionWorkersOptions | undefined;
  readonly animation: AnimationPlaybackOptions;
  /** Attach the existing RHI recorder to the live App when explicitly requested. */
  readonly rhiCapture: boolean;
  readonly requestedPort: number | undefined;
  readonly gpuPassTiming: boolean;
  session: BrowserCaptureSession | undefined;
  projectUrl: string | undefined;
  status: LiveOwnerStatus;
  /**
   * The admitted evaluation that holds the realm (eval, RHI or profile
   * capture). Its object identity is the ownership token: only the request
   * that admitted it releases it, and reload/stop retire it.
   */
  evaluation: LiveEvaluation | undefined;
  server: ReturnType<typeof createServer> | undefined;
  bridgeServer: WebSocketServer | undefined;
  bridge: WebSocket | undefined;
  /** Minted per opened page; only the page this owner launched presents it. */
  bridgeToken: string;
  bridgeNextId: number;
  bridgePending: TargetRequests<number, BridgeRequestProgress>;
  projectProcess: ChildProcess | undefined;
  inProcessProject:
    | {
        readonly refreshInPlace?: () => Promise<
          import('./host-binding.js').LiveProjectRefreshResult
        >;
        readonly close: () => Promise<void>;
      }
    | undefined;
  projectReply:
    | {
        readonly generation: number;
        readonly resolve: (outcome: 'ready' | 'restart-required') => void;
        readonly reject: (error: unknown) => void;
      }
    | undefined;
  inputs: string | undefined;
  projectInputPaths: readonly string[] | undefined;
  /** Output directories/files written by live captures (e.g. `dev look --output`) ignored by the watcher. */
  readonly captureOutputPaths: Set<string>;
  inputCheck:
    | {
        readonly paths: readonly string[] | undefined;
        readonly result: Promise<string>;
      }
    | undefined;
  inputTimer: ReturnType<typeof setTimeout> | undefined;
  inputWatcher: DebouncedProjectWatcher | undefined;
  reloadInFlight: Promise<void> | undefined;
  reloadRequested: false | 'inputs' | 'coalesce-if-current' | 'explicit';
  coldRebuildRequested: boolean;
  activeReloadReason: 'startup' | 'inputs' | 'explicit';
  /** True once the active reload cycle has opened its replacement browser page. */
  reloadPageOpened: boolean;
  /** Consecutive `pack-source-revision-conflict` retries on the current input version. */
  revisionConflictRetries: number;
  /** Timestamp when a `pack-source-revision-conflict` settled into `failed`. */
  lastConflictFailureAt: number | undefined;
  /** When the current page's App bridge closed without a reconnect yet. */
  bridgeLostAt?: number | undefined;
  /** Serializes session file writes so the last write carries the latest state. */
  sessionWrite?: Promise<void>;
  sessionWritten?: boolean;
}

/** Status error prefix for a startup failure that newer inputs replaced. */
const LIVE_STARTUP_SUPERSEDED = 'live-startup-superseded';

function ciCaptureViewport(): { readonly width?: number; readonly height?: number } {
  if (process.env.FORGEAX_BROWSER_CI_LIGHTWEIGHT !== '1') return {};
  const readPositive = (name: string, fallback: number): number => {
    const value = Number.parseInt(process.env[name] ?? '', 10);
    return Number.isSafeInteger(value) && value > 0 ? value : fallback;
  };
  return {
    width: readPositive('FORGEAX_BROWSER_CI_VIEWPORT_WIDTH', 320),
    height: readPositive('FORGEAX_BROWSER_CI_VIEWPORT_HEIGHT', 180),
  };
}

function statusSnapshot(state: LiveDevDaemonState): LiveDevStatus {
  return { ...state.status, unfinishedEval: state.evaluation !== undefined };
}

function publicStatus(status: LiveDevStatus): unknown {
  const { loadId: _load, worldIdentity: _world, generation: _generation, ...value } = status;
  return value;
}

function observationValue(value: unknown, revision: string): Record<string, unknown> {
  const result = value as Record<string, unknown>;
  if (Array.isArray(result.matches))
    return {
      ...result,
      matches: result.matches.map(
        ({ entity, ...entry }: { entity: number; [key: string]: unknown }) => ({
          ...entry,
          ref: `${revision}/${entity}`,
        }),
      ),
    };
  // A look sample nests its entity facts; give them the same revision-scoped ref `find` uses.
  const entity = result.entity as { readonly id?: unknown } | undefined;
  if (typeof entity === 'object' && entity !== null && typeof entity.id === 'number')
    return { ...result, entity: { ...entity, ref: `${revision}/${entity.id}` } };
  const { entity: _entity, ...rest } = result;
  return rest;
}

function jsonResponse(response: ServerResponse, status: number, value: unknown): void {
  writeLoopbackJson(response, status, value, true);
}

/** Keep the realm owner's diagnostic across the live command boundary. */
function operationError(error: unknown, code: string, hint: string): CommandError {
  const diagnostic =
    error !== null && typeof error === 'object'
      ? (error as Partial<Record<keyof CommandError, unknown>>)
      : undefined;
  const resolvedCode = typeof diagnostic?.code === 'string' ? diagnostic.code : code;
  const baseHint = typeof diagnostic?.hint === 'string' ? diagnostic.hint : hint;
  const baseDetail =
    diagnostic?.detail !== null &&
    typeof diagnostic?.detail === 'object' &&
    !Array.isArray(diagnostic.detail)
      ? (diagnostic.detail as Record<string, unknown>)
      : {};
  const rootCause = extractRootCause(error);
  const attachRootCause =
    rootCause !== undefined &&
    (isGenericWrapperCode(resolvedCode) ||
      (rootCause.code !== undefined && rootCause.code !== resolvedCode));
  const hoistedLead =
    isGenericWrapperCode(resolvedCode) && rootCause !== undefined
      ? formatRootCauseSummary(rootCause)
      : undefined;
  const resolvedHint =
    hoistedLead !== undefined && hoistedLead.length > 0 && !baseHint.includes(hoistedLead)
      ? `${hoistedLead}; ${baseHint}`
      : baseHint;
  return {
    code: resolvedCode,
    expected:
      typeof diagnostic?.expected === 'string'
        ? diagnostic.expected
        : 'the live DevKit service to accept the request',
    hint: resolvedHint,
    detail:
      !attachRootCause || baseDetail.rootCause !== undefined
        ? baseDetail
        : { ...baseDetail, rootCause },
  };
}

function setStartupStage(state: LiveDevDaemonState, stage: LiveDevStartupStage | undefined): void {
  if (isStopped(state) || state.status.startupStage === stage) return;
  state.status = { ...state.status, startupStage: stage };
}

async function synchronizeSessionRecord(
  state: LiveDevDaemonState,
  action: 'publish' | 'check-owner',
): Promise<void> {
  // A stopped owner never publishes again: its record would outlive it.
  if (isStopped(state)) return;
  if (state.sessionWritten) {
    const recorded = await readFile(state.sessionPath, 'utf8').then(
      (raw) => JSON.parse(raw) as unknown,
      () => undefined,
    );
    // Another owner replaced this one (or stop removed the record): never
    // overwrite it. A displaced owner releases its browser and project child.
    if (!sameSessionOwner(state.status, recorded)) {
      if (!isStopped(state)) void stopLiveDaemon(state).catch(() => {});
      return;
    }
  }
  if (action === 'check-owner') return;
  const contents = `${JSON.stringify({
    root: state.root,
    sessionPath: state.sessionPath,
    ...(state.controlToken ? { controlToken: state.controlToken } : {}),
    endpoint: state.status.endpoint,
    pid: state.status.pid,
    revision: state.status.revision,
    loadId: state.status.loadId,
    build: await currentLiveDevBuild(),
    options: {
      headless: state.status.headless,
      backend: state.status.backendRequested,
      rhiCapture: state.rhiCapture,
      gpuPassTiming: state.gpuPassTiming,
      workers: state.requestedWorkers ?? {},
      animation: state.animation,
    },
  } satisfies LiveDevSessionFile)}\n`;
  await mkdir(dirname(state.sessionPath), { recursive: true });
  await writeFileAtomic(state.sessionPath, contents, { mode: 0o600 });
  state.sessionWritten = true;
}

function writeSessionFile(
  state: LiveDevDaemonState,
  action: 'publish' | 'check-owner' = 'publish',
): Promise<void> {
  const next = (state.sessionWrite ?? Promise.resolve())
    .catch(() => {})
    .then(() => synchronizeSessionRecord(state, action));
  state.sessionWrite = next;
  return next;
}

function sessionRealm(session: BrowserCaptureSession): BrowserExecutionTarget['realm'] {
  return session.execution?.realm ?? session.page;
}

export async function waitForFirstFrame(
  session: BrowserCaptureSession,
  timeoutMs: number | null = DEV_EXECUTION_TIMEOUT_MS,
): Promise<boolean> {
  let observation: JSHandle<unknown>;
  try {
    observation = await sessionRealm(session).waitForFunction(
      observeBrowserStartup,
      'frame' as const,
      { timeout: timeoutMs ?? 0 },
    );
  } catch {
    return false;
  }
  const result = await readStartupObservation(observation);
  if (typeof result === 'string') {
    const rootCause = extractRootCause(result);
    const hoistedLead = rootCause === undefined ? undefined : formatRootCauseSummary(rootCause);
    throw Object.assign(
      new Error(
        hoistedLead !== undefined && hoistedLead.length > 0
          ? `live-startup-failed: ${hoistedLead}`
          : `live-startup-failed: ${result}`,
      ),
      {
        code: 'live-startup-failed',
        ...(hoistedLead === undefined || hoistedLead.length === 0 ? {} : { hint: hoistedLead }),
        detail: {
          reason: result,
          ...(rootCause === undefined ? {} : { rootCause }),
        },
      },
    );
  }
  return result === true;
}

async function submittedFrameId(session: BrowserCaptureSession): Promise<number | undefined> {
  return sessionRealm(session).evaluate(
    () => document.querySelector('canvas')?.forgeaxFrameProgress?.submitted?.frameId,
  );
}

async function waitForFrameAfter(
  session: BrowserCaptureSession,
  previous: number | undefined,
  timeoutMs = 120_000,
): Promise<void> {
  await sessionRealm(session).waitForFunction(
    (afterFrameId) =>
      (document.querySelector('canvas')?.forgeaxFrameProgress?.submitted?.frameId ?? 0) >
      afterFrameId,
    previous ?? 0,
    { timeout: timeoutMs },
  );
}

async function waitForFramesAfter(
  session: BrowserCaptureSession,
  count: number,
  perFrameTimeoutMs = 10_000,
): Promise<void> {
  const needed = Math.max(1, Math.trunc(count));
  const timedOut = await sessionRealm(session).evaluate(
    ({ needed: framesNeeded, perFrameTimeoutMs: stallMs }) =>
      new Promise<boolean>((resolveWait) => {
        const readId = () =>
          document.querySelector('canvas')?.forgeaxFrameProgress?.submitted?.frameId ?? 0;
        const startId = readId();
        const targetId = startId + framesNeeded;
        let lastId = startId;
        let done = false;
        let rafId = 0;
        let stallTimer: ReturnType<typeof setTimeout> | undefined;
        const finish = (stalled: boolean) => {
          if (done) return;
          done = true;
          if (stallTimer !== undefined) clearTimeout(stallTimer);
          if (rafId !== 0) cancelAnimationFrame(rafId);
          resolveWait(stalled);
        };
        const resetStallTimer = () => {
          if (stallTimer !== undefined) clearTimeout(stallTimer);
          stallTimer = setTimeout(() => finish(true), stallMs);
        };
        resetStallTimer();
        const tick = () => {
          if (done) return;
          const current = readId();
          if (current >= targetId) {
            finish(false);
            return;
          }
          if (current > lastId) {
            lastId = current;
            resetStallTimer();
          }
          rafId = requestAnimationFrame(tick);
        };
        rafId = requestAnimationFrame(tick);
      }),
    { needed, perFrameTimeoutMs },
  );
  if (timedOut) {
    const error = new Error(
      `Timeout ${perFrameTimeoutMs}ms exceeded waiting for ${needed} submitted frame(s).`,
    );
    error.name = 'TimeoutError';
    throw error;
  }
}

async function waitForProfilerCompletion(
  state: LiveDevDaemonState,
  previousFrame: number | undefined,
  timeoutMs: number,
): Promise<number | undefined> {
  const deadline = Date.now() + timeoutMs;
  let frameId = previousFrame;
  while (Date.now() < deadline) {
    if (state.session === undefined)
      throw bridgeError('live-not-ready', 'The live session closed.');
    await waitForFrameAfter(state.session, frameId);
    frameId = await submittedFrameId(state.session);
    const active = await bridgeEval(state, 'return profiler?.activeCaptureId() ?? null;', 5_000);
    if (active === null || active === undefined) return frameId;
  }
  throw bridgeError(
    'profile-capture-timeout',
    'The live profiler did not finish before the bounded frame window.',
  );
}

/** The recorder cannot attach to a running device; the only path is an owner restart. */
function rhiCaptureDisabledError() {
  return {
    ...commandError(
      'capture-unavailable',
      'This dev session was started without the RHI recorder (`dev status` shows rhiCapture:false), and the recorder cannot attach to a running session. Run `forgeax dev start --rhi-capture true` (it restarts the session; allow a few minutes for build and first frame), reproduce the failing state, then `forgeax rhi capture`.',
      { rhiCapture: false, restart: 'forgeax dev start --rhi-capture true' },
    ),
    expected: 'a dev session started with --rhi-capture true',
  };
}

function rhiCaptureScript(runId: string): string {
  return `return (async () => {
    if (rhiCapture === undefined) return { ok: false, error: { code: 'capture-unavailable', hint: 'Start dev with RHI diagnostics enabled.' } };
    // Software WebGPU can need more than the recorder's 30 s default to
    // snapshot a full live resource set.
    const captured = await rhiCapture.captureFrame({ snapshotTimeoutMs: 120_000 });
    if (!captured.ok) return { ok: false, error: captured.error };
    // Resumable chunked upload: renderer memory stays bounded to a few chunks.
    const uploaded = await rhiCapture.upload(captured.value, { runId: ${JSON.stringify(runId)} });
    if (!uploaded.ok) return { ok: false, error: uploaded.error };
    const submitted = captured.value.submittedFrame;
    const submittedFrame = submitted?.status === 'complete' || submitted?.status === 'remote-complete'
      ? { status: submitted.status, frameId: submitted.receipt.frameId, deviceGeneration: submitted.receipt.deviceGeneration }
      : { status: submitted?.status ?? 'unavailable', reason: submitted?.reason ?? 'frame-unavailable' };
    return { ok: true, value: { ...uploaded.value, source: 'live', runId: ${JSON.stringify(runId)}, submittedFrame } };
  })();`;
}

/**
 * The frame this tape recorded. `frameId` is the host frame counter (the same
 * counter as `dev status` frameId and `forgeaxFrameProgress`), taken from the
 * submit receipt of the recorded frame; the status cache is never reused, since
 * it is refreshed only on a status poll and would repeat across captures.
 */
async function capturedFrame(
  state: LiveDevDaemonState,
  submittedFrame: unknown,
): Promise<{
  readonly frameId: number | undefined;
  readonly frameIdSource: 'capture-receipt' | 'live-progress';
  readonly capturedAt: string;
}> {
  const receipt =
    submittedFrame !== null && typeof submittedFrame === 'object'
      ? Reflect.get(submittedFrame, 'frameId')
      : undefined;
  const capturedAt = new Date().toISOString();
  if (typeof receipt === 'number')
    return { frameId: receipt, frameIdSource: 'capture-receipt', capturedAt };
  const live = state.session === undefined ? undefined : await submittedFrameId(state.session);
  return { frameId: live, frameIdSource: 'live-progress', capturedAt };
}

function assertLiveIdentity(
  state: LiveDevDaemonState,
  args: Record<string, unknown>,
): ReturnType<typeof commandError> | undefined {
  if (args.revision !== undefined && args.revision !== state.status.revision)
    return commandError(
      'live-revision-stale',
      'The runtime changed; inspect the current scene before repeating this operation.',
      { revision: state.status.revision },
    );
  if (typeof args.ref === 'string') {
    const [revision, rawEntity, extra] = args.ref.split('/');
    const entity = Number(rawEntity);
    if (
      extra !== undefined ||
      rawEntity === undefined ||
      !Number.isSafeInteger(entity) ||
      entity < 0
    )
      return commandError('live-reference-invalid', 'Use an unmodified ref returned by dev find.');
    if (revision !== state.status.revision)
      return commandError(
        'live-revision-stale',
        'This entity reference belongs to an older runtime; use dev find again.',
      );
    args.entity = entity;
  }
  return undefined;
}

async function assertRuntimeHealth(
  status: LiveOwnerStatus,
): Promise<ReturnType<typeof commandError> | undefined> {
  const { isExecutionReport } = await import('@forgeax/engine-app');
  const execution = status.execution;
  if (!isExecutionReport(execution) || execution.world.identity !== status.worldIdentity)
    return commandError(
      'live-verification-unavailable',
      'The current execution report is unavailable.',
      {
        revision: status.revision,
      },
    );
  switch (executionHealth(execution)) {
    case 'faulted':
      return commandError(
        'live-runtime-failed',
        'Repair the execution fault before verifying again.',
        {
          execution,
        },
      );
    case 'no-completed-frame':
      return commandError(
        'live-verification-unavailable',
        'No completed Engine frame has been observed.',
      );
    case 'healthy':
      return undefined;
  }
}

async function refreshFrameStatus(state: LiveDevDaemonState): Promise<void> {
  if (state.session === undefined) return;
  const frameId = await submittedFrameId(state.session);
  if (frameId !== undefined) state.status = { ...state.status, frameId };
}

// Close codes shared with packages/app/src/internal/browser-remote-bridge.ts.
const BRIDGE_NOT_OWNER_CLOSE = 4403;
const BRIDGE_DISPLACED_CLOSE = 4409;

function bridgeError(code: string, hint: string): Error & { readonly code: string } {
  const error = new Error(hint) as Error & { code: string };
  error.code = code;
  return error;
}

interface BridgeRequestProgress {
  started: boolean;
  cancelResolve: ((admitted: boolean) => void) | undefined;
}

interface BridgeCall {
  readonly promise: Promise<unknown>;
  readonly started: () => boolean;
  cancel(): Promise<boolean>;
}

function bridgeRequest(
  state: LiveDevDaemonState,
  request:
    | { readonly type: 'eval'; readonly code: string; readonly worldIdentity?: string }
    | { readonly type: 'status' },
  timeoutMs: number | null = 10_000,
): BridgeCall {
  if (state.bridge?.readyState !== WebSocket.OPEN)
    return {
      promise: Promise.reject(
        bridgeError(
          'live-app-bridge-unavailable',
          'The actual App execution bridge is not connected.',
        ),
      ),
      started: () => false,
      cancel: () => Promise.resolve(false),
    };
  const id = state.bridgeNextId++;
  const progress: BridgeRequestProgress = { started: false, cancelResolve: undefined };
  const promise = state.bridgePending
    .open(
      id,
      progress,
      timeoutMs === null
        ? undefined
        : {
            ms: timeoutMs,
            error: () => {
              progress.cancelResolve?.(false);
              return bridgeError(
                'live-app-bridge-timeout',
                'The actual App execution bridge did not answer before the deadline.',
              );
            },
          },
    )
    .then((payload) => {
      if (payload !== null && typeof payload === 'object' && Reflect.get(payload, 'ok') === false) {
        const error = Reflect.get(payload, 'error');
        const failure = operationError(error, 'live-app-eval-failed', 'The App evaluation failed.');
        throw Object.assign(new Error(failure.hint), failure);
      }
      return payload !== null && typeof payload === 'object' && Reflect.get(payload, 'ok') === true
        ? Reflect.get(payload, 'value')
        : payload;
    });
  try {
    state.bridge.send(JSON.stringify({ id, ...request }));
  } catch (cause) {
    state.bridgePending.get(id)?.reject(cause);
  }
  return {
    promise,
    started: () => progress.started,
    cancel: () => {
      const pending = state.bridgePending.get(id);
      if (pending === undefined) return Promise.resolve(true);
      const outcome = new Promise<boolean>((resolve) => {
        pending.cancelResolve = resolve;
      });
      try {
        state.bridge?.send(JSON.stringify({ type: 'cancel', id }));
      } catch {
        pending.cancelResolve?.(true);
        pending.cancelResolve = undefined;
      }
      return outcome;
    },
  };
}

function bridgeCall(
  state: LiveDevDaemonState,
  code: string,
  timeoutMs: number | null = 10_000,
  worldIdentity: string | null = state.status.worldIdentity ?? null,
): BridgeCall {
  return bridgeRequest(
    state,
    {
      type: 'eval',
      code,
      ...(worldIdentity === null ? {} : { worldIdentity }),
    },
    timeoutMs,
  );
}

function bridgeEval(
  state: LiveDevDaemonState,
  code: string,
  timeoutMs: number | null = 10_000,
): Promise<unknown> {
  return bridgeCall(state, code, timeoutMs).promise;
}

type BridgeNotification =
  | { readonly type: 'input-clear' | 'input-lease-open' }
  | {
      readonly type: 'profile-finish';
      readonly worldIdentity: string | undefined;
      readonly captureId: string;
    };

/** Notify the realm out of band. Bridge teardown also clears its input lease. */
function notifyLiveBridge(state: LiveDevDaemonState, message: BridgeNotification): void {
  try {
    if (state.bridge?.readyState === WebSocket.OPEN) state.bridge.send(JSON.stringify(message));
  } catch {
    // Notifications can race transport teardown.
  }
}

function recordedSessionFailure(state: LiveDevDaemonState): string | undefined {
  const report = state.session?.report();
  if (report === undefined) return undefined;
  return report.shaderError?.message ?? report.pageErrors[0] ?? report.consoleErrors[0];
}

function inspectLiveShaderFault(
  session: BrowserCaptureSession,
): Promise<LiveShaderFault | undefined> {
  return inspectLiveShaderFaultImpl(session, sessionRealm);
}

function registerCaptureOutputPath(state: LiveDevDaemonState, outputPath: string): void {
  const resolved = resolve(outputPath);
  if (resolved === state.root || !isFilesystemPathWithin(state.root, resolved)) return;
  const assetsRoot = resolve(state.root, 'assets');
  const srcRoot = resolve(state.root, 'src');
  if (isFilesystemPathWithin(assetsRoot, resolved) || isFilesystemPathWithin(srcRoot, resolved))
    return;
  state.captureOutputPaths.add(resolved);
}

async function refreshBridgeStatus(state: LiveDevDaemonState): Promise<boolean> {
  if (state.bridge?.readyState !== WebSocket.OPEN) {
    state.status = { ...state.status, bridgeConnected: false };
    return false;
  }
  const bridge = state.bridge;
  const value = await bridgeRequest(state, { type: 'status' }).promise;
  if (state.bridge !== bridge || isStopped(state)) return false;
  const record = value as {
    readonly worldIdentity?: unknown;
    readonly execution?: unknown;
    readonly workers?: unknown;
  };
  if (typeof record.worldIdentity !== 'string') {
    const fatal = recordedSessionFailure(state);
    if (fatal !== undefined) throw bridgeError('live-startup-failed', fatal);
    throw bridgeError(
      'live-world-identity-missing',
      'The App bridge did not publish a World identity.',
    );
  }
  const worldReplaced =
    state.status.worldIdentity !== undefined && state.status.worldIdentity !== record.worldIdentity;
  state.status = {
    ...state.status,
    ...(worldReplaced
      ? {
          generation: state.status.generation + 1,
          revision: randomUUID(),
          loadId: randomUUID(),
          error: undefined,
        }
      : {}),
    phase: state.status.phase,
    worldIdentity: record.worldIdentity,
    workers: record.workers as ExecutionSelection | undefined,
    execution: record.execution as ExecutionReport | undefined,
    bridgeConnected: true,
  };
  if (
    state.status.phase === 'waiting' &&
    !state.reloadRequested &&
    state.reloadInFlight === undefined &&
    state.session !== undefined &&
    (await submittedFrameId(state.session)) !== undefined
  )
    state.status = { ...state.status, phase: 'ready', error: undefined };
  if (worldReplaced) await writeSessionFile(state);
  return true;
}

function failedOwnerBridgeError(state: LiveDevDaemonState) {
  if (state.status.shaderError !== undefined) {
    return commandError('live-render-failed', state.status.shaderError.message, {
      revision: state.status.revision,
      shaderError: state.status.shaderError,
    });
  }
  const rootCause = extractRootCause(state.status.errorDetail ?? state.status.error);
  const baseHint = state.status.error ?? 'Project startup failed.';
  const suppressEditHint =
    state.snapshot ||
    isReadOnlyLibraryFailure(state.status.errorDetail) ||
    isReadOnlyLibraryFailure(state.status.error);
  const hint = formatLiveNotReadyHint(
    rootCause,
    baseHint,
    suppressEditHint ? undefined : state.status.phase,
  );
  const compactErrorDetail =
    state.status.errorDetail === undefined
      ? undefined
      : compactLiveFailureErrorDetail(state.status.errorDetail, rootCause);
  return commandError('live-not-ready', hint, {
    ...(compactErrorDetail === undefined ? {} : { errorDetail: compactErrorDetail }),
    ...(rootCause === undefined ? {} : { rootCause }),
  });
}

function isOwnerReloading(state: LiveDevDaemonState): boolean {
  return (
    state.reloadInFlight !== undefined ||
    state.reloadRequested !== false ||
    state.status.phase === 'reloading'
  );
}

function bridgeRefreshError(error: unknown) {
  const code =
    typeof (error as { readonly code?: unknown })?.code === 'string'
      ? (error as { readonly code: string }).code
      : 'live-app-bridge-unavailable';
  const hint =
    error instanceof Error
      ? error.message
      : 'The actual App execution realm is not available for this request.';
  return commandError(code, hint);
}

async function requireCurrentBridge(
  state: LiveDevDaemonState,
  replyFailure: LiveReply,
): Promise<boolean> {
  try {
    if (isStopped(state)) {
      replyFailure(
        409,
        commandError('live-not-running', 'The live owner stopped; run forgeax dev start.'),
      );
      return false;
    }
    if (!(await reconcileProjectInputs(state))) {
      replyFailure(
        409,
        commandError(
          'live-not-ready',
          state.status.error ?? 'Project inputs changed; wait for the new runtime.',
        ),
      );
      return false;
    }
    if (isOwnerReloading(state)) {
      replyFailure(
        409,
        commandError('live-not-ready', 'Project inputs changed; wait for the new runtime.'),
      );
      return false;
    }
    if (state.status.phase === 'failed') {
      replyFailure(409, failedOwnerBridgeError(state));
      return false;
    }
    if (await refreshBridgeStatus(state)) return true;
  } catch (error) {
    replyFailure(409, bridgeRefreshError(error));
    return false;
  }
  replyFailure(
    409,
    commandError(
      'live-app-bridge-unavailable',
      'The actual App execution realm is not connected; wait for dev status to report ready.',
    ),
  );
  return false;
}

type LiveReply = (status: number, value: unknown) => void;

interface LiveOutcome {
  readonly status: number;
  readonly value: unknown;
  /** True once the attempt observed or changed the live instance. */
  readonly admitted: boolean;
}

/** Self-resolving rejections: a reload, a replaced World, or another request still running. */
const LIVE_TRANSIENT_CODES: ReadonlySet<string> = new Set([
  'live-not-ready',
  'live-instance-changed',
  'live-eval-running',
  'run-capture-busy',
  'live-app-bridge-unavailable',
  'live-app-bridge-disconnected',
  'live-reload-cancelled',
]);

function pinnedRevision(args: Record<string, unknown>): string | undefined {
  if (typeof args.revision === 'string') return args.revision;
  return typeof args.ref === 'string' ? args.ref.split('/')[0] : undefined;
}

function outcomeErrorCode(outcome: LiveOutcome): string | undefined {
  const value = outcome.value as { readonly ok?: unknown; readonly error?: { code?: unknown } };
  return value?.ok === false && typeof value.error?.code === 'string'
    ? value.error.code
    : undefined;
}

function outcomeErrorDetail(outcome: LiveOutcome): Record<string, unknown> | undefined {
  const value = outcome.value as { readonly error?: { detail?: unknown } };
  const detail = value?.error?.detail;
  return typeof detail === 'object' && detail !== null
    ? (detail as Record<string, unknown>)
    : undefined;
}

/**
 * A rejection is retried only when repeating it cannot duplicate an effect or
 * change its target: an unadmitted request never touched the instance, and an
 * admitted observation that names no revision targets "the current runtime".
 * A pinned revision is never re-targeted; its disappearance is
 * `live-revision-stale`.
 */
export function retryable(
  outcome: LiveOutcome,
  operation: string,
  args: Record<string, unknown>,
): boolean {
  const code = outcomeErrorCode(outcome);
  if (code === undefined || !LIVE_TRANSIENT_CODES.has(code)) return false;
  if (!outcome.admitted) return true;
  // A look that waited out the game's whole startup budget would only wait it again.
  if (outcomeErrorDetail(outcome)?.startupWaited === true) return false;
  return (
    liveOperationPolicy(operation)?.readiness === 'observe' && pinnedRevision(args) === undefined
  );
}

async function waitForPollTickOrReload(state: LiveDevDaemonState): Promise<void> {
  const delay = new Promise<void>((resolveDelay) =>
    setTimeout(resolveDelay, LIVE_DEV_POLL_INTERVAL_MS),
  );
  const inFlight = state.reloadInFlight;
  if (inFlight !== undefined) {
    await Promise.race([delay, inFlight.catch(() => undefined)]);
    return;
  }
  await delay;
}

/** Wait until the owner can admit a request, a pinned revision is gone, or waiting cannot help. */
async function awaitAdmissibleRuntime(
  state: LiveDevDaemonState,
  pinned: string | undefined,
  deadline: number,
  signal: AbortSignal,
): Promise<'ready' | 'stale' | 'settled'> {
  // One reopen per request: a page that cannot keep a bridge ends at the deadline.
  let reopened = false;
  for (;;) {
    await waitForPollTickOrReload(state);
    if (signal.aborted || isStopped(state)) return 'settled';
    if (pinned !== undefined && state.status.revision !== pinned) return 'stale';
    // An evaluation past its caller wait ends only when its realm returns.
    if (state.evaluation?.continuing === true) return 'settled';
    const replacing = state.reloadInFlight !== undefined || state.reloadRequested;
    if (!replacing && state.status.phase === 'failed') {
      // Unreadable inputs stay with the input poller and its duty budget.
      if (state.inputs === undefined) return 'settled';
      // Otherwise a failure is terminal unless its inputs changed;
      // reconciliation starts that replacement and the wait continues.
      if (await reconcileProjectInputs(state)) return 'settled';
    }
    if (!replacing) reopened = (await advanceWaitingBridge(state, reopened)) || reopened;
    if (
      !replacing &&
      state.status.phase === 'ready' &&
      state.evaluation === undefined &&
      !state.captureRunning
    )
      return 'ready';
    if (Date.now() >= deadline) return 'settled';
  }
}

/**
 * A page normally reconnects its bridge within a few seconds (1 s backoff).
 * A page that stays disconnected (closed, crashed, or navigated away) never
 * will; reopen it through the ordinary reload instead of waiting out the
 * caller's whole readiness budget. Reload reads the same inputs, so the
 * replacement serves the same project; pinned requests end as stale.
 */
const LIVE_BRIDGE_REOPEN_MS = 5_000;

/** Returns whether this call reopened the page. */
async function advanceWaitingBridge(
  state: LiveDevDaemonState,
  reopened: boolean,
): Promise<boolean> {
  // `waiting` advances to `ready` only through a bridge status refresh, as a
  // `dev status` probe would perform; one outstanding probe is enough.
  if (state.status.phase === 'waiting' && state.bridgePending.size === 0)
    await refreshBridgeStatus(state).catch(() => false);
  return !reopened && reopenLostBridge(state);
}

function reopenLostBridge(state: LiveDevDaemonState): boolean {
  if (state.bridgeLostAt === undefined || state.bridge !== undefined) return false;
  if (state.session === undefined || state.status.phase !== 'waiting') return false;
  if (Date.now() - state.bridgeLostAt < LIVE_BRIDGE_REOPEN_MS) return false;
  state.bridgeLostAt = undefined;
  void reloadSession(state).catch(() => undefined);
  return true;
}

function withWaited(outcome: LiveOutcome, waitedMs: number): LiveOutcome {
  const value = outcome.value as {
    readonly ok?: unknown;
    readonly value?: unknown;
    readonly error?: { readonly detail?: unknown };
  };
  if (value?.ok === true && value.value !== null && typeof value.value === 'object')
    return { ...outcome, value: { ...value, value: { ...value.value, waitedMs } } };
  if (value?.ok === false && value.error !== undefined) {
    const detail =
      value.error.detail !== null && typeof value.error.detail === 'object'
        ? value.error.detail
        : {};
    return {
      ...outcome,
      value: { ...value, error: { ...value.error, detail: { ...detail, waitedMs } } },
    };
  }
  return outcome;
}

/**
 * Run one live operation, absorbing self-resolving readiness states within
 * `budgetMs`. The final attempt after waiting reports the settled state with
 * the operation's own structured error.
 */
async function runWhenReady(
  state: LiveDevDaemonState,
  operation: string,
  args: Record<string, unknown>,
  budgetMs: number,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<LiveOutcome> {
  const startedAt = Date.now();
  const deadline = startedAt + budgetMs;
  const caller = new AbortController();
  const onClose = () => caller.abort();
  response.once('close', onClose);
  try {
    const remaining = () => Math.max(0, deadline - Date.now());
    const run = () =>
      runLiveOperation(
        state,
        operation,
        args,
        request,
        response,
        caller.signal,
        resolveLookStartupWaitMs(remaining(), budgetMs),
      );
    let outcome = await run();
    let waited = false;
    while (budgetMs > 0 && retryable(outcome, operation, args)) {
      waited = true;
      const settled = await awaitAdmissibleRuntime(
        state,
        pinnedRevision(args),
        deadline,
        caller.signal,
      );
      if (caller.signal.aborted) return outcome;
      if (settled === 'stale') {
        outcome = {
          status: 409,
          admitted: false,
          value: rejectCommand(
            commandError(
              'live-revision-stale',
              'The runtime was replaced while this request waited; inspect the current runtime before repeating it.',
              { revision: state.status.revision },
            ),
          ),
        };
        break;
      }
      outcome = await run();
      if (settled === 'settled' || Date.now() >= deadline) break;
    }
    return waited ? withWaited(outcome, Date.now() - startedAt) : outcome;
  } finally {
    response.off('close', onClose);
  }
}

function rejectBridgePending(state: LiveDevDaemonState, error: unknown): void {
  for (const pending of state.bridgePending.values()) {
    pending.cancelResolve?.(false);
    pending.reject(error);
  }
}

function installBridgeRelay(state: LiveDevDaemonState): void {
  const server = state.server;
  if (server === undefined) return;
  const bridgeServer = new WebSocketServer({ noServer: true });
  state.bridgeServer = bridgeServer;
  server.on('upgrade', (request, socket, head) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    if (url.pathname !== '/bridge') {
      socket.destroy();
      return;
    }
    bridgeServer.handleUpgrade(request, socket, head, (client) => {
      // Every page the project's Vite serves dials this relay. Only the owner
      // page may replace the bridge; others are told once and keep running.
      if (url.searchParams.get(LIVE_BRIDGE_OWNER_PARAM) !== state.bridgeToken) {
        client.close(BRIDGE_NOT_OWNER_CLOSE, 'live-bridge-not-owner');
        return;
      }
      bridgeServer.emit('connection', client, request);
    });
  });
  bridgeServer.on('connection', (client: WebSocket) => {
    // A newer owner page (same token) takes over for good: the displaced page
    // must not retry, and its close handler no longer owns the pending calls.
    if (state.bridge !== undefined) {
      state.bridge.close(BRIDGE_DISPLACED_CLOSE, 'live-bridge-displaced');
      rejectBridgePending(
        state,
        bridgeError(
          'live-app-bridge-disconnected',
          'A newer owner page replaced the App execution bridge.',
        ),
      );
    }
    state.bridge = client;
    state.bridgeLostAt = undefined;
    state.status = { ...state.status, bridgeConnected: true };
    client.on('message', (raw) => {
      if (state.bridge !== client) return;
      let message: {
        readonly type?: string;
        readonly id?: number;
        readonly payload?: unknown;
        readonly admitted?: boolean;
      };
      try {
        message = JSON.parse(String(raw)) as typeof message;
      } catch {
        return;
      }
      const id = message.id;
      if (id === undefined || !Number.isSafeInteger(id)) return;
      const pending = state.bridgePending.get(id);
      if (pending === undefined) return;
      if (message.type === 'started') {
        pending.started = true;
        return;
      }
      if (message.type === 'canceled') {
        const admitted = message.admitted === true;
        pending.cancelResolve?.(admitted);
        pending.cancelResolve = undefined;
        if (!admitted) {
          pending.reject(
            bridgeError(
              'live-eval-cancelled-before-execution',
              'The evaluation was cancelled before it started.',
            ),
          );
        } else {
          pending.started = true;
        }
        return;
      }
      if (message.type !== 'result') return;
      pending.cancelResolve?.(true);
      pending.resolve(message.payload);
    });
    client.on('close', () => {
      if (state.bridge !== client) return;
      state.bridge = undefined;
      state.bridgeLostAt = Date.now();
      state.status = {
        ...state.status,
        bridgeConnected: false,
        phase: state.status.phase === 'ready' ? 'waiting' : state.status.phase,
      };
      rejectBridgePending(
        state,
        bridgeError(
          'live-app-bridge-disconnected',
          'The actual App execution bridge disconnected.',
        ),
      );
    });
    client.on('error', () => undefined);
  });
}

function liveArtifactDirectory(revision: string): string {
  return resolve(
    process.env.XDG_DATA_HOME ??
      (process.platform === 'darwin'
        ? resolve(homedir(), 'Library/Application Support')
        : process.platform === 'win32'
          ? (process.env.LOCALAPPDATA ?? resolve(homedir(), 'AppData/Local'))
          : resolve(homedir(), '.local/share')),
    'ForgeaX/artifacts',
    revision,
  );
}

type ProjectProcessMode = 'keep' | 'in-place' | 'replace';

/** A kept project host already serves this generation; in-place refreshes it without restart. */
async function ensureProjectProcess(
  state: LiveDevDaemonState,
  mode: ProjectProcessMode = 'replace',
): Promise<'keep' | 'in-place' | 'replaced'> {
  if (mode === 'keep') return 'keep';
  if (mode === 'in-place') {
    const outcome = await traceDevStartup('project-process-refresh', () =>
      refreshProjectProcess(state, state.status.generation),
    );
    if (outcome === 'ready') return 'in-place';
  }
  await traceDevStartup('project-process-ready', () =>
    replaceProjectProcess(state, state.status.generation),
  );
  return 'replaced';
}

async function finalizeOpenedSessionStatus(
  state: LiveDevDaemonState,
  session: BrowserCaptureSession,
  connected: boolean,
): Promise<void> {
  if (!connected) {
    const firstError = recordedSessionFailure(state);
    const shaderError = session.report().shaderError;
    state.status = {
      ...state.status,
      phase: firstError !== undefined ? 'failed' : 'waiting',
      startupStage: undefined,
      url: session.url,
      frameId: await submittedFrameId(session),
      ...(shaderError === undefined ? {} : { shaderError }),
      error:
        firstError ??
        'live-app-bridge-unavailable: the actual App execution realm has not connected',
    };
    return;
  }
  const shaderFault = await inspectLiveShaderFault(session);
  if (shaderFault !== undefined) {
    state.status = {
      ...state.status,
      phase: 'failed',
      startupStage: undefined,
      url: session.url,
      frameId: await submittedFrameId(session),
      ...(shaderFault.shaderError === undefined ? {} : { shaderError: shaderFault.shaderError }),
      error: shaderFault.hint,
    };
    return;
  }
  state.revisionConflictRetries = 0;
  state.lastConflictFailureAt = undefined;
  state.status = {
    ...state.status,
    phase: state.reloadRequested ? 'reloading' : 'ready',
    startupStage: undefined,
    shaderError: undefined,
    error: undefined,
    errorDetail: undefined,
    url: session.url,
    frameId: await submittedFrameId(session),
  };
}

function formatLiveFailureSummary(error: unknown): string {
  if (error instanceof Error) {
    const code = (error as { readonly code?: unknown }).code;
    const hint = (error as { readonly hint?: unknown }).hint;
    if (
      typeof code === 'string' &&
      typeof hint === 'string' &&
      hint.length > 0 &&
      error.message.startsWith(hint)
    ) {
      return error.message;
    }
  }
  return failureSummary(error);
}

function releaseUnusedBrowserInBackground(state: LiveDevDaemonState): void {
  const unused = state.browser;
  if (unused === undefined || state.session !== undefined) return;
  state.browser = undefined;
  const closing = unused.close().catch(() => undefined);
  const previous = state.pendingBrowserClose;
  const combined =
    previous === undefined ? closing : Promise.allSettled([previous, closing]).then(() => {});
  state.pendingBrowserClose = combined;
  void combined.finally(() => {
    if (state.pendingBrowserClose === combined) state.pendingBrowserClose = undefined;
  });
}

async function handleOpenSessionError(
  state: LiveDevDaemonState,
  error: unknown,
  stopped: () => boolean,
  projectMode: ProjectProcessMode | undefined,
): Promise<void> {
  if (stopped()) {
    await stopProjectProcess(state);
    return;
  }
  const structuredError = serializeProjectChildError(error);
  const summary = formatLiveFailureSummary(error);
  const superseded = await inputsSuperseded(state);
  const retryConflict =
    !superseded &&
    !state.snapshot &&
    isSourceRevisionConflictError(error) &&
    state.revisionConflictRetries < 2;
  const keepWarmHost =
    projectMode === 'in-place' && projectHostAlive(state) && state.projectReply === undefined;
  if (superseded || retryConflict) {
    if (!keepWarmHost) await stopProjectProcess(state);
    state.revisionConflictRetries = retryConflict ? state.revisionConflictRetries + 1 : 0;
    state.reloadRequested ||= 'inputs';
    state.status = {
      ...state.status,
      phase: 'reloading',
      error: `${LIVE_STARTUP_SUPERSEDED}: ${summary}`,
      errorDetail: structuredError,
    };
    await writeSessionFile(state);
    return;
  }
  if (!keepWarmHost) {
    await stopProjectProcess(state);
    if (state.session !== undefined) {
      await state.session.close().catch(() => undefined);
      state.session = undefined;
    }
  }
  if (state.inputs === undefined && !state.snapshot && !stopped()) {
    state.inputs = await checkProjectInputs(state).catch(() => undefined);
  }
  state.revisionConflictRetries = 0;
  state.lastConflictFailureAt = isSourceRevisionConflictError(error) ? Date.now() : undefined;
  state.status = {
    ...state.status,
    phase: 'failed',
    startupStage: undefined,
    error: summary,
    errorDetail: structuredError,
  };
  await writeSessionFile(state);
  if (!keepWarmHost) releaseUnusedBrowserInBackground(state);
}

function isWarmSessionOpen(session: BrowserCaptureSession | undefined): boolean {
  return (
    session?.reload !== undefined &&
    !(typeof session.page.isClosed === 'function' && session.page.isClosed())
  );
}

async function ensureSessionBrowserCapture(
  state: LiveDevDaemonState,
  stopped: () => boolean,
): Promise<void> {
  if (state.browser !== undefined) return;
  const { createBrowserCapture } = await traceDevStartup(
    'browser-module-import',
    () => import('./browser-capture.js'),
  );
  if (stopped()) return;
  state.browser ??= createBrowserCapture(state.executionRoot, { retainBrowser: true });
}

async function openOrReloadBrowserSession(
  state: LiveDevDaemonState,
  options: {
    readonly reuseSession?: boolean;
    readonly projectOutcome: 'keep' | 'in-place' | 'replaced';
    readonly revision: string;
    readonly nextPageUrl: string | undefined;
  },
): Promise<boolean> {
  const { reuseSession, projectOutcome, revision, nextPageUrl } = options;
  if (
    reuseSession === true &&
    projectOutcome !== 'replaced' &&
    nextPageUrl !== undefined &&
    isWarmSessionOpen(state.session) &&
    state.session?.reload !== undefined
  ) {
    try {
      const reloadSessionInPlace = state.session.reload;
      await traceDevStartup('browser-reload-in-place', () =>
        reloadSessionInPlace(nextPageUrl, { outputDir: liveArtifactDirectory(revision) }),
      );
      return true;
    } catch {
      // Page crashed, closed, or failed in-place navigation; fall back to a fresh page.
      await state.session?.close().catch(() => undefined);
      state.session = undefined;
    }
  } else if (state.session !== undefined) {
    await state.session.close().catch(() => undefined);
    state.session = undefined;
  }
  const browser = state.browser;
  if (browser === undefined) return false;
  state.session = await traceDevStartup('browser-open', () =>
    browser.open({
      backend: state.status.backendRequested,
      headless: state.status.headless,
      launchProfile: 'development',
      ...ciCaptureViewport(),
      outputDir: liveArtifactDirectory(revision),
      ...(nextPageUrl === undefined ? {} : { serverUrl: nextPageUrl }),
    }),
  );
  return false;
}

function attachSnapshotSessionListeners(
  state: LiveDevDaemonState,
  activeSession: BrowserCaptureSession,
  stopped: () => boolean,
): void {
  const append = (level: string, text: string) => {
    state.logs.push({ sequence: ++state.logSequence, level, text: text.slice(0, 4096) });
    if (state.logs.length > 100) state.logs.shift();
  };
  activeSession.page.on('console', (message) => append(message.type(), message.text()));
  activeSession.page.on('pageerror', (error) => append('error', error.message));
  activeSession.page.on('close', () => {
    if (!stopped() && state.reloadInFlight === undefined)
      state.status = { ...state.status, phase: 'failed', error: 'run-page-lost' };
  });
}

function applyBrowserReportToStatus(
  state: LiveDevDaemonState,
  activeSession: BrowserCaptureSession,
): void {
  const browserReport = activeSession.report();
  state.status = {
    ...state.status,
    backend: browserReport.backend,
    fallbackReason: browserReport.fallbackReason,
    carrier: browserReport.carrier,
  };
}

/**
 * Opens the page of a new generation. `projectMode: 'keep'` reuses the running
 * project host unchanged; `'in-place'` asks the running host to refresh
 * edited modules/packs without restarting Node/Vite, falling back to full
 * replacement on structural changes. When `reuseSession` is true and the host
 * stayed on the same server, reloads the existing Playwright Page in place to
 * keep Chromium's GPU process, WebGPU adapter, and WGSL shader cache warm.
 */
async function openSession(
  state: LiveDevDaemonState,
  options: {
    readonly projectMode?: ProjectProcessMode;
    readonly reuseSession?: boolean;
  } = {},
): Promise<void> {
  const stopped = () => state.status.phase === 'stopped';
  if (stopped()) return;
  const loadId = randomUUID();
  const revision = randomUUID();
  state.status = {
    ...state.status,
    revision,
    loadId,
    generation: state.status.generation + 1,
    phase: 'starting',
    startupStage: options.projectMode === 'keep' ? 'launching-browser' : 'building-packs',
    bridgeConnected: false,
    worldIdentity: undefined,
    frameId: undefined,
    workers: undefined,
    execution: undefined,
    backend: 'unknown',
    fallbackReason: undefined,
    carrier: 'private-browser',
    shaderError: undefined,
    errorDetail: undefined,
    // Keep a superseded predecessor's cause visible until this generation is ready.
    error: state.status.error?.startsWith(LIVE_STARTUP_SUPERSEDED) ? state.status.error : undefined,
  };
  await writeSessionFile(state);
  try {
    let projectFailed = false;
    const aborted = () => stopped() || projectFailed;
    const projectPromise = ensureProjectProcess(state, options.projectMode).catch((error) => {
      projectFailed = true;
      throw error;
    });
    const prepareBrowser = async () => {
      if (state.browser !== undefined || aborted()) return;
      await ensureSessionBrowserCapture(state, aborted);
      if (aborted()) return;
      if (state.status.headless) {
        await traceDevStartup(
          'browser-warmup',
          () =>
            state.browser?.warmup?.({
              backend: state.status.backendRequested,
              headless: state.status.headless,
              launchProfile: 'development',
              ...ciCaptureViewport(),
            }) ?? Promise.resolve(),
        );
        if (projectFailed && state.session === undefined && state.status.phase === 'failed') {
          releaseUnusedBrowserInBackground(state);
        }
      }
    };
    const [projectOutcome] = await Promise.all([projectPromise, prepareBrowser()]);
    if (stopped()) return;
    setStartupStage(state, 'launching-browser');
    await ensureSessionBrowserCapture(state, stopped);
    if (stopped()) return;
    state.bridgeToken = randomUUID();
    // Only a bridge this new page opened and then lost is reopened.
    state.bridgeLostAt = undefined;
    const nextPageUrl =
      state.projectUrl === undefined
        ? undefined
        : ownerPageUrl(state.projectUrl, state.bridgeToken, state.gpuPassTiming);
    const reloadedInPlace = await openOrReloadBrowserSession(state, {
      ...(options.reuseSession === undefined ? {} : { reuseSession: options.reuseSession }),
      projectOutcome,
      revision,
      nextPageUrl,
    });
    state.reloadPageOpened = true;
    if (stopped()) {
      await state.session?.close();
      return;
    }
    const activeSession = state.session;
    if (activeSession === undefined) return;
    if (state.snapshot && !reloadedInPlace) {
      attachSnapshotSessionListeners(state, activeSession, stopped);
    }
    applyBrowserReportToStatus(state, activeSession);
    if (!state.status.headless) await activeSession.page.bringToFront();
    const startupPolicy = await readStartupBudget(state.executionRoot, DEV_EXECUTION_TIMEOUT_MS);
    if (!startupPolicy.ok) throw startupPolicy.error;
    setStartupStage(state, 'waiting-first-frame');
    const firstFrame = await traceDevStartup('first-frame', () =>
      waitForFirstFrame(activeSession, startupPolicy.value),
    );
    if (stopped()) return;
    setStartupStage(state, 'connecting-bridge');
    const connected =
      firstFrame &&
      (await traceDevStartup('bridge-status', () => refreshBridgeStatus(state).catch(() => false)));
    if (stopped()) return;
    await finalizeOpenedSessionStatus(state, activeSession, connected);
  } catch (error) {
    await handleOpenSessionError(state, error, stopped, options.projectMode);
    return;
  }
  await writeSessionFile(state);
}

async function inputsSuperseded(state: LiveDevDaemonState): Promise<boolean> {
  if (state.snapshot || state.inputs === undefined) return false;
  try {
    const latest = await checkProjectInputs(state);
    return !isStopped(state) && latest !== state.inputs;
  } catch {
    // Unreadable inputs keep the original startup failure; the input poller
    // reports and retries them through its existing owner.
    return false;
  }
}

/**
 * Replaces the page and project child with the current inputs. `pageOnly` keeps a
 * running project child whose inputs are still current and opens only a fresh page
 * in the warm browser; any change, or a reload already under way, replaces both.
 */
function nextReloadReason(state: LiveDevDaemonState): 'inputs' | 'explicit' {
  return state.reloadRequested === 'inputs' ? 'inputs' : 'explicit';
}

async function reloadSession(
  state: LiveDevDaemonState,
  options: {
    readonly pageOnly?: boolean;
    readonly coldRebuild?: boolean;
    readonly reason?: 'startup' | 'inputs' | 'explicit';
    readonly observedInputs?: string;
  } = {},
): Promise<void> {
  const incoming = options.reason ?? 'explicit';
  if (state.reloadInFlight !== undefined) {
    // An explicit `dev reload` arriving while a file-watcher input reload is
    // already compiling/booting before its replacement page has opened is
    // satisfied once that reload settles cleanly on the exact latest disk
    // inputs; avoid killing the freshly built server for an identical second
    // cold reload. Initial startup, `--rebuild`, and already-opened reloads stay explicit.
    if (options.coldRebuild === true) {
      state.coldRebuildRequested = true;
      state.reloadRequested = 'explicit';
    } else if (incoming === 'inputs') {
      state.reloadRequested ||= 'inputs';
    } else {
      const canCoalesce =
        state.activeReloadReason === 'inputs' &&
        !state.reloadPageOpened &&
        state.reloadRequested !== 'explicit';
      state.reloadRequested = canCoalesce ? 'coalesce-if-current' : 'explicit';
    }
    return state.reloadInFlight;
  }
  const operation = (async () => {
    let pageOnly = options.pageOnly === true;
    let coldRebuild = options.coldRebuild === true;
    let reason: 'startup' | 'inputs' | 'explicit' = incoming;
    let observedInputs = options.observedInputs;
    do {
      state.activeReloadReason = reason;
      state.reloadRequested = false;
      state.coldRebuildRequested = false;
      await reloadSessionOwned(state, pageOnly, observedInputs, coldRebuild);
      pageOnly = false;
      coldRebuild = state.coldRebuildRequested;
      observedInputs = undefined;
      reason = nextReloadReason(state);
    } while (state.reloadRequested && state.status.phase !== 'stopped');
  })();
  state.reloadInFlight = operation.finally(() => {
    state.reloadInFlight = undefined;
  });
  return state.reloadInFlight;
}

/** The running project child process is still alive and reachable over stdin. */
function projectChildAlive(state: LiveDevDaemonState): boolean {
  const child = state.projectProcess;
  return (
    child !== undefined &&
    child.exitCode == null &&
    child.signalCode == null &&
    child.stdin?.writable === true
  );
}

/** True when either the in-process project host or the child project process is alive. */
function projectHostAlive(state: LiveDevDaemonState): boolean {
  return state.inProcessProject !== undefined || projectChildAlive(state);
}

/** The running project host still serves the inputs this reload scanned. */
function projectChildServes(state: LiveDevDaemonState, served: unknown): boolean {
  if (served === undefined || served !== state.inputs) return false;
  if (state.inProcessProject !== undefined) return true;
  const child = state.projectProcess;
  return child !== undefined && child.exitCode === null && child.signalCode === null;
}

function dischargeCoveredReloadRequest(state: LiveDevDaemonState, current: boolean): boolean {
  const accepted =
    state.status.bridgeConnected &&
    state.status.frameId !== undefined &&
    state.status.error === undefined;
  const coverable =
    state.reloadRequested === 'inputs' || state.reloadRequested === 'coalesce-if-current';
  // Do not discharge a pending reload request while compilation/browser startup
  // is still pending or failed, even if an edit has reverted to the old baseline.
  if (current && ((accepted && coverable) || state.reloadRequested === 'coalesce-if-current')) {
    if (accepted) {
      logLiveInputTiming({
        stage: 'input-reload-covered',
        acceptedVersion: state.inputs,
        inputPathCount: state.projectInputPaths?.length,
        coveredRequest: state.reloadRequested,
      });
    }
    state.reloadRequested = false;
  }
  return accepted;
}

async function inputsChangedDuringTeardown(
  state: LiveDevDaemonState,
  served: string | undefined,
  keepProject: boolean,
  hadAsyncTeardown: boolean,
): Promise<boolean> {
  // A second edit can arrive while the old project process or browser page is
  // being torn down. Skip the redundant scan when teardown did no async work.
  if (!hadAsyncTeardown || (served === undefined && state.activeReloadReason === 'startup'))
    return false;
  const latestInputs = await checkProjectInputs(state);
  if (latestInputs === state.inputs) return false;
  if (keepProject) await stopProjectProcess(state);
  state.inputs = latestInputs;
  state.reloadRequested ||= 'inputs';
  return true;
}

function canReuseBrowserSessionForReload(
  state: LiveDevDaemonState,
  keepProject: boolean,
  tryInPlace: boolean,
): boolean {
  return (keepProject || tryInPlace) && !state.snapshot && isWarmSessionOpen(state.session);
}

async function teardownPreviousReloadState(
  state: LiveDevDaemonState,
  keepProject: boolean,
  tryInPlace: boolean,
  canReuseSession: boolean,
): Promise<void> {
  rejectBridgePending(
    state,
    bridgeError('live-reload-cancelled', 'The previous App execution was destroyed by reload.'),
  );
  state.bridge?.close();
  state.bridge = undefined;
  state.bridgeLostAt = undefined;
  if (!keepProject && !tryInPlace) await stopProjectProcess(state);
  if (!canReuseSession) {
    await state.session?.close();
    state.session = undefined;
  }
  state.evaluation = undefined;
}

function hasAsyncReloadTeardown(
  state: LiveDevDaemonState,
  keepProject: boolean,
  tryInPlace: boolean,
  canReuseSession: boolean,
): boolean {
  return (
    (!keepProject && !tryInPlace && projectHostAlive(state)) ||
    (!canReuseSession && state.session !== undefined)
  );
}

async function resolveReloadInputs(
  state: LiveDevDaemonState,
  observedInputs: string | undefined,
): Promise<boolean> {
  try {
    state.inputs =
      observedInputs ??
      (await traceDevStartup('input-scan-before-reload', () => checkProjectInputs(state)));
    return true;
  } catch (error) {
    failProjectInputs(state, error);
    return false;
  }
}

function selectReloadPlan(
  state: LiveDevDaemonState,
  pageOnly: boolean,
  served: string | undefined,
  coldRebuild: boolean,
): {
  readonly keepProject: boolean;
  readonly tryInPlace: boolean;
  readonly canReuseSession: boolean;
} {
  const keepProject = !coldRebuild && pageOnly && projectChildServes(state, served);
  if (served !== undefined && state.inputs !== served) state.revisionConflictRetries = 0;
  const tryInPlace = !coldRebuild && !keepProject && !state.snapshot && projectHostAlive(state);
  const canReuseSession =
    !coldRebuild && canReuseBrowserSessionForReload(state, keepProject, tryInPlace);
  return { keepProject, tryInPlace, canReuseSession };
}

async function reloadSessionOwned(
  state: LiveDevDaemonState,
  pageOnly = false,
  observedInputs?: string,
  coldRebuild = false,
): Promise<void> {
  if (state.status.phase === 'stopped') return;
  const served = state.inputs;
  setStartupStage(state, 'scanning-inputs');
  if (!(await resolveReloadInputs(state, observedInputs))) return;
  const { keepProject, tryInPlace, canReuseSession } = selectReloadPlan(
    state,
    pageOnly,
    served,
    coldRebuild,
  );
  if (isStopped(state)) return;
  state.observation = undefined;
  state.status = {
    ...state.status,
    phase: 'reloading',
    generation: state.status.generation + 1,
    revision: randomUUID(),
    loadId: randomUUID(),
  };
  await writeSessionFile(state);
  const hadAsyncTeardown = hasAsyncReloadTeardown(state, keepProject, tryInPlace, canReuseSession);
  await teardownPreviousReloadState(state, keepProject, tryInPlace, canReuseSession);
  if (await inputsChangedDuringTeardown(state, served, keepProject, hadAsyncTeardown)) return;
  // This replacement will compile the version confirmed by both input scans.
  if (!keepProject && state.reloadRequested === 'inputs') state.reloadRequested = false;
  state.reloadPageOpened = false;
  await openSession(state, {
    projectMode: selectReloadProjectMode(keepProject, tryInPlace),
    reuseSession: canReuseSession,
  });
  const current = await reconcileProjectInputs(state);
  const accepted = dischargeCoveredReloadRequest(state, current);
  if (current && accepted && !state.reloadRequested && state.status.phase === 'reloading')
    state.status = { ...state.status, phase: 'ready', startupStage: undefined };
  await writeSessionFile(state);
}

function isStopped(state: LiveDevDaemonState): boolean {
  return state.status.phase === 'stopped';
}

function checkProjectInputs(state: LiveDevDaemonState): Promise<string> {
  if (state.snapshot) return Promise.resolve(state.inputSnapshot?.version ?? 'snapshot-not-ready');
  const paths = state.projectInputPaths;
  // Share only a scan of the same compiler scope. Backend readiness can adopt
  // its narrower scope while a broad startup/status scan is still in flight.
  if (state.inputCheck !== undefined && state.inputCheck.paths === paths)
    return state.inputCheck.result;
  const check: NonNullable<LiveDevDaemonState['inputCheck']> = {
    paths,
    result: (async () => {
      try {
        const version = await readLiveProjectInputs(state.root, paths, state.captureOutputPaths);
        if (paths === state.projectInputPaths) return version;
      } catch (error) {
        if (paths === state.projectInputPaths) throw error;
      }
      logLiveInputTiming({
        stage: 'superseded-scan',
        previousPathCount: paths?.length,
        currentPathCount: state.projectInputPaths?.length,
      });
      return checkProjectInputs(state);
    })().finally(() => {
      if (state.inputCheck === check) state.inputCheck = undefined;
    }),
  };
  state.inputCheck = check;
  return check.result;
}

function failProjectInputs(state: LiveDevDaemonState, error: unknown): void {
  if (isStopped(state)) return;
  state.inputs = undefined;
  state.status = {
    ...state.status,
    phase: 'failed',
    startupStage: undefined,
    error: `live-inputs-unavailable: ${error instanceof Error ? error.message : String(error)}`,
  };
}

async function reconcileProjectInputs(state: LiveDevDaemonState): Promise<boolean> {
  if (state.snapshot) return !isStopped(state);
  if (isStopped(state)) return false;
  // The initial owner is still publishing its control session. A status query
  // has no accepted input baseline to replace and must not start another owner.
  if (
    state.status.phase === 'starting' &&
    state.inputs === undefined &&
    state.reloadInFlight === undefined
  )
    return false;
  // An explicit reconcile already observes the latest disk state; cancel any
  // armed watcher debounce timer so it does not trigger a redundant scan mid-reload.
  state.inputWatcher?.cancelPending();
  try {
    const inputs = await checkProjectInputs(state);
    if (isStopped(state)) return false;
    const recoverConflict =
      state.status.phase === 'failed' &&
      state.reloadInFlight === undefined &&
      isSourceRevisionConflictError(state.status.error) &&
      (state.lastConflictFailureAt === undefined ||
        Date.now() - state.lastConflictFailureAt >= 500);
    if (inputs === state.inputs && !recoverConflict) return true;
    if (recoverConflict) {
      state.revisionConflictRetries = 0;
      state.lastConflictFailureAt = undefined;
    }
    const phase = state.status.phase;
    state.status = { ...state.status, phase: 'reloading' };
    if (state.reloadInFlight !== undefined) {
      if (!state.reloadRequested)
        logLiveInputTiming({
          stage: 'input-reload-requested',
          phase,
          previousVersion: state.inputs,
          observedVersion: inputs,
          inputPathCount: state.projectInputPaths?.length,
        });
      state.reloadRequested ||= 'inputs';
    } else
      void reloadSession(state, { reason: 'inputs', observedInputs: inputs }).catch((error) =>
        failProjectInputs(state, error),
      );
  } catch (error) {
    failProjectInputs(state, error);
  }
  return false;
}

function startProjectInputWatcher(state: LiveDevDaemonState): void {
  state.inputWatcher?.close();
  const deferFallbackPoll = (): void => {
    if (isStopped(state)) return;
    if (state.inputTimer !== undefined) clearTimeout(state.inputTimer);
    // While real filesystem events are arriving, push the fallback safety-net
    // poll out so rapid multi-file edit bursts never collide mid-burst with a poll.
    pollProjectInputs(state, 2_000);
  };
  state.inputWatcher = createDebouncedProjectWatcher(
    state.root,
    () => {
      if (!isStopped(state)) {
        deferFallbackPoll();
        void reconcileProjectInputs(state);
      }
    },
    {
      debounceMs: LIVE_INPUT_WATCH_DEBOUNCE_MS,
      ignoredPaths: state.captureOutputPaths,
      onActivity: deferFallbackPoll,
    },
  );
  // Keep a lightweight fallback reconciliation loop so external symlinks or
  // platform watcher drops still converge; direct commands also reconcile on demand.
  pollProjectInputs(state, 1_000);
}

function pollProjectInputs(state: LiveDevDaemonState, delayMs = 1_000): void {
  const baseDelayMs = 1_000;
  const maxDelayMs = 5_000;
  if (state.inputTimer !== undefined) clearTimeout(state.inputTimer);
  // Event delivery is not an authority. Poll even with no CLI requests, and
  // check again around operations and reload before publishing success.
  state.inputTimer = setTimeout(() => {
    const started = performance.now();
    const cpu = process.cpuUsage();
    const reloadingBefore = state.reloadInFlight !== undefined;
    void reconcileProjectInputs(state).finally(() => {
      if (isStopped(state)) return;
      // When the in-process project host is rebuilding during a poll tick,
      // process CPU and wall time reflect Vite/Pack compilation rather than
      // idle input scanning; keep the base fallback cadence and cap backoff so
      // watcher-unavailable background refreshes always converge promptly.
      if (reloadingBefore || state.reloadInFlight !== undefined) {
        pollProjectInputs(state, baseDelayMs);
        return;
      }
      const spent = process.cpuUsage(cpu);
      const costMs = Math.max(performance.now() - started, (spent.user + spent.system) / 1_000);
      pollProjectInputs(state, Math.min(maxDelayMs, Math.max(baseDelayMs, costMs * 20)));
    });
  }, delayMs);
  state.inputTimer.unref();
}

async function stopProjectProcess(state: LiveDevDaemonState): Promise<void> {
  const inProcess = state.inProcessProject;
  state.inProcessProject = undefined;
  if (inProcess !== undefined) {
    await inProcess.close().catch(() => undefined);
  }
  const child = state.projectProcess;
  const pending = state.projectReply;
  state.projectProcess = undefined;
  state.projectReply = undefined;
  pending?.reject(new Error('live project backend stopped'));
  // Wait for the exit after SIGKILL so a replacement can bind the released Vite port.
  if (child !== undefined) await stopChildProcess(child, 1_000);
}

/**
 * A replacement generation keeps the previous Vite port, so open tabs and
 * scripts hold one URL for the life of this dev owner. The port is yielded to
 * an OS-assigned one when another listener has taken it meanwhile.
 */
async function replacementProjectPort(previousUrl: string | undefined): Promise<number> {
  const port = previousUrl === undefined ? 0 : Number(new URL(previousUrl).port);
  if (!Number.isSafeInteger(port) || port <= 0) return 0;
  return probeLoopbackPort(port).catch(() => 0);
}

function waitForProjectReply(
  state: LiveDevDaemonState,
  generation: number,
  budget: number | null,
  onTimeout?: () => void,
): Promise<'ready' | 'restart-required'> {
  return new Promise<'ready' | 'restart-required'>((resolveReply, rejectReply) => {
    let settled = false;
    const finish = (action: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (state.projectReply === entry) state.projectReply = undefined;
      action();
    };
    const timer =
      budget === null
        ? undefined
        : setTimeout(() => {
            onTimeout?.();
            finish(() => rejectReply(new Error('live project backend build timed out')));
          }, budget);
    const entry: NonNullable<LiveDevDaemonState['projectReply']> = {
      generation,
      resolve: (outcome) => finish(() => resolveReply(outcome)),
      reject: (error) => finish(() => rejectReply(error)),
    };
    state.projectReply = entry;
  });
}

function handleProjectChildOutputLine(
  state: LiveDevDaemonState,
  child: ChildProcess,
  line: string,
  log: ReturnType<typeof createWriteStream>,
): void {
  const result = parseProjectChildLine(line);
  log.write(
    `${result?.inputPaths === undefined ? line : liveProjectReadyLogLine(state.executionRoot, result as Record<string, unknown>, state.snapshot ? undefined : state.projectInputPaths)}\n`,
  );
  const pending = state.projectProcess === child ? state.projectReply : undefined;
  if (result === undefined || pending === undefined) return;
  if (result.ready === true && result.generation === pending.generation) {
    if (result.url !== undefined) state.projectUrl = result.url;
    if (!state.snapshot && result.inputPaths && result.inputVersion) {
      logLiveInputTiming({
        stage: result.inPlace ? 'compiler-inputs-refreshed' : 'compiler-inputs-adopted',
        previousVersion: state.inputs,
        acceptedVersion: result.inputVersion,
        previousPathCount: state.projectInputPaths?.length,
        inputPathCount: result.inputPaths.length,
        pendingReload: state.reloadRequested || 'none',
      });
      state.projectInputPaths = result.inputPaths;
      state.inputs = result.inputVersion;
    }
    pending.resolve('ready');
  } else if (result.restartRequired === true && result.generation === pending.generation) {
    pending.resolve('restart-required');
  } else if (
    result.error !== undefined &&
    (result.generation === undefined || result.generation === pending.generation)
  ) {
    pending.reject(deserializeProjectChildError(result.error, result.errorDetail));
  }
}

async function appendDevLog(state: LiveDevDaemonState, line: string): Promise<void> {
  const logPath = resolve(dirname(state.sessionPath), 'dev.log');
  await mkdir(dirname(logPath), { recursive: true });
  await writeFile(logPath, `${line}\n`, { flag: 'a' }).catch(() => undefined);
}

function applyInProcessProjectEnv(state: LiveDevDaemonState): void {
  process.env.VITE_FORGEAX_ENGINE_BRIDGE = '1';
  process.env.VITE_FORGEAX_ENGINE_BRIDGE_PORT = new URL(state.status.endpoint).port;
  if (state.requestedWorkers !== undefined)
    process.env.FORGEAX_EXECUTION_WORKERS = JSON.stringify(state.requestedWorkers);
  process.env.FORGEAX_ANIMATION_PLAYBACK = JSON.stringify(state.animation);
  if (state.rhiCapture) process.env.FORGEAX_ENGINE_RHI_DEBUG = '1';
}

async function refreshProjectProcess(
  state: LiveDevDaemonState,
  generation: number,
): Promise<'ready' | 'restart-required'> {
  if (state.inProcessProject !== undefined) {
    const refresh = state.inProcessProject.refreshInPlace;
    if (!refresh) return 'restart-required';
    const refreshed = await traceDevStartup('live-project-refresh-in-place', () => refresh());
    if (refreshed.kind === 'restart-required') return 'restart-required';
    const nextInputVersion = await traceDevStartup('compiled-input-scan', () =>
      readLiveProjectInputs(state.executionRoot, refreshed.inputPaths, state.captureOutputPaths),
    );
    logLiveInputTiming({
      stage: 'compiler-inputs-refreshed',
      previousVersion: state.inputs,
      acceptedVersion: nextInputVersion,
      previousPathCount: state.projectInputPaths?.length,
      inputPathCount: refreshed.inputPaths.length,
      pendingReload: state.reloadRequested || 'none',
    });
    state.projectInputPaths = refreshed.inputPaths;
    state.inputs = nextInputVersion;
    await appendDevLog(
      state,
      liveProjectReadyLogLine(
        state.executionRoot,
        {
          ready: true,
          generation,
          url: state.projectUrl,
          inputPaths: refreshed.inputPaths,
          inputVersion: nextInputVersion,
          inPlace: true,
        },
        state.projectInputPaths,
      ),
    );
    return 'ready';
  }
  const child = state.projectProcess;
  if (
    child === undefined ||
    child.exitCode != null ||
    child.signalCode != null ||
    child.stdin?.writable !== true
  )
    return 'restart-required';
  const policy = await readStartupBudget(state.executionRoot, DEV_PREPARATION_TIMEOUT_MS);
  if (!policy.ok) throw policy.error;
  const reply = waitForProjectReply(state, generation, policy.value);
  try {
    child.stdin.write(`${JSON.stringify({ type: 'reload', generation })}\n`);
  } catch {
    state.projectReply = undefined;
    return 'restart-required';
  }
  return reply;
}

async function replaceProjectInProcess(
  state: LiveDevDaemonState,
  generation: number,
  budget: number | null,
): Promise<void> {
  const startedAt = Date.now();
  await stopProjectProcess(state);
  const projectPort = state.requestedPort ?? (await replacementProjectPort(state.projectUrl));
  applyInProcessProjectEnv(state);
  await appendDevLog(state, 'live project: loading DevKit host');
  const startOperation = (async () => {
    const { readProjectFacts } = await import('./project.js');
    const facts = await traceDevStartup('live-project-facts', () =>
      readProjectFacts(state.executionRoot),
    );
    let inputPaths: readonly string[] | undefined;
    let sessionController:
      | {
          inputPaths(): readonly string[];
          refreshInPlace?(): Promise<import('./host-binding.js').LiveProjectRefreshResult>;
        }
      | undefined;
    const built = facts.ok
      ? await traceDevStartup('host-module-import', () => import('./host.js')).then(
          async ({ startDevProjectWithHost }) => {
            await appendDevLog(
              state,
              `live project: starting project backend after ${Date.now() - startedAt}ms`,
            );
            return traceDevStartup('host-start-project', () =>
              startOnPreferredPort(projectPort, (port) =>
                startDevProjectWithHost(
                  {
                    root: state.executionRoot,
                    json: true,
                    port,
                    liveManaged: true,
                    reuse: {
                      generatedRoot: resolve(state.executionRoot, '.forgeax/generated/dev'),
                      viteCacheDir: resolve(state.executionRoot, '.forgeax/dev/vite'),
                    },
                  },
                  (paths) => {
                    inputPaths = paths;
                    setStartupStage(state, 'starting-vite');
                  },
                  (session) => {
                    sessionController = session;
                  },
                ),
              ),
            );
          },
        )
      : facts;
    if (!built.ok) {
      await appendDevLog(state, JSON.stringify(built.error));
      const summary = `${failureSummary(built.error)}; inspect ${resolve(state.executionRoot, '.forgeax/dev.log')}`;
      throw deserializeProjectChildError(summary, serializeProjectChildError(built.error));
    }
    const url =
      built.value !== null &&
      typeof built.value === 'object' &&
      'urls' in built.value &&
      built.value.urls !== null &&
      typeof built.value.urls === 'object' &&
      'local' in built.value.urls &&
      Array.isArray(built.value.urls.local)
        ? (built.value.urls.local[0] as string | undefined)
        : undefined;
    const inputVersion = await traceDevStartup('compiled-input-scan', () =>
      readLiveProjectInputs(state.executionRoot, inputPaths, state.captureOutputPaths),
    );
    if (url !== undefined) state.projectUrl = url;
    if (inputPaths !== undefined) {
      logLiveInputTiming({
        stage: 'compiler-inputs-adopted',
        previousVersion: state.inputs,
        acceptedVersion: inputVersion,
        previousPathCount: state.projectInputPaths?.length,
        inputPathCount: inputPaths.length,
        pendingReload: state.reloadRequested || 'none',
      });
      state.projectInputPaths = inputPaths;
    }
    state.inputs = inputVersion;
    state.inProcessProject = {
      ...(sessionController?.refreshInPlace === undefined
        ? {}
        : { refreshInPlace: sessionController.refreshInPlace }),
      close: async () => {
        const { disposeDevKitHosts } = await import('./host.js');
        await disposeDevKitHosts();
      },
    };
    await appendDevLog(
      state,
      liveProjectReadyLogLine(
        state.executionRoot,
        {
          ready: true,
          generation,
          url,
          ...(inputPaths === undefined ? {} : { inputPaths }),
          inputVersion,
        },
        undefined,
      ),
    );
  })();
  if (budget === null) {
    await startOperation;
    return;
  }
  await beforeDeadline(startOperation, budget, () => {
    throw new Error('live project backend build timed out');
  });
}

async function replaceProjectProcess(state: LiveDevDaemonState, generation: number): Promise<void> {
  const policy = await readStartupBudget(state.executionRoot, DEV_PREPARATION_TIMEOUT_MS);
  if (!policy.ok) throw policy.error;
  const budget = policy.value;
  if (state.dedicatedProcess && !state.snapshot) {
    await replaceProjectInProcess(state, generation, budget);
    return;
  }
  await stopProjectProcess(state);
  const projectPort = state.requestedPort ?? (await replacementProjectPort(state.projectUrl));
  const child = spawn(
    process.execPath,
    // The daemon owns the control endpoint, while the project child owns the
    // Vite endpoint. The first generation is OS-assigned so an unrelated 5173
    // listener cannot hold a live session in starting/failed state. The project
    // host materializes port 0 before asking Vite to listen and reports its
    // actual URL back through the ready line; later generations reuse it.
    [
      state.snapshot
        ? resolve(state.executionRoot, 'node_modules/@forgeax/engine/dist/bin/forgeax.mjs')
        : CLI_ENTRY,
      '--__forgeax-live-project',
      state.executionRoot,
      String(generation),
      String(projectPort),
    ],
    {
      env: {
        ...backendHeapEnv(process.env, totalmem(), process.constrainedMemory()),
        // Independent runs consume the copied package inputs, not a mutable
        // contributor build cache selected by the launching shell.
        ...(state.snapshot ? { FORGEAX_SHARED_APP_INPUTS_MANIFEST: undefined } : {}),
        VITE_FORGEAX_ENGINE_BRIDGE: '1',
        VITE_FORGEAX_ENGINE_BRIDGE_PORT: new URL(state.status.endpoint).port,
        FORGEAX_EXECUTION_WORKERS:
          state.requestedWorkers === undefined ? undefined : JSON.stringify(state.requestedWorkers),
        FORGEAX_ANIMATION_PLAYBACK: JSON.stringify(state.animation),
        ...(state.rhiCapture ? { FORGEAX_ENGINE_RHI_DEBUG: '1' } : {}),
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );
  state.projectProcess = child;
  const log = createWriteStream(resolve(dirname(state.sessionPath), 'dev.log'), { flags: 'a' });
  child.stderr?.pipe(log, { end: false });
  let output = '';
  child.once('close', () => {
    if (output.length > 0) log.write(output);
    log.end();
  });
  child.stdout?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => {
    output += chunk;
    const lines = output.split('\n');
    output = lines.pop() ?? '';
    for (const line of lines) handleProjectChildOutputLine(state, child, line, log);
  });
  child.once('error', (error) => {
    if (state.projectProcess === child) state.projectReply?.reject(error);
  });
  child.once('exit', (code) => {
    if (state.projectProcess === child) {
      state.projectReply?.reject(
        new Error(
          `live project backend exited ${code} before readiness; inspect ${resolve(dirname(state.sessionPath), 'dev.log')}`,
        ),
      );
    }
  });
  await waitForProjectReply(state, generation, budget, () => {
    // Keep an unterminated diagnostic fragment as evidence of the hang.
    if (output.length > 0) log.write(`${output}\n`);
    output = '';
  });
}

/** Internal dev resource entry; it is never a public command. */
export async function runLiveProjectProcess(
  rootInput: string,
  generationInput: string,
  projectPortInput = '0',
): Promise<void> {
  const root = resolve(rootInput);
  const generation = Number(generationInput);
  const projectPort = Number(projectPortInput);
  if (!Number.isSafeInteger(projectPort) || projectPort < 0 || projectPort > 65_535)
    throw new Error(`live project process received invalid project port: ${projectPortInput}`);
  const startedAt = Date.now();
  process.stderr.write('live project: loading DevKit host\n');
  const { readProjectFacts } = await import('./project.js');
  const facts = await traceDevStartup('live-project-facts', () => readProjectFacts(root));
  let inputPaths: readonly string[] | undefined;
  let sessionController:
    | {
        inputPaths(): readonly string[];
        refreshInPlace?(): Promise<import('./host-binding.js').LiveProjectRefreshResult>;
      }
    | undefined;
  const built = facts.ok
    ? await traceDevStartup('host-module-import', () => import('./host.js')).then(
        ({ startDevProjectWithHost }) => {
          process.stderr.write(
            `live project: starting project backend after ${Date.now() - startedAt}ms\n`,
          );
          return traceDevStartup('host-start-project', () =>
            startOnPreferredPort(projectPort, (port) =>
              startDevProjectWithHost(
                {
                  root,
                  json: true,
                  port,
                  liveManaged: true,
                  // Children of one owner run one at a time; see startDevProjectWithHost.
                  reuse: {
                    generatedRoot: resolve(root, '.forgeax/generated/dev'),
                    viteCacheDir: resolve(root, '.forgeax/dev/vite'),
                  },
                },
                (paths) => {
                  inputPaths = paths;
                },
                (session) => {
                  sessionController = session;
                },
              ),
            ),
          );
        },
      )
    : facts;
  if (!built.ok) {
    process.stderr.write(`${JSON.stringify(built.error)}\n`);
    process.stdout.write(
      `${JSON.stringify({
        error: `${failureSummary(built.error)}; inspect ${resolve(root, '.forgeax/dev.log')}`,
        errorDetail: serializeProjectChildError(built.error),
        generation,
      })}\n`,
    );
    process.exitCode = 1;
    return;
  }
  const url =
    built.ok &&
    built.value !== null &&
    typeof built.value === 'object' &&
    'urls' in built.value &&
    built.value.urls !== null &&
    typeof built.value.urls === 'object' &&
    'local' in built.value.urls &&
    Array.isArray(built.value.urls.local)
      ? built.value.urls.local[0]
      : undefined;
  const inputVersion = await traceDevStartup('compiled-input-scan', () =>
    readLiveProjectInputs(root, inputPaths),
  );
  process.stdout.write(
    `${JSON.stringify({ ready: true, generation, url, inputPaths, inputVersion })}\n`,
  );
  let stdinBuffer = '';
  let reloadQueue = Promise.resolve();
  const handleReloadCommand = async (nextGeneration: number): Promise<void> => {
    const refresh = sessionController?.refreshInPlace;
    if (!refresh) {
      process.stdout.write(
        `${JSON.stringify({ restartRequired: true, generation: nextGeneration, reason: 'in-place-refresh-unavailable' })}\n`,
      );
      return;
    }
    try {
      const refreshed = await traceDevStartup('live-project-refresh-in-place', () => refresh());
      if (refreshed.kind === 'restart-required') {
        process.stdout.write(
          `${JSON.stringify({ restartRequired: true, generation: nextGeneration, reason: refreshed.reason })}\n`,
        );
        return;
      }
      const nextInputVersion = await traceDevStartup('compiled-input-scan', () =>
        readLiveProjectInputs(root, refreshed.inputPaths),
      );
      process.stdout.write(
        `${JSON.stringify({
          ready: true,
          generation: nextGeneration,
          url,
          inputPaths: refreshed.inputPaths,
          inputVersion: nextInputVersion,
          inPlace: true,
        })}\n`,
      );
    } catch (error) {
      process.stderr.write(
        `live project: in-place refresh failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
      );
      process.stdout.write(
        `${JSON.stringify({
          error: `${formatLiveFailureSummary(error)}; inspect ${resolve(root, '.forgeax/dev.log')}`,
          errorDetail: serializeProjectChildError(error),
          generation: nextGeneration,
        })}\n`,
      );
    }
  };
  if (process.stdin.readable) {
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk: string) => {
      stdinBuffer += chunk;
      const lines = stdinBuffer.split('\n');
      stdinBuffer = lines.pop() ?? '';
      for (const line of lines) {
        if (line.trim().length === 0) continue;
        let command: { readonly type?: unknown; readonly generation?: unknown } | undefined;
        try {
          command = JSON.parse(line) as typeof command;
        } catch {
          continue;
        }
        if (command?.type === 'reload' && typeof command.generation === 'number') {
          const nextGeneration = command.generation;
          reloadQueue = reloadQueue.then(() => handleReloadCommand(nextGeneration));
        }
      }
    });
  }
  await new Promise<void>((resolveExit) => {
    const stop = (): void => {
      process.stdin.pause();
      void import('./host.js')
        .then(({ disposeDevKitHosts }) => disposeDevKitHosts())
        .finally(resolveExit);
    };
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
  });
}

function respondObservation(state: LiveDevDaemonState, response: ServerResponse): void {
  const { endpoint: _endpoint, url: _url, ...status } = statusSnapshot(state);
  jsonResponse(
    response,
    200,
    completeCommand({
      status,
      image: state.observation ?? null,
      logs: state.logs,
      firstLogSequence: state.logs[0]?.sequence ?? state.logSequence + 1,
      nextLogSequence: state.logSequence + 1,
      droppedLogs: state.logSequence - state.logs.length,
    }),
  );
}

async function respondStatus(state: LiveDevDaemonState, response: ServerResponse): Promise<void> {
  // Status is polled by the live-sync probe while a replacement project is
  // booting.  The reload owner already captured the input hash before it
  // destroyed the old session; rescanning the entire project tree on every
  // status request only contends with the new Vite/Pack startup and can
  // starve the browser long enough to turn a valid reload into a timeout.
  // Keep direct control requests authoritative (requireCurrentBridge still
  // performs a fresh scan) and let the background poller reconcile edits
  // once the replacement reaches a stable state.
  if (state.reloadInFlight === undefined && !state.reloadRequested)
    await reconcileProjectInputs(state);
  // The owner's health endpoint must not wait for the game frame loop. One
  // outstanding bridge request already represents a probe; do not queue more.
  if (!state.snapshot && state.bridgePending.size === 0 && state.reloadInFlight === undefined)
    void refreshBridgeStatus(state)
      .then(() => refreshFrameStatus(state))
      .catch((error) => {
        if (state.status.phase === 'ready' || state.status.phase === 'waiting') {
          state.status = {
            ...state.status,
            phase: 'waiting',
            error: error instanceof Error ? error.message : String(error),
          };
        }
      });
  jsonResponse(response, 200, { ok: true, value: publicStatus(statusSnapshot(state)) });
}

function jsonFailure(response: ServerResponse, status: number, code: string, hint: string): void {
  jsonResponse(response, status, rejectCommand(commandError(code, hint)));
}

async function handleRequest(
  state: LiveDevDaemonState,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const url = new URL(request.url ?? '/', 'http://127.0.0.1');
  if (state.controlToken && request.headers.authorization !== `Bearer ${state.controlToken}`)
    return jsonFailure(response, 403, 'run-unauthorized', 'Use the Engine run client.');
  if (url.pathname === '/observe') return respondObservation(state, response);
  if (request.method === 'GET' && url.pathname === '/status')
    return await respondStatus(state, response);
  if (request.method !== 'POST')
    return jsonFailure(
      response,
      405,
      'live-method-not-allowed',
      'Use GET /status or a supported POST operation.',
    );
  const operation = url.pathname.slice(1);
  if (liveOperationPolicy(operation)?.readiness === undefined) {
    const body =
      operation === 'reload'
        ? await readLoopbackJson(request, { emptyObject: true }).catch(() => ({}))
        : {};
    const reloadInput = isPlainRecord(body) ? body : {};
    const outcome = await runLiveOperation(state, operation, reloadInput, request, response);
    return jsonResponse(response, outcome.status, outcome.value);
  }
  let input: Record<string, unknown>;
  try {
    const parsed = await readLoopbackJson(request, { emptyObject: true });
    if (!isPlainRecord(parsed))
      return jsonFailure(
        response,
        400,
        'tool-invalid-args',
        'Send the operation arguments as a JSON object.',
      );
    input = parsed;
  } catch (error) {
    return jsonFailure(
      response,
      400,
      'live-operation-failed',
      error instanceof Error ? error.message : String(error),
    );
  }
  const { readyTimeoutMs, ...args } = input;
  if (!isValidReadyTimeoutMs(readyTimeoutMs))
    return jsonFailure(
      response,
      400,
      'live-invalid-timeout',
      'readyTimeoutMs must be a non-negative integer; 0 disables waiting.',
    );
  const outcome = await runWhenReady(
    state,
    operation,
    args,
    readyTimeoutMs ?? LIVE_READY_WAIT_MS,
    request,
    response,
  );
  jsonResponse(response, outcome.status, outcome.value);
}

function boundedCaptureLimit(value: unknown, min: number, max: number, fallback: number): number {
  return typeof value === 'number' && Number.isSafeInteger(value)
    ? Math.min(max, Math.max(min, value))
    : fallback;
}

function captureResponseError(result: unknown, code: string, hint: string): unknown {
  if (result !== null && typeof result === 'object' && Reflect.get(result, 'error') !== undefined)
    return Reflect.get(result, 'error');
  return commandError(code, hint);
}

function sameLiveInstance(before: LiveOwnerStatus, after: LiveOwnerStatus): boolean {
  return (
    before.revision === after.revision &&
    before.loadId === after.loadId &&
    before.worldIdentity === after.worldIdentity
  );
}

function lookDriver(
  state: LiveDevDaemonState,
  session: BrowserCaptureSession,
  outputDir: string,
): LookDriver {
  // Heavy WebGPU frames or viewport resizes can block the main thread past 5 s.
  const camera = async (script: string): Promise<unknown> =>
    bridgeCall(state, script, 30_000).promise;
  // Coalesce read-only pre-look probes (`cameraControl`, `temporalSettleFrames`, and initial
  // `pendingReflectionProbes`) into a single bridge roundtrip before any camera mutation occurs.
  interface PreLookProbe {
    readonly control: 'game' | 'observer';
    readonly settleFrames: number;
    readonly pendingReflectionProbes: number;
  }
  let initialProbePromise: Promise<PreLookProbe> | undefined;
  let initialProbesConsumed = false;
  const readInitialProbe = (): Promise<PreLookProbe> => {
    initialProbePromise ??= (
      bridgeEval(
        state,
        `return (async () => {
          const cam = simulation.observation?.camera.get();
          const control = cam?.control === 'observer' ? 'observer' : 'game';
          const aa = cam?.camera?.antialias;
          let settleFrames = aa === 4 ? 16 : aa === 2 ? 8 : 2;
          let pendingReflectionProbes = 0;
          const needRenderer = (typeof aa === 'number' && aa < 0) || typeof simulation.execution.inspectRenderer === 'function';
          if (needRenderer && typeof simulation.execution.inspectRenderer === 'function') {
            const fields = typeof aa === 'number' && aa < 0
              ? ['observation', 'viewConfiguration', 'reflectionProbes']
              : ['reflectionProbes'];
            const read = await simulation.execution.inspectRenderer({ fields });
            if (read?.ok) {
              if (typeof aa === 'number' && aa < 0) {
                const eff = read.value.viewConfiguration?.effective?.antialias ?? read.value.observation?.antialias;
                if (eff === 'temporal-upscaler') settleFrames = 16;
                else if (eff === 'taa') settleFrames = 8;
              }
              const rp = read.value.reflectionProbes;
              if (rp && typeof rp.acceptedCount === 'number' && typeof rp.activeCount === 'number') {
                pendingReflectionProbes = Math.max(0, rp.acceptedCount - rp.activeCount);
              }
            }
          }
          return { control, settleFrames, pendingReflectionProbes };
        })();`,
        30_000,
      ) as Promise<PreLookProbe>
    ).catch(() => ({ control: 'game' as const, settleFrames: 2, pendingReflectionProbes: 0 }));
    return initialProbePromise;
  };
  return {
    execution: session.execution ?? { kind: 'page', ownerPage: session.page, realm: session.page },
    outputDir,
    nextFrame: async (timeoutMs) =>
      waitForFrameAfter(session, await submittedFrameId(session), timeoutMs),
    waitForFrames: (count, perFrameTimeoutMs) =>
      waitForFramesAfter(session, count, perFrameTimeoutMs),
    cameraControl: async () => (await readInitialProbe()).control,
    setCamera: async (preset) => {
      const { name: _name, file: _file, ...pose } = preset;
      await camera(`return simulation.observation?.camera.set(${JSON.stringify(pose)});`);
    },
    releaseCamera: async () => {
      await camera('simulation.observation?.release();');
    },
    temporalSettleFrames: async () => (await readInitialProbe()).settleFrames,
    // The Renderer owns capture progress; a realm without renderer inspection has none to wait for.
    pendingReflectionProbes: async () => {
      if (!initialProbesConsumed) {
        initialProbesConsumed = true;
        return (await readInitialProbe()).pendingReflectionProbes;
      }
      const pending = await bridgeEval(
        state,
        "return simulation.execution.inspectRenderer?.({ fields: ['reflectionProbes'] }).then((read) => read.ok ? read.value.reflectionProbes.acceptedCount - read.value.reflectionProbes.activeCount : 0) ?? 0;",
        15_000,
      );
      return typeof pending === 'number' && pending > 0 ? pending : 0;
    },
    // The HDR observation waits for the next presented frame (30 s realm bound).
    luminance: async () =>
      (await bridgeCall(state, 'return simulation.observation.luminance();', 35_000)
        .promise) as LuminanceObservation,
    // The HDR readback waits for the next presented frame, like the luminance observation.
    sample: async (point) =>
      observationValue(
        await bridgeCall(
          state,
          `return simulation.observation.pick(${JSON.stringify(point)});`,
          35_000,
        ).promise,
        state.status.revision,
      ),
  };
}

function lookResponse(
  status: LiveOwnerStatus,
  look: LookResult,
  session: BrowserCaptureSession,
  elapsedMs: number,
): unknown {
  const report = session.report();
  return {
    ok: true,
    artifacts: look.views.flatMap((view) => [
      { kind: 'png', uri: view.screenshot, mediaType: 'image/png', digest: view.digest },
      ...(view.luminance === undefined
        ? []
        : [
            {
              kind: 'png',
              uri: view.luminance.heatmap,
              mediaType: 'image/png',
              digest: view.luminance.heatmapDigest,
            },
            {
              kind: 'tool-result',
              uri: view.luminance.summary,
              mediaType: 'application/json',
              digest: view.luminance.summaryDigest,
            },
          ]),
    ]),
    value: {
      revision: status.revision,
      frameId: status.frameId,
      elapsedMs,
      ...(look.settleFrames === undefined ? {} : { settleFrames: look.settleFrames }),
      ...(look.pendingReflectionProbes === undefined
        ? {}
        : { pendingReflectionProbes: look.pendingReflectionProbes }),
      views: look.views.map(({ name, screenshot, width, height, luminance, samples, regions }) => ({
        name,
        screenshot,
        width,
        height,
        ...(luminance === undefined ? {} : { luminance }),
        ...(samples === undefined ? {} : { samples }),
        ...(regions === undefined ? {} : { regions }),
      })),
      errors: { console: report.consoleErrors.length, page: report.pageErrors.length },
    },
  };
}

async function runLiveOperation(
  state: LiveDevDaemonState,
  operation: string,
  input: Record<string, unknown>,
  request: IncomingMessage,
  response: ServerResponse,
  signal?: AbortSignal,
  startupWaitMs?: number,
): Promise<LiveOutcome> {
  const policy = liveOperationPolicy(operation);
  let admitted = false;
  let outcome: LiveOutcome | undefined;
  const reply: LiveReply = (status, value) => {
    outcome = { status, value, admitted };
  };
  const replyFailure: LiveReply = (status, error) => reply(status, rejectCommand(error));
  const fail = (status: number, code: string, hint: string, detail?: Record<string, unknown>) =>
    replyFailure(status, commandError(code, hint, detail));
  const replySuccess: LiveReply = (status, value) => reply(status, completeCommand(value));
  // Every admission point follows awaits, so re-check the caller right before it.
  const admit = (): boolean => {
    if (signal?.aborted) {
      fail(
        409,
        'live-request-abandoned',
        'The caller disconnected before the request was admitted.',
      );
      return false;
    }
    admitted = true;
    return true;
  };
  let evaluation: LiveEvaluation | undefined;
  let captureHeld = false;
  let profileCapture: { worldIdentity: string | undefined; captureId: string } | undefined;
  let revokeLeaseForRequest: (() => void) | undefined;
  function releaseEvaluation(owned = evaluation): boolean {
    if (owned === evaluation) evaluation = undefined;
    if (owned === undefined || state.evaluation !== owned) return false;
    state.evaluation = undefined;
    return true;
  }
  const checkSessionOwner = () => writeSessionFile(state, 'check-owner');
  function releaseEvaluationInBackground(owned = evaluation): void {
    if (releaseEvaluation(owned)) void checkSessionOwner().catch(() => undefined);
  }
  async function beginEvaluation(busyHint: string): Promise<boolean> {
    if (!requireIdleEvaluation(busyHint)) return false;
    if (signal?.aborted) return admit();
    const previous = state.status;
    const owned = { continuing: false };
    evaluation = state.evaluation = owned;
    await checkSessionOwner();
    if (
      state.evaluation === owned &&
      state.status.phase === 'ready' &&
      sameLiveInstance(previous, state.status)
    )
      return admit();
    fail(409, 'live-instance-changed', 'The runtime changed before evaluation began.');
    return false;
  }
  const holdCapture = () => {
    captureHeld = true;
    state.captureRunning = true;
    return state.observationInFlight;
  };
  const liveNotReady = () =>
    commandError('live-not-ready', 'Wait for the live instance to reach a submitted frame.');
  const replyLiveNotReady = () => replyFailure(409, liveNotReady());
  const requireIdleEvaluation = (hint: string): boolean => {
    if (state.evaluation === undefined) return true;
    fail(409, 'live-eval-running', hint);
    return false;
  };
  const requireCaptureAvailable = (hint = 'Wait for the current capture.') => {
    if (!state.captureRunning) return true;
    fail(409, 'run-capture-busy', hint);
    return false;
  };
  const requireCurrentCommand = (): boolean => {
    if (state.status.phase !== 'ready') {
      replyLiveNotReady();
      return false;
    }
    const error = assertLiveIdentity(state, input);
    if (error === undefined) return true;
    replyFailure(409, error);
    return false;
  };
  const currentCaptureTarget = async (refreshFrame = false) => {
    if (!(await requireCurrentBridge(state, replyFailure))) return undefined;
    if (refreshFrame) await refreshFrameStatus(state);
    const { status, session } = state;
    const error =
      assertLiveIdentity(state, input) ??
      (session === undefined || status.phase !== 'ready' ? liveNotReady() : undefined);
    if (error !== undefined) replyFailure(409, error);
    return error === undefined && session !== undefined ? { status, session } : undefined;
  };
  const stillCurrent = async (before: LiveOwnerStatus, hint: string, refreshFrame = false) => {
    if (!(await requireCurrentBridge(state, replyFailure))) return undefined;
    if (refreshFrame) await refreshFrameStatus(state);
    if (sameLiveInstance(before, state.status)) return state.status;
    fail(409, 'live-instance-changed', hint);
    return undefined;
  };
  async function captureRhi(): Promise<void> {
    const busyHint = 'RHI capture is blocked until the current evaluation completes.';
    if (!requireIdleEvaluation(busyHint)) return;
    if (!state.rhiCapture) return replyFailure(409, rhiCaptureDisabledError());
    const target = await currentCaptureTarget();
    if (target === undefined || !(await beginEvaluation(busyHint))) return;
    const { status: before } = target;
    // Allow generous upload headroom beyond the 120 s GPU snapshot budget so large
    // multi-hundred-megabyte tapes complete chunked loopback transfer cleanly.
    const captured = await bridgeEval(state, rhiCaptureScript(`live-rhi-${randomUUID()}`), 240_000);
    if (captured === null || typeof captured !== 'object' || Reflect.get(captured, 'ok') !== true)
      return replyFailure(
        409,
        captureResponseError(
          captured,
          'capture-unavailable',
          'The live App did not return an RHI tape.',
        ),
      );
    const after = await stillCurrent(
      before,
      'The live instance changed while capturing RHI work; retry against the new status.',
    );
    if (after === undefined) return;
    const value = Reflect.get(captured, 'value');
    if (value === null || typeof value !== 'object')
      return fail(
        500,
        'capture-artifact-invalid',
        'The live RHI provider returned no artifact reference.',
      );
    const artifact = value as Record<string, unknown>;
    if (typeof input.output === 'string' && typeof artifact.path === 'string') {
      const output = resolve(state.root, input.output);
      registerCaptureOutputPath(state, output);
      await mkdir(dirname(output), { recursive: true });
      await copyFile(artifact.path, output);
      artifact.path = output;
    }
    const { submittedFrame, ...tape } = artifact;
    const frame = await capturedFrame(state, submittedFrame);
    if (releaseEvaluation()) await checkSessionOwner();
    replySuccess(200, { revision: after.revision, ...frame, ...tape });
  }

  async function captureImage(): Promise<void> {
    const verifying = operation === 'verify';
    if (!requireCaptureAvailable()) return;
    await holdCapture();
    if (!requireIdleEvaluation('Capture is blocked until the current evaluation completes.'))
      return;
    const args = input as {
      readonly output?: unknown;
      readonly checkpoint?: unknown;
      readonly requireUi?: boolean;
      readonly revision?: unknown;
      readonly timeoutMs?: number;
    };
    if (
      verifying &&
      args.timeoutMs !== undefined &&
      (!Number.isSafeInteger(args.timeoutMs) || args.timeoutMs < 1)
    )
      return fail(
        400,
        'live-invalid-timeout',
        'Verification timeoutMs must be a positive integer.',
      );
    const target = await currentCaptureTarget(true);
    if (target === undefined) return;
    const { status: before, session } = target;
    const requireHealthyCapture = async (status: LiveOwnerStatus): Promise<boolean> => {
      if (!verifying) return true;
      const error = await assertRuntimeHealth(status);
      if (error === undefined) return true;
      replyFailure(409, error);
      return false;
    };
    if (!(await requireHealthyCapture(before))) return;
    let capturedCamera: unknown;
    const checkCameraReady = async (): Promise<boolean> => {
      try {
        capturedCamera = await bridgeCall(
          state,
          'return simulation.observation?.camera.get();',
          5_000,
        ).promise;
        return true;
      } catch (error) {
        replyFailure(
          409,
          operationError(
            error,
            'live-camera-unavailable',
            error instanceof Error ? error.message : 'The live World has no active camera.',
          ),
        );
        return false;
      }
    };
    const captureOpts = () => ({
      purpose: verifying ? ('validate' as const) : ('observe' as const),
      ...(verifying && before.frameId !== undefined ? { afterFrameId: before.frameId } : {}),
      ...(verifying && args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {}),
      ...(args.requireUi === undefined ? {} : { requireUi: args.requireUi }),
      ...(typeof args.output === 'string' ? { output: args.output } : {}),
    });
    if (typeof args.output === 'string')
      registerCaptureOutputPath(state, resolve(state.root, args.output));
    if (!(await checkCameraReady()) || !admit()) return;
    const record = await session.capture(
      typeof args.checkpoint === 'string' ? args.checkpoint : undefined,
      captureOpts(),
    );
    const after = await stillCurrent(
      before,
      'The live instance changed while capturing; retry against the new status.',
      true,
    );
    if (after === undefined || !(await requireHealthyCapture(after))) return;
    const publishCapture = async () => {
      const report = session.report();
      const renderFailure = captureRenderFailure(record);
      const reportPath = `${record.output}.json`;
      const reportBytes = `${JSON.stringify({ revision: after.revision, ...(verifying ? { execution: after.execution } : {}), record, consoleErrors: report.consoleErrors, pageErrors: report.pageErrors }, null, 2)}\n`;
      await writeFile(reportPath, reportBytes, 'utf8');
      if (
        verifying &&
        (!record.ok || report.consoleErrors.length > 0 || report.pageErrors.length > 0)
      )
        return fail(
          409,
          'live-runtime-failed',
          'Runtime errors were observed during verification.',
          {
            output: record.output,
            report: reportPath,
          },
        );
      const screenshot = { uri: record.output, mediaType: 'image/png', digest: record.digest };
      const reportArtifact = {
        kind: 'tool-result',
        uri: reportPath,
        mediaType: 'application/json',
        digest: `sha256:${sha256(reportBytes)}`,
      };
      reply(200, {
        ok: true,
        artifacts: [{ kind: 'png', ...screenshot }, reportArtifact],
        value: {
          revision: after.revision,
          ...(verifying ? { verified: 'runtime' as const } : {}),
          ...(state.snapshot ? { runId: after.runId, inputVersion: after.inputVersion } : {}),
          ...(after.worldIdentity === undefined ? {} : { worldIdentity: after.worldIdentity }),
          backend: after.backend,
          frameId: record.runtime.engineFrameId,
          viewport: { width: record.pixels.width, height: record.pixels.height },
          ...(capturedCamera !== null && typeof capturedCamera === 'object'
            ? { camera: capturedCamera }
            : {}),
          objectIdentityAvailable: false as const,
          objectIdentityUnavailableReason: 'capture-image-has-no-hit-data' as const,
          screenshot: { kind: 'screenshot', ...screenshot },
          report: reportArtifact,
          pixels: {
            width: record.pixels.width,
            height: record.pixels.height,
            rendered: renderFailure === undefined,
            ...(renderFailure === undefined ? {} : { reason: renderFailure.reason }),
          },
          ...(renderFailure === undefined ? {} : { hint: renderFailure.hint }),
          ...(record.runtime.rendererError === null
            ? {}
            : { rendererError: record.runtime.rendererError }),
          errors: { console: report.consoleErrors.length, page: report.pageErrors.length },
        },
      });
    };
    await publishCapture();
  }

  async function playInPage(): Promise<void> {
    if (state.snapshot)
      return fail(
        409,
        'live-play-unavailable',
        'A sealed run snapshot cannot host a play; use `forgeax dev start`.',
      );
    if (
      !requireCaptureAvailable('Wait for the current capture or play.') ||
      !requireIdleEvaluation('A play is blocked until the current evaluation completes.')
    )
      return;
    if (state.status.phase === 'starting')
      return fail(409, 'live-not-ready', 'Wait for the live instance to finish starting.');
    if (!admit()) return;
    await holdCapture();
    const { playCommand } = await import('./play.js');
    const { root: _root, session: _session, ...options } = input as Record<string, unknown>;
    reply(
      200,
      await playCommand(
        { ...(options as Omit<PlayOptions, 'root'>), root: state.root, progress: false },
        {
          ...(signal === undefined ? {} : { signal }),
          sessionHost: {
            open: async () => {
              await reloadSession(state, { pageOnly: true });
              if (state.session === undefined || state.status.phase !== 'ready')
                throw commandError(
                  'live-not-ready',
                  state.status.error ?? 'The reloaded page did not become ready.',
                  { phase: state.status.phase },
                );
              return state.session;
            },
          },
        },
      ),
    );
  }

  async function captureLook(): Promise<void> {
    if (!requireCaptureAvailable()) return;
    try {
      await holdCapture();
      const startedAt = Date.now();
      if (!requireIdleEvaluation('Look is blocked until the current evaluation completes.')) return;
      const request = parseLookRequest(input);
      const target = await currentCaptureTarget(true);
      if (target === undefined || !admit()) return;
      const { status: before, session } = target;
      const outputDir =
        typeof input.output === 'string'
          ? resolve(state.root, input.output)
          : resolve(liveArtifactDirectory(before.revision), `look-${Date.now()}`);
      registerCaptureOutputPath(state, outputDir);
      const preFault = await inspectLiveShaderFault(session);
      if (preFault !== undefined) {
        if (preFault.shaderError !== undefined)
          state.status = {
            ...state.status,
            shaderError: preFault.shaderError,
            error: preFault.hint,
          };
        return fail(
          409,
          'live-render-failed',
          preFault.hint,
          liveShaderFaultDetail(preFault, before.revision),
        );
      }
      const look = await lookAtLive(
        lookDriver(state, session, outputDir),
        request,
        undefined,
        startupWaitMs,
      );
      const after = await stillCurrent(
        before,
        'The live instance changed while looking; look again at the new revision.',
        true,
      );
      if (after === undefined) return;
      const postFault = await inspectLiveShaderFault(session);
      if (postFault !== undefined) {
        if (postFault.shaderError !== undefined)
          state.status = {
            ...state.status,
            shaderError: postFault.shaderError,
            error: postFault.hint,
          };
        return fail(
          409,
          'live-render-failed',
          postFault.hint,
          liveShaderFaultDetail(postFault, after.revision, look.views),
        );
      }
      const flatFailure = await detectFlatCanvasFailure(session, look.views, after.revision);
      if (flatFailure !== undefined)
        return fail(409, 'live-render-failed', flatFailure.hint, flatFailure.detail);
      reply(200, lookResponse(after, look, session, Date.now() - startedAt));
    } catch (error) {
      if (!(error instanceof LookRequestError)) throw error;
      fail(400, error.code, error.hint);
    }
  }

  async function applyObservation(observation: LiveObservationScript): Promise<void> {
    if (
      !requireIdleEvaluation(
        'Observation mutation is blocked until the current evaluation completes.',
      )
    )
      return;
    if (state.session === undefined) return replyLiveNotReady();
    if (!(await requireCurrentBridge(state, replyFailure)) || !requireCurrentCommand()) return;
    const before = state.status;
    if (
      operation === 'focus' &&
      (typeof input.name === 'string') === (typeof input.ref === 'string')
    )
      return fail(400, 'live-target-required', 'Pass exactly one of --name or --ref.');
    const script = observation(input);
    if (!admit()) return;
    const result = await bridgeEval(state, script);
    if (policy?.readiness === 'mutate') await waitForFrameAfter(state.session, before.frameId);
    const after = await stillCurrent(
      before,
      'The live instance or World changed while applying the camera operation; retry against the new status.',
      true,
    );
    if (after === undefined) return;
    replySuccess(200, {
      revision: after.revision,
      frameId: after.frameId,
      ...observationValue(result, after.revision),
    });
  }

  async function captureProfile(): Promise<void> {
    const busyHint = 'Profile capture is already running.';
    if (!requireIdleEvaluation(busyHint)) return;
    const target = await currentCaptureTarget();
    if (target === undefined || !(await beginEvaluation(busyHint))) return;
    const { status: before } = target;
    const frameLimit = boundedCaptureLimit(input.frameLimit, 1, 120, 30);
    const eventLimit = boundedCaptureLimit(input.eventLimit, 64, 20_000, 4_096);
    const started = await bridgeEval(
      state,
      `return (() => {
          if (profiler === undefined) return { ok: false, error: { code: 'profile-capture-unavailable', hint: 'The live App has no profiler capability.' } };
          const result = profiler.startCapture({ frameLimit: ${frameLimit}, eventLimit: ${eventLimit} });
          return result.ok ? { ok: true, captureId: result.value.captureId } : result;
        })();`,
      10_000,
    );
    if (started === null || typeof started !== 'object' || Reflect.get(started, 'ok') !== true)
      return replyFailure(
        409,
        captureResponseError(
          started,
          'profile-capture-unavailable',
          'The live App did not start profiling.',
        ),
      );
    const captureId = Reflect.get(started, 'captureId');
    if (typeof captureId === 'string')
      profileCapture = { captureId, worldIdentity: before.worldIdentity };
    await waitForProfilerCompletion(state, before.frameId, 120_000);
    const capture = await bridgeEval(state, 'return profiler?.latestCapture() ?? null;', 10_000);
    if (capture === null || typeof capture !== 'object')
      throw bridgeError(
        'profile-capture-unavailable',
        'The live profiler finished without an artifact.',
      );
    const after = await stillCurrent(
      before,
      'The live instance changed while profiling; retry against the new status.',
    );
    if (after === undefined) return;
    const output = resolve(
      state.root,
      typeof input.output === 'string'
        ? input.output
        : `.forgeax/profiles/${before.revision}-${String(Date.now())}.json`,
    );
    registerCaptureOutputPath(state, output);
    await mkdir(dirname(output), { recursive: true });
    const bytes = `${JSON.stringify(capture, null, 2)}\n`;
    await writeFile(output, bytes, 'utf8');
    if (releaseEvaluation()) await checkSessionOwner();
    profileCapture = undefined;
    replySuccess(200, {
      revision: after.revision,
      captureId: Reflect.get(capture, 'captureId'),
      artifact: {
        kind: 'profile-capture',
        uri: output,
        path: output,
        digest: `sha256:${sha256(bytes)}`,
      },
    });
  }

  async function evaluate(): Promise<void> {
    const args = input as {
      readonly code?: unknown;
      readonly timeoutMs?: unknown;
      readonly revision?: unknown;
      readonly lease?: unknown;
    };
    if (typeof args.revision !== 'string')
      return fail(
        400,
        'live-revision-required',
        'Pass --revision from dev status before evaluating code.',
      );
    if (typeof args.code !== 'string' || args.code.trim().length === 0)
      return fail(400, 'live-invalid-eval', 'Provide a non-empty JavaScript expression in code.');
    const busyHint = 'Only status, reload, and stop are available while eval is running.';
    if (!requireIdleEvaluation(busyHint)) return;
    if (state.session === undefined) return replyLiveNotReady();
    if (!(await requireCurrentBridge(state, replyFailure)) || !requireCurrentCommand()) return;
    const before = state.status;
    if (!(await beginEvaluation(busyHint))) return;
    const timeout = typeof args.timeoutMs === 'number' ? Math.max(0, args.timeoutMs) : 30_000;
    notifyLiveBridge(state, { type: 'input-lease-open' });
    const evaluationCode = wrapLiveEvalCode(args.code, { lease: args.lease === true });
    const evaluationCall = bridgeCall(state, evaluationCode, null);
    let leaseActive = args.lease === true;
    const revokeLease = (): void => {
      if (!leaseActive) return;
      leaseActive = false;
      notifyLiveBridge(state, { type: 'input-clear' });
      void evaluationCall.cancel().catch(() => {});
    };
    const finishLease = (): void => {
      leaseActive = false;
      if (revokeLeaseForRequest === revokeLease) revokeLeaseForRequest = undefined;
      request.off('aborted', revokeLease);
      response.off('close', revokeLease);
    };
    if (leaseActive) {
      revokeLeaseForRequest = revokeLease;
      request.once('aborted', revokeLease);
      response.once('close', revokeLease);
    }
    const evaluationResult = evaluationCall.promise;
    const timed = await beforeDeadline(
      evaluationResult.then((value) => ({ state: 'completed' as const, value })),
      timeout,
      () => ({ state: 'continuing' as const }),
    );
    if (timed.state === 'continuing') {
      if (!evaluationCall.started()) {
        const admitted = await beforeDeadline(evaluationCall.cancel(), 2_000, () => true);
        void evaluationResult.catch(() => {});
        if (!admitted) {
          finishLease();
          if (releaseEvaluation()) await checkSessionOwner();
          return fail(
            409,
            'live-eval-cancelled-before-execution',
            'The evaluation did not start before the caller deadline and was cancelled.',
            { continuing: false, revision: before.revision },
          );
        }
      }
      fail(
        408,
        'live-eval-continuing',
        'The caller wait ended; the owner still tracks the evaluation.',
        { continuing: true, revision: before.revision },
      );
      const continuing = evaluation;
      if (continuing !== undefined) continuing.continuing = true;
      evaluation = undefined;
      const release = () => {
        finishLease();
        releaseEvaluationInBackground(continuing);
      };
      void evaluationResult.then(release, release);
      return;
    }
    finishLease();
    releaseEvaluation();
    if (!(await requireCurrentBridge(state, replyFailure))) return;
    await checkSessionOwner();
    replySuccess(200, { revision: before.revision, result: timed.value });
  }

  async function dispatch(): Promise<void> {
    if (policy?.observation !== undefined) return await applyObservation(policy.observation);
    switch (operation) {
      case 'reload': {
        const { reused } = await executeExplicitLiveReload(
          {
            snapshot: state.snapshot,
            isReadyClean: () =>
              state.status.phase === 'ready' &&
              state.status.bridgeConnected &&
              state.status.error === undefined &&
              state.status.shaderError === undefined &&
              state.session !== undefined,
            currentInputs: () => state.inputs,
            reloadInFlight: () => state.reloadInFlight,
            reloadRequested: () => state.reloadRequested,
            activeReloadReason: () => state.activeReloadReason,
            reloadPageOpened: () => state.reloadPageOpened,
            markCoalesceIfCurrent: () => {
              state.reloadRequested ||= 'coalesce-if-current';
            },
            checkInputs: () => checkProjectInputs(state),
            hasLatchedFault: async () =>
              state.session !== undefined &&
              (await inspectLiveShaderFault(state.session)) !== undefined,
            triggerReload: (options) =>
              reloadSession(state, {
                ...(options?.coldRebuild === undefined ? {} : { coldRebuild: options.coldRebuild }),
                pageOnly:
                  options?.pageOnly ??
                  (state.inputSnapshot !== undefined &&
                    state.status.phase === 'ready' &&
                    state.status.bridgeConnected),
              }),
          },
          input.force === true,
          input.rebuild === true,
        );
        const status = publicStatus(statusSnapshot(state)) as Record<string, unknown>;
        return reply(
          state.status.phase === 'ready' ? 200 : 409,
          readyResult({ ok: true, value: reused ? { ...status, reused: true } : status }),
        );
      }
      case 'stop':
        await stopLiveDaemon(state);
        return replySuccess(200, publicStatus(statusSnapshot(state)));
      case 'rhi/capture':
        return await captureRhi();
      case 'capture':
      case 'verify':
        return await captureImage();
      case 'look':
        return await captureLook();
      case 'play':
        return await playInPage();
      case 'profile/capture':
        return await captureProfile();
      case 'eval':
        return await evaluate();
      default:
        fail(404, 'live-route-not-found', 'Use status, reload, stop, eval, capture, or play.');
    }
  }
  try {
    await dispatch();
  } catch (error) {
    if (profileCapture !== undefined)
      notifyLiveBridge(state, { type: 'profile-finish', ...profileCapture });
    revokeLeaseForRequest?.();

    replyFailure(
      500,
      operationError(
        error,
        'live-operation-failed',
        error instanceof Error ? error.message : String(error),
      ),
    );
  } finally {
    if (captureHeld) state.captureRunning = false;
    releaseEvaluationInBackground();
  }
  return (
    outcome ?? {
      status: 500,
      admitted,
      value: rejectCommand(
        commandError('live-operation-failed', 'The live owner produced no response.'),
      ),
    }
  );
}

/** One bounded producer per run; observing its cached output never advances the game. */
function pollRunObservation(state: LiveDevDaemonState): void {
  const tick = async () => {
    if (isStopped(state)) return;
    try {
      if (
        (state.status.phase === 'ready' || state.status.phase === 'waiting') &&
        !state.captureRunning &&
        state.evaluation === undefined &&
        !state.reloadInFlight &&
        state.session
      ) {
        await refreshBridgeStatus(state);
        // A reconnect must prove a live World and submitted frame before capture.
        if (state.status.phase !== 'ready') return;
        await refreshFrameStatus(state);
        const session = state.session;
        const revision = state.status.revision;
        const { captureBrowserExecutionSurface } = await import('./browser-capture.js');
        const png = await captureBrowserExecutionSurface(
          session.execution ?? { kind: 'page', ownerPage: session.page, realm: session.page },
          Date.now() + 5_000,
          session.report().viewport,
        );
        if (
          state.session === session &&
          state.status.revision === revision &&
          png.byteLength <= 4 * 1024 * 1024
        ) {
          const viewport = session.report().viewport;
          state.observation = {
            capturedAt: new Date().toISOString(),
            revision,
            frameId: state.status.frameId,
            ...(state.status.runId === undefined ? {} : { runId: state.status.runId }),
            ...(state.status.worldIdentity === undefined
              ? {}
              : { worldIdentity: state.status.worldIdentity }),
            ...(viewport === undefined ? {} : { viewport }),
            backend: state.status.backend,
            objectIdentityAvailable: false,
            objectIdentityUnavailableReason: 'observer-stream-has-no-hit-data',
            referenceKind: 'frame',
            png: `data:image/png;base64,${Buffer.from(png).toString('base64')}`,
          };
        }
      }
    } catch {
      // Status carries target failures; a missed observation never fails the run.
    } finally {
      state.observationInFlight = undefined;
      if (!isStopped(state))
        state.observationTimer = setTimeout(() => {
          state.observationInFlight = tick();
        }, 5_000);
    }
  };
  state.observationInFlight = tick();
}

/** One stop path shared by HTTP control, host disposal and startup rollback. */
function stopLiveDaemon(state: LiveDevDaemonState): Promise<void> {
  if (state.stopPromise !== undefined) return state.stopPromise;
  state.stopPromise = (async () => {
    state.snapshotAbort.abort(new Error('Live daemon stopped'));
    if (state.observationTimer !== undefined) clearTimeout(state.observationTimer);
    if (state.inputTimer !== undefined) clearTimeout(state.inputTimer);
    state.inputTimer = undefined;
    state.inputWatcher?.close();
    state.inputWatcher = undefined;
    state.reloadRequested = false;
    state.status = {
      ...state.status,
      phase: 'stopped',
      startupStage: undefined,
      generation: state.status.generation + 1,
      revision: randomUUID(),
      loadId: randomUUID(),
    };
    state.evaluation = undefined;
    const failures: unknown[] = [];
    const release = async (cleanup: () => unknown | Promise<unknown>) => {
      try {
        await cleanup();
      } catch (error) {
        failures.push(error);
      }
    };
    // Let queued record writes finish first; the owner check below removes the record.
    await release(() => state.sessionWrite);
    rejectBridgePending(
      state,
      bridgeError('live-stop-cancelled', 'The live App execution was destroyed by stop.'),
    );
    await Promise.all([
      release(() => state.session?.close()),
      release(() => state.observationInFlight),
      release(() => state.bridge?.close()),
      release(() => state.bridgeServer?.close()),
      release(() => stopProjectProcess(state)),
    ]);
    if (state.inputTimer !== undefined) clearTimeout(state.inputTimer);
    await Promise.all([
      release(() => state.browser?.close()),
      release(() => state.pendingBrowserClose),
      release(() => state.snapshotInFlight?.catch(() => {})),
    ]);
    await release(() => {
      state.server?.close();
      state.server?.closeIdleConnections?.();
    });
    await release(() => state.inputSnapshot?.dispose());
    if (state.ownerClaimed) {
      await release(() => unlink(resolve(runStateDirectory(state.root), 'owner.json')));
      state.ownerClaimed = false;
    }
    await release(async () => {
      const current = await readSession(state.root, state.snapshot).catch(() => undefined);
      if (sameSessionOwner(state.status, current))
        await removeLiveDevSession(state.root, { snapshot: state.snapshot });
    });
    if (failures.length) throw new AggregateError(failures, 'Live owner cleanup failed');
  })();
  return state.stopPromise;
}

function resolveRequestedLiveDevPort(optionPort: number | undefined): number | undefined {
  if (optionPort !== undefined && Number.isInteger(optionPort) && optionPort > 0) return optionPort;
  const rawEnvPort = Number(process.env.FORGEAX_DEV_PORT);
  return Number.isInteger(rawEnvPort) && rawEnvPort > 0 && rawEnvPort <= 65535
    ? rawEnvPort
    : undefined;
}

export async function runLiveDevDaemon(
  rootInput: string,
  port: number,
  sessionFile: string | undefined = undefined,
  options: LiveDevDaemonOptions = {},
): Promise<void> {
  options.signal?.throwIfAborted();
  const root = resolve(rootInput);
  void pruneCompileCache(process.env.NODE_COMPILE_CACHE).catch(() => undefined);
  const rhiCapture = options.rhiCapture ?? process.env.FORGEAX_DEV_RHI_CAPTURE === '1';
  const requestedPort = resolveRequestedLiveDevPort(options.port);
  const state: LiveDevDaemonState = {
    root,
    ownerClaimed: false,
    snapshot: options.snapshot === true,
    dedicatedProcess: options.dedicatedProcess === true,
    controlToken: options.snapshot ? randomUUID() : undefined,
    executionRoot: root,
    inputSnapshot: undefined,
    snapshotAbort: new AbortController(),
    snapshotInFlight: undefined,
    observation: undefined,
    observationTimer: undefined,
    observationInFlight: undefined,
    logs: [],
    logSequence: 0,
    captureRunning: false,
    sessionPath: sessionFile ?? sessionPath(root, options.snapshot),
    browser: undefined,
    requestedWorkers: options.workers ?? environmentExecutionWorkers(),
    animation:
      options.animation === undefined
        ? environmentAnimationPlayback()
        : animationPlayback(options.animation),
    rhiCapture,
    requestedPort,
    gpuPassTiming: process.env.FORGEAX_GPU_PASS_TIMING === '1',
    session: undefined,
    projectUrl: undefined,
    status: {
      schemaVersion: '1.0.0',
      ...(options.snapshot ? { runId: randomUUID() } : {}),
      root,
      endpoint: `http://127.0.0.1:${port}`,
      pid: process.pid,
      generation: 0,
      revision: randomUUID(),
      loadId: randomUUID(),
      phase: 'starting',
      startupStage: 'scanning-inputs',
      url: undefined,
      frameId: undefined,
      worldIdentity: undefined,
      workers: undefined,
      backendRequested:
        options.backend ??
        (process.env.FORGEAX_DEV_BACKEND === 'hardware' ||
        process.env.FORGEAX_DEV_BACKEND === 'software'
          ? process.env.FORGEAX_DEV_BACKEND
          : 'auto'),
      backend: 'unknown',
      fallbackReason: undefined,
      carrier: 'private-browser',
      headless: liveDevBrowserHeadless(options.headless),
      bridgeConnected: false,
      rhiCapture,
      error: undefined,
    },
    evaluation: undefined,
    server: undefined,
    bridgeServer: undefined,
    bridge: undefined,
    bridgeToken: randomUUID(),
    bridgeNextId: 1,
    bridgePending: new TargetRequests(),
    projectProcess: undefined,
    inProcessProject: undefined,
    projectReply: undefined,
    inputs: undefined,
    projectInputPaths: undefined,
    captureOutputPaths: new Set(),
    inputCheck: undefined,
    inputTimer: undefined,
    inputWatcher: undefined,
    reloadInFlight: undefined,
    reloadRequested: false,
    coldRebuildRequested: false,
    activeReloadReason: 'startup',
    reloadPageOpened: false,
    revisionConflictRetries: 0,
    lastConflictFailureAt: undefined,
  };
  state.server = createServer((request, response) => void handleRequest(state, request, response));
  // Stop may close the control server while the first browser session is opening.
  const closed = new Promise<void>((resolveClose) => state.server?.once('close', resolveClose));
  const onAbort = () => {
    void stopLiveDaemon(state).catch(() => {});
  };
  const claimFile = resolve(runStateDirectory(root), 'owner.json');
  try {
    if (state.snapshot) {
      await mkdir(dirname(claimFile), { recursive: true, mode: 0o700 });
      await writeFile(claimFile, JSON.stringify({ pid: process.pid }), { flag: 'wx', mode: 0o600 });
      state.ownerClaimed = true;
    }
    installBridgeRelay(state);
    await once(state.server.listen(port, '127.0.0.1'), 'listening');
    await writeSessionFile(state);
    options.signal?.addEventListener('abort', onAbort, { once: true });
    if (options.signal?.aborted) await stopLiveDaemon(state);
    else {
      if (state.snapshot) {
        try {
          const snapshotDir = resolve(runStateDirectory(root), `inputs-${state.status.runId}`);
          const snapshotTask = (async () =>
            (await createFastImmutableRunSnapshot(root, snapshotDir, state.snapshotAbort.signal)) ??
            (await createRunSnapshot(root, snapshotDir, state.snapshotAbort.signal)))();
          state.snapshotInFlight = snapshotTask;
          try {
            state.inputSnapshot = await snapshotTask;
          } finally {
            if (state.snapshotInFlight === snapshotTask) state.snapshotInFlight = undefined;
          }
          if (isStopped(state)) {
            await state.inputSnapshot.dispose();
            return;
          }
          state.executionRoot = state.inputSnapshot.root;
          state.status = { ...state.status, inputVersion: state.inputSnapshot.version };
          await reloadSession(state, { reason: 'startup' });
          pollRunObservation(state);
        } catch (error) {
          if (isStopped(state)) return;
          state.status = { ...state.status, phase: 'failed', error: String(error) };
          await writeSessionFile(state);
        }
      } else {
        startProjectInputWatcher(state);
        await reloadSession(state, { reason: 'startup' });
      }
    }
    options.onReady?.(statusSnapshot(state));
    await closed;
  } finally {
    options.signal?.removeEventListener('abort', onAbort);
    await stopLiveDaemon(state);
  }
}

const liveDevClient = createLiveDevClient<LiveDevStatus, Exclude<LiveOperation, 'status'>>({
  runDaemon: runLiveDevDaemon,
  publicStatus,
  startsOwnerOnDemand: (operation) => liveOperationPolicy(operation)?.startOwner === true,
});

export const { liveDevControl, startLiveDev } = liveDevClient;
