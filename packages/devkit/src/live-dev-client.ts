import { spawn } from 'node:child_process';
import { access, readFile, unlink } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { totalmem } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AnimationPlaybackOptions } from '@forgeax/engine-animation';
import type { ExecutionWorkersOptions } from '@forgeax/engine-app';
import { animationPlayback } from './animation-playback.js';
import { processAlive } from './backend-lifetime.js';
import type { LatchedShaderError } from './capture-render-failure.js';
import { backendHeapEnv } from './child-process.js';
import {
  compactLiveFailureErrorDetail,
  extractRootCause,
  formatLiveNotReadyHint,
} from './failure-summary.js';
import {
  formatShaderErrorHint,
  isDuplicateShaderErrorText,
  type ProjectChildStructuredError,
} from './live-dev-guards.js';
import {
  acquireStartLock,
  changedLiveOptions,
  exited,
  inspectStartLock,
  type LiveOwnerOptions,
  liveDaemonOrphans,
  liveDaemonProcess,
  liveDevBuildIdentity,
  liveSessionRecordPath,
  type RequestedOwnerOptions,
  terminateLiveDaemon,
} from './live-dev-owner.js';
import { LOOK_FIRST_FRAME_FLOOR_MS } from './live-look.js';
import { materializeViteDevPort } from './loopback.js';
import { runStateDirectory } from './run-snapshot.js';
import { DEV_PREPARATION_TIMEOUT_MS } from './startup-budget.js';
import { traceDevStartup } from './startup-timing.js';
import type { CommandError, CommandResult } from './types.js';
import { completeCommand, rejectCommand } from './types.js';

// Both published entrypoints live beside the same DevKit CLI artifact.
export const CLI_ENTRY = fileURLToPath(new URL('./cli.mjs', import.meta.url));

// A first live launch may have to build the shader and Pack closure before
// Vite can publish its endpoint. Keep the caller's polling window aligned with
// the bounded project-process build timeout below instead of failing exactly
// when a cold, valid project becomes ready.
export const LIVE_DEV_POLL_INTERVAL_MS = 100;
export const LIVE_DEV_STARTUP_STATUS_TIMEOUT_MS = 1_000;
export const LIVE_DEV_REQUEST_TIMEOUT = 'live-request-timeout: the owner did not respond';
// A runtime replacement after an edit rebuilds the project child and waits
// for the first frame. Commands absorb that self-resolving window instead of
// returning a not-ready failure that the caller can only poll around.
export const LIVE_READY_WAIT_MS = 120_000;

export type LiveDevBackend = 'auto' | 'hardware' | 'software';

export interface LiveDevDaemonClientOptions {
  /** Pin inputs and use detached Engine-owned resources, independent of presentation. */
  readonly snapshot?: boolean;
  readonly signal?: AbortSignal;
  readonly headless?: boolean;
  readonly backend?: LiveDevBackend;
  readonly workers?: ExecutionWorkersOptions;
  readonly animation?: AnimationPlaybackOptions;
  readonly rhiCapture?: boolean;
  readonly port?: number;
}

export interface LiveDevSessionFile {
  readonly controlToken?: string;
  readonly root: string;
  readonly sessionPath: string;
  readonly endpoint: string;
  readonly pid: number;
  readonly revision: string;
  readonly loadId: string;
  /** DevKit code identity; `dev start` replaces an owner from another build. */
  readonly build?: string;
  /** Normalized browser options; `dev start` replaces an owner on an explicit change. */
  readonly options?: LiveOwnerOptions;
}

export interface LiveStartOptions
  extends Pick<
    LiveDevDaemonClientOptions,
    'snapshot' | 'headless' | 'backend' | 'workers' | 'animation' | 'rhiCapture' | 'port'
  > {
  /** Explicit process-local composition; never sent through detached CLI arguments. */
  readonly inProcess?: {
    readonly signal: AbortSignal;
    /** Attach the actual daemon lifetime to the embedding owner's existing cleanup. */
    readonly onStart?: (closed: Promise<void>) => void;
  };
}

export function sessionPath(root: string, snapshot = false): string {
  if (snapshot) return resolve(runStateDirectory(root), 'session.json');
  return liveSessionRecordPath(root);
}

export function commandError(code: string, hint: string, detail: Record<string, unknown> = {}) {
  return { code, expected: 'the live DevKit service to accept the request', hint, detail };
}

/** The build identity of this DevKit, recorded by owners and compared by `dev start`. */
export function currentLiveDevBuild(): Promise<string> {
  return liveDevBuildIdentity(CLI_ENTRY);
}

export function sameSessionOwner(
  expected: Pick<LiveDevSessionFile, 'pid' | 'endpoint'>,
  recorded: unknown,
): boolean {
  const record = recorded as Partial<LiveDevSessionFile> | undefined;
  return record?.pid === expected.pid && record.endpoint === expected.endpoint;
}

export async function readStartupBudget(
  root: string,
  fallback: number,
): Promise<CommandResult<number | null>> {
  const { readProjectStartupTimeoutMs } = await import('./project.js');
  const policy = await readProjectStartupTimeoutMs(root);
  if (!policy.ok) return policy;
  return { ok: true, value: policy.value === undefined ? fallback : policy.value };
}

const READ_ONLY_PACK_SOURCE_PATTERN =
  /(?:node_modules[\\/]@forgeax[\\/]|dependencies[\\/][^\\/]+[\\/]|@forgeax[\\/][^\\/\s"'`]+[\\/]content[\\/]|canonical-kit[\\/])[^\s"'`]*\.(?:pack\.ts|pack\.json|wgsl|glb|gltf|png|hdr)/i;
const READ_ONLY_PATH_FIELD_PATTERN =
  /(?:^|[\\/])(?:node_modules[\\/]@forgeax[\\/]|dependencies[\\/][^\\/]+[\\/]|@forgeax[\\/][^\\/]+[\\/]content[\\/]|canonical-kit[\\/])|^@forgeax[\\/]/i;
const READ_ONLY_PATH_KEYS = new Set(['path', 'sourcePath', 'filePath', 'sourceKey', 'packagePath']);

export function isReadOnlyLibraryFailure(value: unknown, depth = 0): boolean {
  if (value === null || value === undefined || depth > 8) return false;
  if (typeof value === 'string') return READ_ONLY_PACK_SOURCE_PATTERN.test(value);
  if (Array.isArray(value)) {
    return value.some((item) => isReadOnlyLibraryFailure(item, depth + 1));
  }
  if (typeof value !== 'object') return false;
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (
      READ_ONLY_PATH_KEYS.has(key) &&
      typeof entry === 'string' &&
      READ_ONLY_PATH_FIELD_PATTERN.test(entry)
    ) {
      return true;
    }
    if (isReadOnlyLibraryFailure(entry, depth + 1)) return true;
  }
  return false;
}

function rejectShaderReadyFailure(
  value: {
    readonly phase?: string;
    readonly error?: string;
    readonly errorDetail?: ProjectChildStructuredError;
    readonly shaderError: LatchedShaderError;
  } & Record<string, unknown>,
): unknown {
  const {
    shaderError,
    errorDetail: _dedupedErrorDetail,
    error: rawStatusError,
    ...restStatus
  } = value;
  const hint = formatShaderErrorHint(rawStatusError ?? shaderError.message);
  const keepStatusError =
    typeof rawStatusError === 'string' &&
    rawStatusError.trim().length > 0 &&
    !rawStatusError.includes('\n') &&
    rawStatusError.length <= 220 &&
    rawStatusError !== hint &&
    !isDuplicateShaderErrorText(rawStatusError, shaderError.message);
  const statusSummary = keepStatusError ? { ...restStatus, error: rawStatusError } : restStatus;
  return rejectCommand(
    commandError('live-render-failed', hint, {
      shaderError,
      status: statusSummary,
    }),
  );
}

/** A successful lifecycle operation means controls can run now. */
export function readyResult(
  result: unknown,
  options: { readonly snapshot?: boolean } = {},
): unknown {
  const response = result as {
    ok: boolean;
    value?: {
      phase?: string;
      error?: string;
      errorDetail?: ProjectChildStructuredError;
      shaderError?: LatchedShaderError;
    };
  };
  if (!response.ok || response.value?.phase === 'ready') return result;
  if (response.value?.shaderError !== undefined) {
    return rejectShaderReadyFailure(
      response.value as Parameters<typeof rejectShaderReadyFailure>[0],
    );
  }
  const rootCause = extractRootCause(response.value?.errorDetail ?? response.value?.error);
  const baseHint =
    response.value?.error ?? 'The owner is not ready; inspect dev status before retrying.';
  const suppressEditHint =
    options.snapshot === true ||
    isReadOnlyLibraryFailure(response.value?.errorDetail) ||
    isReadOnlyLibraryFailure(response.value?.error);
  const hint = formatLiveNotReadyHint(
    rootCause,
    baseHint,
    suppressEditHint ? undefined : response.value?.phase,
  );
  const compactErrorDetail =
    response.value?.errorDetail === undefined
      ? undefined
      : compactLiveFailureErrorDetail(response.value.errorDetail, rootCause);
  const statusSummary = (() => {
    if (response.value === undefined) return undefined;
    const { errorDetail: _deduped, ...rest } = response.value;
    if (
      rootCause !== undefined &&
      typeof rest.error === 'string' &&
      (rest.error.length > 512 || rest.error.includes('\n'))
    ) {
      return { ...rest, error: hint };
    }
    return rest;
  })();
  return rejectCommand(
    commandError('live-not-ready', hint, {
      status: statusSummary,
      ...(compactErrorDetail === undefined ? {} : { errorDetail: compactErrorDetail }),
      ...(rootCause === undefined ? {} : { rootCause }),
    }),
  );
}

export async function readSession(root: string, snapshot = false): Promise<LiveDevSessionFile> {
  return JSON.parse(await readFile(sessionPath(root, snapshot), 'utf8')) as LiveDevSessionFile;
}

export function resolveLiveRequestTimeoutMs(
  path: string,
  value: unknown,
  timeoutMs?: number,
): number {
  if (timeoutMs !== undefined) return timeoutMs;
  if (path === '/status') return 5_000;
  const readyTimeoutMs =
    value !== null &&
    typeof value === 'object' &&
    typeof Reflect.get(value, 'readyTimeoutMs') === 'number'
      ? (Reflect.get(value, 'readyTimeoutMs') as number)
      : LIVE_READY_WAIT_MS;
  const lookFirstFrameHeadroomMs =
    path === '/look' && readyTimeoutMs >= LOOK_FIRST_FRAME_FLOOR_MS ? LOOK_FIRST_FRAME_FLOOR_MS : 0;
  return 330_000 + readyTimeoutMs + lookFirstFrameHeadroomMs;
}

async function requestJson(
  session: LiveDevSessionFile,
  path: string,
  method: 'GET' | 'POST',
  value?: unknown,
  timeoutMs?: number,
  signal?: AbortSignal,
): Promise<unknown> {
  return new Promise((resolveResponse, rejectResponse) => {
    const request = httpRequest(
      `${session.endpoint}${path}`,
      {
        method,
        headers: {
          'content-type': 'application/json',
          ...(session.controlToken ? { authorization: `Bearer ${session.controlToken}` } : {}),
        },
      },
      (response) => {
        let raw = '';
        response.setEncoding('utf8');
        response.on('data', (chunk) => (raw += chunk));
        response.on('end', () => {
          try {
            const parsed = JSON.parse(raw) as unknown;
            resolveResponse(parsed);
          } catch (error) {
            rejectResponse(error);
          }
        });
      },
    );
    request.setTimeout(resolveLiveRequestTimeoutMs(path, value, timeoutMs), () =>
      request.destroy(new Error(LIVE_DEV_REQUEST_TIMEOUT)),
    );
    request.on('error', rejectResponse);
    if (signal !== undefined) {
      const abort = () => request.destroy(new Error('The request was cancelled.'));
      if (signal.aborted) abort();
      else signal.addEventListener('abort', abort, { once: true });
      request.once('close', () => signal.removeEventListener('abort', abort));
    }
    if (value !== undefined) request.write(JSON.stringify(value));
    request.end();
  });
}

type SessionRecord =
  | { readonly kind: 'none' }
  | { readonly kind: 'invalid'; readonly error: string }
  | { readonly kind: 'record'; readonly session: LiveDevSessionFile };

function validSessionRecord(value: unknown): value is LiveDevSessionFile {
  const record = value as Partial<LiveDevSessionFile> | null;
  return (
    record !== null &&
    typeof record === 'object' &&
    typeof record.endpoint === 'string' &&
    Number.isSafeInteger(record.pid)
  );
}

/** Records are written atomically; an unreadable one is debris from a crash or an older writer. */
async function readSessionRecord(root: string, snapshot = false): Promise<SessionRecord> {
  let error = '';
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));
    let raw: string;
    try {
      raw = await readFile(sessionPath(root, snapshot), 'utf8');
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'none' };
      throw cause;
    }
    try {
      const value = JSON.parse(raw) as unknown;
      if (validSessionRecord(value)) return { kind: 'record', session: value };
      error = 'live-session-invalid: the owner record has no endpoint';
    } catch (cause) {
      error = `live-session-invalid: ${cause instanceof Error ? cause.message : String(cause)}`;
    }
  }
  return { kind: 'invalid', error };
}

/** Remove a record only while it still names the given owner (or any unreadable record). */
async function removeSessionRecord(
  root: string,
  snapshot: boolean,
  expected: LiveDevSessionFile | undefined,
): Promise<void> {
  const current = await readSessionRecord(root, snapshot);
  if (current.kind === 'none') return;
  if (
    current.kind === 'record' &&
    (expected === undefined || !sameSessionOwner(expected, current.session))
  )
    return;
  await removeLiveDevSession(root, { snapshot });
}

function stoppedResult(root: string) {
  return { ok: true, value: { root, phase: 'stopped' } };
}

function refused(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === 'ECONNREFUSED';
}

export async function liveDevStatus(
  rootInput: string,
  options: { readonly snapshot?: boolean } = {},
  requestTimeoutMs?: number,
): Promise<unknown> {
  const root = resolve(rootInput);
  const record = await readSessionRecord(root, options.snapshot);
  if (record.kind === 'none') return stoppedResult(root);
  if (record.kind === 'invalid')
    return { ok: true, value: { root, phase: 'unreachable', error: record.error } };
  const { session } = record;
  try {
    return await requestJson(session, '/status', 'GET', undefined, requestTimeoutMs);
  } catch (error) {
    // Nothing listens and the recorded process is gone: a crash or reboot leftover.
    if (refused(error) && !processAlive(session.pid)) {
      await removeSessionRecord(root, options.snapshot === true, session);
      return stoppedResult(root);
    }
    return completeCommand({
      root,
      phase: 'unreachable',
      endpoint: session.endpoint,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

async function projectRootSpellings(root: string): Promise<readonly string[]> {
  const { resolveProjectDirectory } = await import('./project.js');
  const canonicalRoot = await resolveProjectDirectory(root);
  return canonicalRoot === root ? [root] : [root, canonicalRoot];
}

/** Owners whose record was lost keep a browser and project child alive; release them. */
async function terminateOrphanOwners(root: string, snapshot: boolean): Promise<void> {
  const orphans = await liveDaemonOrphans(
    await projectRootSpellings(root),
    snapshot ? 'snapshot' : 'live',
  );
  await Promise.all(orphans.map((pid) => terminateLiveDaemon(pid).catch(() => false)));
}

const LIVE_STOP_REQUEST_TIMEOUT_MS = 30_000;
const LIVE_UNRESPONSIVE_MS = 10_000;

async function stopOwnerRequest(session: LiveDevSessionFile): Promise<unknown> {
  try {
    const response = await requestJson(
      session,
      '/stop',
      'POST',
      undefined,
      LIVE_STOP_REQUEST_TIMEOUT_MS,
    );
    if ((response as { ok?: unknown } | null)?.ok === true) return response;
  } catch {
    // The owner may already be stopped; the caller can recover through the recorded process.
  }
  return undefined;
}

/**
 * End the recorded owner process: graceful stop first, then a signal to a
 * verified owner. A pid that belongs to another program (reused after a crash
 * or reboot, or an embedding host) is never signalled.
 */
async function endOwnerProcess(
  root: string,
  session: LiveDevSessionFile,
  graceful: boolean,
): Promise<CommandError | undefined> {
  const stopped = graceful && (await stopOwnerRequest(session)) !== undefined;
  if (!processAlive(session.pid)) return undefined;
  const kind = await liveDaemonProcess(session.pid, await projectRootSpellings(root));
  if (kind === 'daemon') {
    if (stopped && (await exited(session.pid, 10_000))) return undefined;
    if (await terminateLiveDaemon(session.pid)) return undefined;
  } else if (kind === 'other' || stopped) return undefined;
  return commandError(
    'live-unreachable',
    'The recorded owner does not respond and could not be stopped.',
    { pid: session.pid, endpoint: session.endpoint },
  );
}

/** Retire the recorded owner and its leftovers so a new owner can start. */
async function retireOwner(
  root: string,
  snapshot: boolean,
  session: LiveDevSessionFile | undefined,
  graceful: boolean,
): Promise<CommandError | undefined> {
  if (session !== undefined) {
    const failure = await endOwnerProcess(root, session, graceful);
    if (failure !== undefined) return failure;
  }
  await removeSessionRecord(root, snapshot, session);
  await terminateOrphanOwners(root, snapshot);
  if (snapshot) await clearDeadRunClaim(root).catch(() => {});
  return undefined;
}

/** Status of a recorded owner, tolerating a briefly busy owner. */
async function recordedOwnerStatus(session: LiveDevSessionFile): Promise<unknown> {
  const deadline = Date.now() + LIVE_UNRESPONSIVE_MS;
  for (;;) {
    try {
      return await requestJson(session, '/status', 'GET');
    } catch (error) {
      if (refused(error) || !processAlive(session.pid) || Date.now() >= deadline) return undefined;
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 500));
    }
  }
}

type OwnerDecision =
  | { readonly action: 'none' }
  | { readonly action: 'reuse'; readonly status: unknown }
  | {
      readonly action: 'replace';
      readonly reason: string;
      readonly session: LiveDevSessionFile | undefined;
      readonly reachable: boolean;
    };

function ownerPhase(status: unknown): unknown {
  const value = (status as { readonly value?: { readonly phase?: unknown } } | null)?.value;
  return value?.phase;
}

function ownerStartupStage(status: unknown): string | undefined {
  const value = (status as { readonly value?: { readonly startupStage?: unknown } } | null)?.value;
  return typeof value?.startupStage === 'string' && value.startupStage.length > 0
    ? value.startupStage
    : undefined;
}

function emitStartupStageProgress(
  status: unknown,
  startedAt: number,
  lastReportedStage: string | undefined,
): string | undefined {
  const stage = ownerStartupStage(status);
  if (stage === undefined || stage === lastReportedStage) return lastReportedStage;
  const elapsedSeconds = ((Date.now() - startedAt) / 1000).toFixed(1);
  process.stderr.write(`[forgeax] dev start: ${stage} (${elapsedSeconds}s)\n`);
  return stage;
}

function ownerTransitioning(phase: unknown): boolean {
  return phase === 'starting' || phase === 'waiting' || phase === 'reloading';
}

/** Whether `dev start` can reuse the recorded owner, or must replace it. */
async function inspectOwner(
  root: string,
  snapshot: boolean,
  requested: RequestedOwnerOptions,
): Promise<OwnerDecision> {
  const record = await readSessionRecord(root, snapshot);
  if (record.kind === 'none') return { action: 'none' };
  if (record.kind === 'invalid')
    return { action: 'replace', reason: record.error, session: undefined, reachable: false };
  const { session } = record;
  const status = await recordedOwnerStatus(session);
  const phase = ownerPhase(status);
  const replace = (reason: string, reachable = true): OwnerDecision => ({
    action: 'replace',
    reason,
    session,
    reachable,
  });
  if (status === undefined) return replace('unresponsive', false);
  // A failed owner retries from scratch; start means a running owner afterwards.
  if (phase === 'stopped' || phase === 'failed' || phase === undefined) return replace(`${phase}`);
  if (session.build !== (await currentLiveDevBuild())) return replace('build');
  const changed = changedLiveOptions(session.options, requested);
  if (changed.length > 0) return replace(`options: ${changed.join(', ')}`);
  return { action: 'reuse', status };
}

async function clearDeadRunClaim(root: string): Promise<void> {
  const path = resolve(runStateDirectory(root), 'owner.json');
  let pid: number;
  try {
    ({ pid } = JSON.parse(await readFile(path, 'utf8')) as { pid: number });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('Invalid run owner claim.');
  try {
    process.kill(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    await unlink(path);
  }
}

/** `dev stop` is idempotent: any recorded, dead, unresponsive or unreadable owner ends stopped. */
async function stopRecordedOwner(root: string, snapshot: boolean): Promise<unknown> {
  const record = await readSessionRecord(root, snapshot);
  if (record.kind === 'record') {
    const response = await stopOwnerRequest(record.session);
    if (response !== undefined) {
      if (processAlive(record.session.pid)) {
        const kind = await liveDaemonProcess(record.session.pid, await projectRootSpellings(root));
        if (kind === 'daemon' && !(await exited(record.session.pid, 10_000))) {
          if (!(await terminateLiveDaemon(record.session.pid))) {
            return {
              ok: false,
              error: commandError(
                'live-unreachable',
                'The live daemon acknowledged stop but did not exit.',
                { pid: record.session.pid, endpoint: record.session.endpoint },
              ),
            };
          }
        }
      }
      await removeSessionRecord(root, snapshot, record.session);
      await terminateOrphanOwners(root, snapshot);
      if (snapshot) await clearDeadRunClaim(root).catch(() => {});
      return response;
    }
  }
  const session = record.kind === 'record' ? record.session : undefined;
  const failure = await retireOwner(root, snapshot, session, false);
  return failure === undefined ? stoppedResult(root) : { ok: false, error: failure };
}

type OwnerDelivery =
  | { readonly kind: 'response'; readonly value: unknown }
  /** No owner received the request; `result` is what a caller without on-demand start sees. */
  | { readonly kind: 'absent'; readonly result: unknown }
  /** The owner may have received the request; it must not be sent again. */
  | { readonly kind: 'unreachable'; readonly result: unknown };

async function sendToRecordedOwner(
  root: string,
  operation: string,
  value: unknown,
  options: {
    readonly snapshot?: boolean;
    readonly requestTimeoutMs?: number;
    readonly signal?: AbortSignal;
  },
): Promise<OwnerDelivery> {
  const snapshot = options.snapshot;
  const record = await readSessionRecord(root, snapshot);
  if (record.kind !== 'record') {
    const isRhiCapture = operation === 'rhi/capture';
    const result =
      operation === 'observe'
        ? { ok: true, value: { status: { root, phase: 'stopped' }, image: null, logs: [] } }
        : rejectCommand(
            commandError(
              'live-not-running',
              isRhiCapture
                ? 'Start the live execution owner with --rhi-capture true for this project before capturing RHI work; static project preview serves sealed files and cannot accept live commands.'
                : 'Start the live execution owner for this project; static project preview serves sealed files and cannot accept live commands.',
              {
                root,
                operation,
                executionOwner: snapshot ? 'run' : 'dev',
                start: [
                  'forgeax',
                  snapshot ? 'run' : 'dev',
                  'start',
                  '--root',
                  root,
                  ...(isRhiCapture ? ['--rhi-capture', 'true'] : []),
                ],
              },
            ),
          );
    return { kind: 'absent', result };
  }
  try {
    return {
      kind: 'response',
      value: await requestJson(
        record.session,
        `/${operation}`,
        'POST',
        value,
        options.requestTimeoutMs,
        options.signal,
      ),
    };
  } catch (error) {
    const result = rejectCommand(
      commandError('live-unreachable', 'The recorded owner did not respond; inspect dev status.', {
        cause: error instanceof Error ? error.message : String(error),
      }),
    );
    // A refused connection never reached an owner; a dead recorded pid cannot answer.
    return refused(error) && !processAlive(record.session.pid)
      ? { kind: 'absent', result }
      : { kind: 'unreachable', result };
  }
}

/**
 * An existing owner that is still starting, waiting for its App bridge or
 * replacing its runtime (for example after an edit) resolves on its own; wait for it within the project
 * startup budget instead of reporting a transient phase as a failed start.
 */
async function awaitExistingOwner(
  root: string,
  options: { readonly snapshot?: boolean },
  existing: unknown,
): Promise<unknown> {
  if (!ownerTransitioning(ownerPhase(existing))) return existing;
  const policy = await readStartupBudget(root, DEV_PREPARATION_TIMEOUT_MS);
  if (!policy.ok) return policy;
  const deadline = policy.value === null ? Infinity : Date.now() + policy.value;
  const startedAt = Date.now();
  let lastReportedStage = emitStartupStageProgress(existing, startedAt, undefined);
  let status = existing;
  while (ownerTransitioning(ownerPhase(status)) && Date.now() < deadline) {
    await new Promise((resolveDelay) => setTimeout(resolveDelay, LIVE_DEV_POLL_INTERVAL_MS));
    status = await liveDevStatus(root, options);
    lastReportedStage = emitStartupStageProgress(status, startedAt, lastReportedStage);
  }
  return status;
}

function requestedOptions(options: LiveStartOptions): RequestedOwnerOptions {
  return {
    headless: options.headless,
    backend: options.backend,
    rhiCapture: options.rhiCapture,
    gpuPassTiming: process.env.FORGEAX_GPU_PASS_TIMING === '1',
    workers: options.workers,
    animation: options.animation === undefined ? undefined : animationPlayback(options.animation),
  };
}

function startLockPath(root: string, snapshot: boolean): string {
  return snapshot
    ? resolve(runStateDirectory(root), 'start.lock')
    : resolve(root, '.forgeax', 'dev-start.lock');
}

async function startTimeout(lockPath?: string): Promise<CommandResult<never>> {
  const lock = lockPath === undefined ? undefined : await inspectStartLock(lockPath);
  const holderHint =
    lock?.holderPid === undefined
      ? ''
      : ` Start lock ${lock.lockPath} is held by pid ${lock.holderPid} (alive=${String(lock.holderAlive)}).`;
  return rejectCommand(
    commandError(
      'live-start-timeout',
      `Startup did not finish before the deadline; dev status reports whether the owner is still running.${holderHint}`,
      lock === undefined ? undefined : { startLock: lock },
    ),
  );
}

function daemonEnvironment(options: LiveStartOptions): NodeJS.ProcessEnv {
  return {
    ...backendHeapEnv(process.env, totalmem(), process.constrainedMemory()),
    ...(options.headless === undefined ? {} : { FORGEAX_DEV_HEADLESS: String(options.headless) }),
    ...(options.backend === undefined ? {} : { FORGEAX_DEV_BACKEND: options.backend }),
    ...(options.workers === undefined
      ? {}
      : { FORGEAX_EXECUTION_WORKERS: JSON.stringify(options.workers) }),
    ...(options.animation === undefined
      ? {}
      : { FORGEAX_ANIMATION_PLAYBACK: JSON.stringify(animationPlayback(options.animation)) }),
    ...(options.rhiCapture === undefined
      ? {}
      : { FORGEAX_DEV_RHI_CAPTURE: options.rhiCapture ? '1' : '0' }),
    ...(options.port === undefined ? {} : { FORGEAX_DEV_PORT: String(options.port) }),
  };
}

/** A short status timeout cannot decide the longer startup of our own still-live child. */
async function ownStartupTimeout(
  root: string,
  options: LiveStartOptions,
  status: unknown,
  childPid: number | undefined,
  port: number,
): Promise<boolean> {
  const value = (status as { value?: { phase?: unknown; error?: unknown } }).value;
  if (value?.phase !== 'unreachable' || value.error !== LIVE_DEV_REQUEST_TIMEOUT) return false;
  if (childPid === undefined) return false;
  const recorded = await readSession(root, options.snapshot).catch(() => undefined);
  return (
    sameSessionOwner({ pid: childPid, endpoint: `http://127.0.0.1:${port}` }, recorded) &&
    processAlive(childPid)
  );
}

async function reapFailedSnapshotDaemon(root: string, childPid: number | undefined): Promise<void> {
  await stopRecordedOwner(root, true).catch(() => {});
  if (childPid !== undefined && processAlive(childPid)) {
    const kind = await liveDaemonProcess(childPid, await projectRootSpellings(root)).catch(
      () => 'other' as const,
    );
    if (kind === 'daemon') await terminateLiveDaemon(childPid).catch(() => {});
  }
  await removeLiveDevSession(root, { snapshot: true }).catch(() => {});
  await clearDeadRunClaim(root).catch(() => {});
}

async function startDetached(
  root: string,
  options: LiveStartOptions,
  port: number,
  deadline: number,
): Promise<unknown> {
  const child = spawn(
    process.execPath,
    [
      CLI_ENTRY,
      '--__forgeax-live-daemon',
      root,
      String(port),
      options.snapshot ? 'snapshot' : 'live',
    ],
    {
      detached: true,
      stdio: 'ignore',
      env: {
        ...daemonEnvironment(options),
        ...(process.env.FORGEAX_WORKSPACE_TIMING === '1'
          ? { FORGEAX_STARTUP_TIMING_LOG: resolve(root, '.forgeax/dev-startup.log') }
          : {}),
      },
    },
  );
  child.unref();
  const file = sessionPath(root, options.snapshot);
  const startedAt = Date.now();
  let lastReportedStage: string | undefined;
  // Building the project child and opening the controlled Page are bounded by
  // the same startup path as an ordinary `project preview`; a cold SDK tree
  // can take longer than a short CLI polling window. Keep the daemon detached
  // while the caller waits for its terminal starting state.
  while (Date.now() < deadline) {
    try {
      await access(file);
      // A readiness probe shares the startup budget; it does not own a full CLI status wait.
      const status = await liveDevStatus(
        root,
        options,
        Math.max(1, Math.min(LIVE_DEV_STARTUP_STATUS_TIMEOUT_MS, deadline - Date.now())),
      );
      lastReportedStage = emitStartupStageProgress(status, startedAt, lastReportedStage);
      const phase = ownerPhase(status);
      if (
        phase !== undefined &&
        !ownerTransitioning(phase) &&
        !(await ownStartupTimeout(root, options, status, child.pid, port))
      ) {
        if (options.snapshot === true && phase !== 'ready') {
          await reapFailedSnapshotDaemon(root, child.pid);
        }
        return readyResult(status, { snapshot: options.snapshot === true });
      }
    } catch {
      // The daemon may not have published its session file yet.
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, LIVE_DEV_POLL_INTERVAL_MS));
  }
  if (options.snapshot === true) {
    await reapFailedSnapshotDaemon(root, child.pid);
  }
  return startTimeout();
}

export async function removeLiveDevSession(
  rootInput: string,
  options: { readonly snapshot?: boolean } = {},
): Promise<void> {
  try {
    await unlink(sessionPath(resolve(rootInput), options.snapshot));
  } catch {
    // The service owns the session file and may remove it during shutdown.
  }
}

export interface LiveDevClientBindings<TStatus> {
  readonly runDaemon: (
    rootInput: string,
    port: number,
    sessionFile: string | undefined,
    options: LiveDevDaemonClientOptions & { readonly onReady?: (status: TStatus) => void },
  ) => Promise<void>;
  readonly publicStatus: (status: TStatus) => unknown;
  readonly startsOwnerOnDemand: (operation: string) => boolean;
}

export function createLiveDevClient<TStatus, TOperation extends string>(
  bindings: LiveDevClientBindings<TStatus>,
) {
  function startInProcess(root: string, options: LiveStartOptions, port: number): Promise<unknown> {
    const { inProcess, ...configuration } = options;
    if (inProcess === undefined) throw new Error('Missing in-process owner composition.');
    inProcess.signal.throwIfAborted();
    const startup = new AbortController();
    return new Promise((resolveReady, rejectReady) => {
      const closed = bindings.runDaemon(root, port, sessionPath(root, options.snapshot), {
        ...configuration,
        ...inProcess,
        signal: AbortSignal.any([inProcess.signal, startup.signal]),
        onReady: (status) =>
          resolveReady(readyResult({ ok: true, value: bindings.publicStatus(status) })),
      });
      void closed.catch(rejectReady);
      try {
        inProcess.onStart?.(closed);
      } catch (error) {
        startup.abort(error);
        rejectReady(error);
      }
    });
  }

  async function startLocked(
    root: string,
    options: LiveStartOptions,
    deadline: number,
  ): Promise<unknown> {
    const snapshot = options.snapshot === true;
    let decision: OwnerDecision;
    try {
      decision = await inspectOwner(root, snapshot, requestedOptions(options));
      if (decision.action === 'reuse')
        return readyResult(await awaitExistingOwner(root, options, decision.status), {
          snapshot,
        });
      if (decision.action === 'none') await terminateOrphanOwners(root, snapshot);
      else {
        const failure = await retireOwner(root, snapshot, decision.session, decision.reachable);
        if (failure !== undefined) return { ok: false, error: failure };
      }
    } catch (error) {
      return rejectCommand(
        commandError(
          'live-discovery-invalid',
          'Inspect the existing dev session before starting another owner.',
          { cause: String(error) },
        ),
      );
    }
    if (snapshot) {
      await clearDeadRunClaim(root).catch(() => {});
      const claimed = await access(resolve(runStateDirectory(root), 'owner.json')).then(
        () => true,
        (error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') return false;
          throw error;
        },
      );
      if (claimed)
        return rejectCommand(
          commandError(
            'run-owner-busy',
            'The previous run is starting or stopping. Wait for its lifecycle to finish; use stop to clear a dead owner.',
          ),
        );
    }
    const port = await materializeViteDevPort();
    if (options.inProcess !== undefined) return startInProcess(root, options, port);
    return startDetached(root, options, port, deadline);
  }

  /**
   * `dev start` is idempotent: it reuses a healthy owner of this build with the
   * requested options and replaces any other recorded owner (dead, unresponsive,
   * failed, from another DevKit build or with different explicit options).
   */
  async function startLiveDev(rootInput: string, options: LiveStartOptions = {}): Promise<unknown> {
    const root = resolve(rootInput);
    if (options.snapshot && options.inProcess)
      return {
        ok: false,
        error: commandError(
          'run-owner-invalid',
          'Independent runs require a detached Engine owner.',
        ),
      };
    const startupPolicy = await readStartupBudget(root, DEV_PREPARATION_TIMEOUT_MS);
    if (!startupPolicy.ok) return startupPolicy;
    const deadline = startupPolicy.value === null ? Infinity : Date.now() + startupPolicy.value;
    const lockPath = startLockPath(root, options.snapshot === true);
    // Parallel starts for one project converge on one owner.
    const release = await traceDevStartup('start-lock', () => acquireStartLock(lockPath, deadline));
    if (release === undefined) return startTimeout(lockPath);
    try {
      return await traceDevStartup('owner-ready', () => startLocked(root, options, deadline));
    } finally {
      await release();
    }
  }

  async function liveDevControl(
    rootInput: string,
    operation: TOperation,
    value?: unknown,
    options: {
      readonly snapshot?: boolean;
      /** Response deadline for an operation that runs longer than the default (a play). */
      readonly requestTimeoutMs?: number;
      /** Aborting closes the request; the owner cancels an admitted play. */
      readonly signal?: AbortSignal;
    } = {},
  ): Promise<unknown> {
    const root = resolve(rootInput);
    if (operation === 'stop') return stopRecordedOwner(root, options.snapshot === true);
    const onDemand = options.snapshot !== true && bindings.startsOwnerOnDemand(operation);
    const first = await sendToRecordedOwner(root, operation, value, options);
    if (first.kind === 'response') return first.value;
    if (!onDemand || first.kind === 'unreachable') return first.result;
    // Nothing received the request, so starting an owner and sending it once is
    // the same operation the agent would get after `dev start`.
    const started = (await startLiveDev(root)) as { readonly ok?: unknown };
    if (started.ok !== true) return started;
    const second = await sendToRecordedOwner(root, operation, value, options);
    return second.kind === 'response' ? second.value : second.result;
  }

  return { startLiveDev, liveDevControl };
}
