import { type FSWatcher, watch } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { BrowserCaptureRuntimeWitness, BrowserCaptureSession } from './browser-capture.js';
import {
  classifyWebGpuShaderError,
  type LatchedShaderError,
  RENDERER_ERROR_RECENT_FRAMES,
} from './capture-render-failure.js';
import { isFilesystemPathWithin } from './filesystem-path.js';
import { isExcludedInputDirectoryName } from './live-project-inputs.js';
import type { CommandError, CommandResult } from './types.js';

export interface LiveShaderFault {
  readonly hint: string;
  readonly shaderError?: LatchedShaderError;
  readonly fatalError?: string;
  readonly rendererError?: BrowserCaptureRuntimeWitness['rendererError'];
  readonly consoleErrors?: readonly string[];
  readonly pageErrors?: readonly string[];
}

export interface LiveLookViewSummary {
  readonly name: string;
  readonly screenshot: string;
  readonly width: number;
  readonly height: number;
}

type BrowserCaptureReport = ReturnType<BrowserCaptureSession['report']>;

const MAX_SHADER_HINT_CHARS = 220;
const SHADER_DETAIL_POINTER = ' (see detail.shaderError.message)';

function shaderHintHeadline(message: string): string {
  const lines = message
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const first = lines[0] ?? message.trim();
  const second = lines[1];
  return second !== undefined && first.endsWith(':') ? `${first} ${second}` : first;
}

/**
 * Format a concise single-line shader fault hint (<= 220 chars) pointing to
 * `detail.shaderError.message` whenever the compiler diagnostic is multi-line
 * or exceeds the cap.
 */
export function formatShaderErrorHint(
  message: string,
  prefix = 'Shader/pipeline compilation error',
): string {
  const headline = shaderHintHeadline(message);
  const base =
    headline.startsWith(`${prefix}:`) || headline.startsWith('Renderer/shader fault')
      ? headline
      : `${prefix}: ${headline}`;
  const hasPointer = base.includes('detail.shaderError.message');
  const needsPointer =
    !hasPointer && (message.includes('\n') || base.length > MAX_SHADER_HINT_CHARS);
  if (!needsPointer) return base;
  const maxBody = MAX_SHADER_HINT_CHARS - SHADER_DETAIL_POINTER.length;
  const body =
    base.length <= maxBody ? base : `${base.slice(0, Math.max(0, maxBody - 1)).trimEnd()}…`;
  return `${body}${SHADER_DETAIL_POINTER}`;
}

export function isDuplicateShaderErrorText(candidate: string, shaderMessage: string): boolean {
  const a = candidate.trim();
  const b = shaderMessage.trim();
  if (a.length === 0 || b.length === 0) return false;
  if (a === b) return true;
  return b.length >= 24 && (a.includes(b) || (a.length >= 24 && b.includes(a)));
}

function dedupeErrorList(
  errors: readonly string[] | undefined,
  shaderMessage: string | undefined,
): readonly string[] | undefined {
  if (errors === undefined || errors.length === 0) return undefined;
  if (shaderMessage === undefined) return errors;
  const filtered = errors.filter((entry) => !isDuplicateShaderErrorText(entry, shaderMessage));
  return filtered.length === 0 ? undefined : filtered;
}

function dedupeRendererError(
  rendererError: BrowserCaptureRuntimeWitness['rendererError'],
  shaderMessage: string | undefined,
): BrowserCaptureRuntimeWitness['rendererError'] {
  if (rendererError === null || shaderMessage === undefined) return rendererError;
  const msgDup = isDuplicateShaderErrorText(rendererError.message, shaderMessage);
  const firstDup =
    rendererError.firstError !== undefined &&
    isDuplicateShaderErrorText(rendererError.firstError.message, shaderMessage);
  if (msgDup && (rendererError.firstError === undefined || firstDup)) return null;
  if (firstDup) {
    const { firstError: _omitted, ...rest } = rendererError;
    return rest;
  }
  if (msgDup) {
    return { ...rendererError, message: formatShaderErrorHint(rendererError.message) };
  }
  return rendererError;
}

function recentReportErrors(
  report: BrowserCaptureReport,
  shaderMessage?: string,
): {
  readonly consoleErrors?: readonly string[];
  readonly pageErrors?: readonly string[];
} {
  const consoleErrors = dedupeErrorList(report.consoleErrors, shaderMessage)?.slice(0, 8);
  const pageErrors = dedupeErrorList(report.pageErrors, shaderMessage)?.slice(0, 8);
  return {
    ...(consoleErrors === undefined ? {} : { consoleErrors }),
    ...(pageErrors === undefined ? {} : { pageErrors }),
  };
}

function buildFatalShaderFault(
  fatalError: string,
  rendererError: BrowserCaptureRuntimeWitness['rendererError'],
): LiveShaderFault {
  const severity = classifyWebGpuShaderError(fatalError);
  if (severity === null) {
    return {
      hint: `Fatal runtime error: ${fatalError}`,
      fatalError,
      ...(rendererError === null ? {} : { rendererError }),
    };
  }
  const dedupedRenderer = dedupeRendererError(rendererError, fatalError);
  return {
    hint: formatShaderErrorHint(fatalError),
    shaderError: {
      severity,
      source: 'fatal',
      message: fatalError,
      count: 1,
    },
    ...(dedupedRenderer === null ? {} : { rendererError: dedupedRenderer }),
  };
}

function buildRendererShaderFault(
  rendererError: NonNullable<BrowserCaptureRuntimeWitness['rendererError']>,
): LiveShaderFault {
  const primaryMessage = rendererError.firstError?.message ?? rendererError.message;
  const primaryCode = rendererError.firstError?.code ?? rendererError.code;
  const frame = rendererError.firstError?.frame ?? rendererError.frame;
  const severity = classifyWebGpuShaderError(primaryMessage, primaryCode);
  const prefix = `Renderer/shader fault (${primaryCode} at frame ${frame})`;
  if (severity === null) {
    return {
      hint: `${prefix}: ${primaryMessage}`,
      rendererError,
    };
  }
  const dedupedRenderer = dedupeRendererError(rendererError, primaryMessage);
  return {
    hint: formatShaderErrorHint(primaryMessage, prefix),
    shaderError: {
      severity,
      source: 'renderer',
      code: primaryCode,
      message: primaryMessage,
      frame,
      count: rendererError.count,
    },
    ...(dedupedRenderer === null ? {} : { rendererError: dedupedRenderer }),
  };
}

function findLogShaderFault(report: BrowserCaptureReport): LiveShaderFault | undefined {
  for (const text of [...report.pageErrors, ...report.consoleErrors]) {
    const severity = classifyWebGpuShaderError(text);
    if (severity !== null) {
      return {
        hint: formatShaderErrorHint(text),
        shaderError: {
          severity,
          source: report.pageErrors.includes(text) ? 'pageerror' : 'console',
          message: text,
          count: 1,
        },
        ...recentReportErrors(report, text),
      };
    }
  }
  return undefined;
}

export async function inspectLiveShaderFault(
  session: BrowserCaptureSession,
  resolveRealm: (
    session: BrowserCaptureSession,
  ) => Parameters<typeof import('./browser-capture.js').runtimeWitness>[0],
): Promise<LiveShaderFault | undefined> {
  const report = session.report();
  let runtime: BrowserCaptureRuntimeWitness | undefined;
  try {
    const realm = resolveRealm(session);
    const { runtimeWitness } = await import('./browser-capture.js');
    runtime = await runtimeWitness(realm, false);
  } catch {
    // Page may be closing or navigating; fall back to observer report.
  }
  const shaderError = report.shaderError;
  const rendererError = runtime?.rendererError ?? null;
  const fatalError = runtime?.fatalError ?? null;
  if (shaderError !== undefined) {
    const dedupedFatal =
      fatalError !== null && !isDuplicateShaderErrorText(fatalError, shaderError.message)
        ? fatalError
        : null;
    const dedupedRenderer = dedupeRendererError(rendererError, shaderError.message);
    return {
      hint: formatShaderErrorHint(shaderError.message),
      shaderError,
      ...(dedupedFatal === null ? {} : { fatalError: dedupedFatal }),
      ...(dedupedRenderer === null ? {} : { rendererError: dedupedRenderer }),
      ...recentReportErrors(report, shaderError.message),
    };
  }
  if (fatalError !== null) return buildFatalShaderFault(fatalError, rendererError);
  if (rendererError !== null && rendererError.framesAgo <= RENDERER_ERROR_RECENT_FRAMES) {
    return buildRendererShaderFault(rendererError);
  }
  return findLogShaderFault(report);
}

export function liveShaderFaultDetail(
  fault: LiveShaderFault,
  revision: string,
  views?: readonly LiveLookViewSummary[],
): Record<string, unknown> {
  const shaderMessage = fault.shaderError?.message;
  const fatalError =
    fault.fatalError !== undefined &&
    (shaderMessage === undefined || !isDuplicateShaderErrorText(fault.fatalError, shaderMessage))
      ? fault.fatalError
      : undefined;
  const rendererError =
    fault.rendererError === undefined
      ? undefined
      : (dedupeRendererError(fault.rendererError, shaderMessage) ?? undefined);
  const consoleErrors = dedupeErrorList(fault.consoleErrors, shaderMessage);
  const pageErrors = dedupeErrorList(fault.pageErrors, shaderMessage);
  return {
    revision,
    ...(fault.shaderError === undefined ? {} : { shaderError: fault.shaderError }),
    ...(fatalError === undefined ? {} : { fatalError }),
    ...(rendererError === undefined ? {} : { rendererError }),
    ...(consoleErrors === undefined ? {} : { consoleErrors }),
    ...(pageErrors === undefined ? {} : { pageErrors }),
    ...(views === undefined
      ? {}
      : {
          views: views.map(({ name, screenshot, width, height }) => ({
            name,
            screenshot,
            width,
            height,
          })),
        }),
  };
}

export async function detectFlatCanvasFailure(
  session: BrowserCaptureSession,
  views: readonly LiveLookViewSummary[],
  revision: string,
): Promise<{ readonly hint: string; readonly detail: Record<string, unknown> } | undefined> {
  const report = session.report();
  if ((report.consoleErrors.length === 0 && report.pageErrors.length === 0) || views.length === 0)
    return undefined;
  const [{ parseImage }, { summarizeCapturePixels }] = await Promise.all([
    import('@forgeax/engine-image/parse-image'),
    import('./browser-capture.js'),
  ]);
  const renderedStates = await Promise.all(
    views.map(async (view) => {
      try {
        const decoded = parseImage(await readFile(view.screenshot), 'image/png', {
          mipmap: false,
        });
        if (!decoded.ok) return true;
        return summarizeCapturePixels(
          decoded.value.bytes,
          decoded.value.width,
          decoded.value.height,
        ).rendered;
      } catch {
        return true;
      }
    }),
  );
  if (!renderedStates.every((rendered) => !rendered)) return undefined;
  const firstError = report.pageErrors[0] ?? report.consoleErrors[0] ?? 'Unknown render error';
  return {
    hint: `Captured canvas is flat after runtime error: ${firstError}`,
    detail: {
      revision,
      reason: 'flat-canvas',
      consoleErrors: report.consoleErrors.slice(0, 8),
      pageErrors: report.pageErrors.slice(0, 8),
      views: views.map(({ name, screenshot, width, height }) => ({
        name,
        screenshot,
        width,
        height,
      })),
    },
  };
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function isValidReadyTimeoutMs(value: unknown): value is number | undefined {
  return (
    value === undefined || (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)
  );
}

export function selectReloadProjectMode(
  keepProject: boolean,
  tryInPlace: boolean,
): 'keep' | 'in-place' | 'replace' {
  if (keepProject) return 'keep';
  if (tryInPlace) return 'in-place';
  return 'replace';
}

/**
 * True when a startup/reload failure was caused by a concurrent edit during an
 * active Pack source scan or plugin compilation.
 */
export function isSourceRevisionConflictError(error: unknown): boolean {
  if (error === undefined || error === null) return false;
  if (typeof error === 'object') {
    const visited = new Set<object>();
    const queue: unknown[] = [error];
    for (let steps = 0; steps < 24 && queue.length > 0; steps++) {
      const cur = queue.shift();
      if (cur === null || typeof cur !== 'object' || visited.has(cur)) continue;
      visited.add(cur);
      const record = cur as {
        readonly code?: unknown;
        readonly retryableConflict?: unknown;
        readonly cause?: unknown;
        readonly detail?: unknown;
        readonly errorDetail?: unknown;
      };
      if (record.code === 'pack-source-revision-conflict' || record.retryableConflict === true)
        return true;
      if (record.cause !== undefined) queue.push(record.cause);
      if (record.errorDetail !== undefined) queue.push(record.errorDetail);
      if (record.detail !== null && typeof record.detail === 'object') {
        const detail = record.detail as { readonly cause?: unknown; readonly code?: unknown };
        if (detail.code === 'pack-source-revision-conflict') return true;
        if (detail.cause !== undefined) queue.push(detail.cause);
      }
    }
  }
  const text = error instanceof Error ? error.message : String(error);
  return (
    text.includes('pack-source-revision-conflict') ||
    text.includes('source changed during plugin compilation')
  );
}

export interface ExplicitReloadDriver {
  readonly snapshot: boolean;
  readonly isReadyClean: () => boolean;
  readonly currentInputs: () => string | undefined;
  readonly reloadInFlight: () => Promise<void> | undefined;
  readonly reloadRequested: () => false | 'inputs' | 'coalesce-if-current' | 'explicit';
  readonly activeReloadReason: () => 'startup' | 'inputs' | 'explicit';
  readonly reloadPageOpened: () => boolean;
  readonly markCoalesceIfCurrent: () => void;
  readonly checkInputs: () => Promise<string>;
  readonly hasLatchedFault: () => Promise<boolean>;
  readonly triggerReload: (options?: {
    readonly pageOnly?: boolean;
    readonly coldRebuild?: boolean;
  }) => Promise<void>;
}

/**
 * Idempotent explicit `dev reload` handler:
 * - `--rebuild` always performs a full cold backend/pack rebuild + page reload.
 * - Snapshot runs always perform a reload.
 * - If an in-flight reload already targets the current disk inputs (even after
 *   its replacement browser page has opened), await it instead of queueing a
 *   duplicate build (including `--force` arriving during a matching watcher
 *   `inputs` reload).
 * - If the running session is already `ready`, connected, matches current disk
 *   inputs, and has no latched shader/runtime fault:
 *   - plain `dev reload` returns `{ reused: true }` immediately;
 *   - `--force` performs a fast `pageOnly` refresh (reusing the running backend
 *     serving the exact `inputVersion` instead of duplicating a 25–35s rebuild).
 */
function canAwaitInFlightReload(
  driver: ExplicitReloadDriver,
  latestInputs: string | undefined,
  force: boolean,
): boolean {
  const matchesInFlight =
    (latestInputs !== undefined && latestInputs === driver.currentInputs()) ||
    (driver.activeReloadReason() === 'inputs' && !driver.reloadPageOpened());
  return (
    matchesInFlight &&
    driver.reloadRequested() !== 'explicit' &&
    (!force || driver.activeReloadReason() === 'inputs')
  );
}

async function isReusableReadySession(
  driver: ExplicitReloadDriver,
  latestInputs: string | undefined,
): Promise<boolean> {
  if (
    driver.reloadRequested() ||
    !driver.isReadyClean() ||
    latestInputs === undefined ||
    latestInputs !== driver.currentInputs()
  ) {
    return false;
  }
  const faulted = await driver.hasLatchedFault();
  return (
    !faulted &&
    driver.reloadInFlight() === undefined &&
    !driver.reloadRequested() &&
    driver.isReadyClean()
  );
}

export async function executeExplicitLiveReload(
  driver: ExplicitReloadDriver,
  force: boolean,
  rebuild = false,
): Promise<{ readonly reused: boolean }> {
  if (rebuild) {
    await driver.triggerReload({ pageOnly: false, coldRebuild: true });
    return { reused: false };
  }
  if (driver.snapshot) {
    await driver.triggerReload();
    return { reused: false };
  }
  let latestInputs: string | undefined;
  try {
    latestInputs = await driver.checkInputs();
  } catch {
    latestInputs = undefined;
  }
  const inFlight = driver.reloadInFlight();
  if (inFlight !== undefined) {
    if (canAwaitInFlightReload(driver, latestInputs, force)) {
      driver.markCoalesceIfCurrent();
      await inFlight;
      return { reused: false };
    }
    await driver.triggerReload({ pageOnly: false });
    return { reused: false };
  }
  if (await isReusableReadySession(driver, latestInputs)) {
    if (force) {
      await driver.triggerReload({ pageOnly: true });
      return { reused: false };
    }
    return { reused: true };
  }
  await driver.triggerReload({ pageOnly: false });
  return { reused: false };
}

/**
 * A strict Vite listen reports a held port as `Port N is already in use`; a
 * raw socket error carries `EADDRINUSE`. Both reach the child as the
 * CommandError's `detail.reason` (commandError) or its hint.
 */
function isAddressInUse(error: CommandError, port: number): boolean {
  const detail = error.detail as { readonly reason?: unknown } | undefined;
  const text = `${typeof detail?.reason === 'string' ? detail.reason : ''}\n${error.hint}`;
  return text.includes(`Port ${port} is already in use`) || /\bEADDRINUSE\b/.test(text);
}

/**
 * @internal Start the project backend on a reused port. Vite binds it strictly
 * seconds after the daemon's probe, so another listener can still take it; an
 * address-in-use failure then retries once on an OS-assigned port instead of
 * failing the generation. Every other failure (configuration, plugin, timeout)
 * is returned unchanged so it is neither repeated nor hidden.
 */
export async function startOnPreferredPort<T>(
  port: number,
  start: (port: number) => Promise<CommandResult<T>>,
): Promise<CommandResult<T>> {
  const first = await start(port);
  if (first.ok || port === 0 || !isAddressInUse(first.error, port)) return first;
  process.stderr.write(`live project: port ${port} was taken; using an OS-assigned port\n`);
  return start(0);
}

export interface ProjectChildStructuredError {
  readonly code?: string;
  readonly expected?: string;
  readonly hint?: string;
  readonly detail?: unknown;
  readonly message?: string;
  readonly cause?: ProjectChildStructuredError;
  readonly retryableConflict?: boolean;
}

function sanitizeJsonField(value: unknown, depth = 0): unknown {
  if (value === undefined || value === null) return value;
  const t = typeof value;
  if (t === 'string' || t === 'boolean') return value;
  if (t === 'number') return Number.isFinite(value) ? value : String(value);
  if (depth >= 4) return String(value);
  if (Array.isArray(value))
    return value.slice(0, 32).map((item) => sanitizeJsonField(item, depth + 1));
  if (value instanceof Error) {
    return serializeProjectChildError(value, depth + 1);
  }
  if (t === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>).slice(0, 32)) {
      if (v !== undefined) out[k] = sanitizeJsonField(v, depth + 1);
    }
    return out;
  }
  return String(value);
}

function readOptionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/** Serialize an Error or CommandError into a structured JSON-safe IPC object without flattening. */
export function serializeProjectChildError(error: unknown, depth = 0): ProjectChildStructuredError {
  if (error === null || error === undefined) {
    return { message: String(error) };
  }
  if (typeof error !== 'object') {
    const text = String(error);
    return {
      message: text,
      ...(isSourceRevisionConflictError(text) ? { retryableConflict: true } : {}),
    };
  }
  const record = error as {
    readonly code?: unknown;
    readonly expected?: unknown;
    readonly hint?: unknown;
    readonly detail?: unknown;
    readonly message?: unknown;
    readonly cause?: unknown;
  };
  const out: {
    code?: string;
    expected?: string;
    hint?: string;
    detail?: unknown;
    message?: string;
    cause?: ProjectChildStructuredError;
    retryableConflict?: boolean;
  } = {};
  const code = readOptionalString(record.code);
  const expected = readOptionalString(record.expected);
  const hint = readOptionalString(record.hint);
  const message = error instanceof Error ? error.message : readOptionalString(record.message);
  if (code !== undefined) out.code = code;
  if (expected !== undefined) out.expected = expected;
  if (hint !== undefined) out.hint = hint;
  if (record.detail !== undefined) out.detail = sanitizeJsonField(record.detail, depth + 1);
  if (message !== undefined) out.message = message;
  if (depth < 6 && record.cause !== undefined) {
    out.cause = serializeProjectChildError(record.cause, depth + 1);
  }
  if (isSourceRevisionConflictError(error)) out.retryableConflict = true;
  return out;
}

/** Rehydrate a structured Error from IPC error text and structured errorDetail. */
export function deserializeProjectChildError(
  errorText: string,
  errorDetail?: ProjectChildStructuredError,
): Error & {
  readonly code?: string | undefined;
  readonly expected?: string | undefined;
  readonly hint?: string | undefined;
  readonly detail?: unknown;
  readonly cause?: unknown;
  readonly retryableConflict?: boolean | undefined;
} {
  const err = new Error(errorText) as Error & {
    code?: string | undefined;
    expected?: string | undefined;
    hint?: string | undefined;
    detail?: unknown;
    cause?: unknown;
    retryableConflict?: boolean | undefined;
  };
  if (errorDetail !== undefined) {
    if (errorDetail.code !== undefined) err.code = errorDetail.code;
    if (errorDetail.expected !== undefined) err.expected = errorDetail.expected;
    if (errorDetail.hint !== undefined) err.hint = errorDetail.hint;
    if (errorDetail.detail !== undefined) err.detail = errorDetail.detail;
    if (errorDetail.cause !== undefined) err.cause = errorDetail.cause;
    if (errorDetail.retryableConflict === true) err.retryableConflict = true;
  }
  return err;
}

export interface ProjectChildMessage {
  readonly ready?: boolean;
  readonly restartRequired?: boolean;
  readonly reason?: string;
  readonly error?: string;
  readonly errorDetail?: ProjectChildStructuredError;
  readonly generation?: number;
  readonly url?: string;
  readonly inputPaths?: readonly string[];
  readonly inputVersion?: string;
  readonly inPlace?: boolean;
}

export function parseProjectChildLine(line: string): ProjectChildMessage | undefined {
  try {
    const parsed: unknown = JSON.parse(line);
    if (parsed !== null && typeof parsed === 'object') return parsed as ProjectChildMessage;
  } catch {
    // Preserve non-JSON build diagnostics until a structured terminal line.
  }
  return undefined;
}

export const LIVE_INPUT_WATCH_DEBOUNCE_MS = 150;

export interface DebouncedProjectWatcher {
  readonly active: boolean;
  cancelPending(): void;
  close(): void;
}

function isIgnoredWatchFilename(
  root: string,
  filename: string | Buffer | null | undefined,
  ignoredPaths?: ReadonlySet<string>,
): boolean {
  if (filename === null || filename === undefined) return false;
  const raw = typeof filename === 'string' ? filename : filename.toString('utf8');
  if (raw.length === 0) return false;
  const segments = raw.replaceAll('\\', '/').split('/').filter(Boolean);
  if (segments.some((segment) => isExcludedInputDirectoryName(segment))) return true;
  if (ignoredPaths && ignoredPaths.size > 0) {
    const full = resolve(root, raw);
    for (const ignored of ignoredPaths) {
      if (isFilesystemPathWithin(resolve(ignored), full)) return true;
    }
  }
  return false;
}

/**
 * Debounced OS filesystem watcher that coalesces rapid multi-file edit bursts
 * into a single callback while ignoring disposable output/cache directories.
 * Returns `{ active: false }` when the OS/platform cannot attach a recursive watcher.
 */
export function createDebouncedProjectWatcher(
  root: string,
  onSettledChange: () => void,
  options: {
    readonly debounceMs?: number;
    readonly ignoredPaths?: ReadonlySet<string>;
    /** Called immediately on each non-ignored raw FS event before the debounce timer settles. */
    readonly onActivity?: () => void;
  } = {},
): DebouncedProjectWatcher {
  const debounceMs = options.debounceMs ?? LIVE_INPUT_WATCH_DEBOUNCE_MS;
  const resolvedRoot = resolve(root);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let watcher: FSWatcher | undefined;
  let closed = false;

  const schedule = (): void => {
    if (closed) return;
    options.onActivity?.();
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      if (!closed) onSettledChange();
    }, debounceMs);
    timer.unref?.();
  };

  try {
    watcher = watch(resolvedRoot, { recursive: true, persistent: false }, (_event, filename) => {
      if (closed) return;
      if (isIgnoredWatchFilename(resolvedRoot, filename, options.ignoredPaths)) return;
      schedule();
    });
    watcher.on('error', () => {
      // Transient watcher errors fall back to the periodic reconciliation safety net.
    });
  } catch {
    return { active: false, cancelPending() {}, close() {} };
  }

  return {
    active: true,
    cancelPending() {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    },
    close() {
      if (closed) return;
      closed = true;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      try {
        watcher?.close();
      } catch {
        // Ignore close races during daemon shutdown.
      }
      watcher = undefined;
    },
  };
}

/**
 * Wrap user `dev eval` code so bare expressions, `await`, and statements work
 * identically to `@forgeax/engine-remote/execute`, while sanitizing the return
 * value (BigInt, undefined, typed arrays, circular refs, custom prototypes)
 * before crossing the JSON bridge.
 */
export function wrapLiveEvalCode(
  userCode: string,
  options: { readonly lease?: boolean } = {},
): string {
  const invoke =
    '__safe(await __fn(world,renderer,assets,rhiCapture,simulation,profiler,execution,plugins,_import), new WeakSet(), 0)';
  const body =
    options.lease === true
      ? `try { return ${invoke}; } finally { simulation?.input?.revokeInjectedLease?.(); if (simulation?.input?.revokeInjectedLease === undefined) simulation?.input?.clearInjected?.(); }`
      : `return ${invoke};`;
  return `const __AF = Object.getPrototypeOf(async () => {}).constructor;
const __code = ${JSON.stringify(userCode)};
const __expr = __code.replace(/[\\s;]+$/, '');
let __fn;
try {
  __fn = new __AF('world','renderer','assets','rhiCapture','simulation','profiler','execution','plugins','_import','return (' + __expr + '\\n)');
} catch (__e) {
  if (!(__e instanceof SyntaxError)) throw __e;
  __fn = new __AF('world','renderer','assets','rhiCapture','simulation','profiler','execution','plugins','_import',__code);
}
const __safe = (v, seen, depth) => {
  if (v === undefined || v === null) return null;
  const t = typeof v;
  if (t === 'boolean' || t === 'string') return v;
  if (t === 'number') return Number.isFinite(v) ? v : String(v);
  if (t === 'bigint') return v.toString();
  if (t === 'function') return v.name ? '[Function: ' + v.name + ']' : '[Function]';
  if (t === 'symbol') return String(v);
  if (depth >= 16) return Array.isArray(v) ? '[Array(' + v.length + ')]' : '[MaxDepth]';
  if (seen.has(v)) return '[Circular]';
  seen.add(v);
  try {
    if (v instanceof Date) return Number.isFinite(v.getTime()) ? v.toISOString() : null;
    if (v instanceof RegExp) return String(v);
    if (v instanceof Error) {
      const err = { name: v.name, message: v.message };
      if (typeof v.stack === 'string') err.stack = v.stack;
      return err;
    }
    if (ArrayBuffer.isView(v)) {
      const view = v instanceof DataView ? new Uint8Array(v.buffer, v.byteOffset, v.byteLength) : v;
      const limit = Math.min(view.length, 4096);
      const arr = new Array(limit);
      for (let i = 0; i < limit; i++) arr[i] = __safe(view[i], seen, depth + 1);
      if (view.length > 4096) arr.push('... (+' + (view.length - 4096) + ' more)');
      return arr;
    }
    if (Array.isArray(v)) {
      const arr = new Array(v.length);
      for (let i = 0; i < v.length; i++) arr[i] = i in v ? __safe(v[i], seen, depth + 1) : null;
      return arr;
    }
    if (v instanceof Set) {
      const arr = [];
      for (const item of v) arr.push(__safe(item, seen, depth + 1));
      return arr;
    }
    if (v instanceof Map) {
      const arr = [];
      for (const [mk, mv] of v.entries()) arr.push([__safe(mk, seen, depth + 1), __safe(mv, seen, depth + 1)]);
      return arr;
    }
    if (typeof v.toJSON === 'function') {
      try {
        const serialized = v.toJSON();
        if (serialized !== v) return __safe(serialized, seen, depth + 1);
      } catch {}
    }
    const out = {};
    for (const k of Object.keys(v)) {
      const entry = v[k];
      if (entry !== undefined) out[k] = __safe(entry, seen, depth + 1);
    }
    return out;
  } finally {
    seen.delete(v);
  }
};
${body}`;
}
