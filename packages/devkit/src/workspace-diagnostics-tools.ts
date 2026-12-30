import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { createRequire } from 'node:module';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { EngineWorkspacePlay } from '@forgeax/engine-app/workspace';
import {
  defineCommand,
  type JsonValue,
  type ToolContribution,
  type ToolExecutionContext,
  type ToolJsonSchema,
  toolJsonSchema,
} from '@forgeax/engine-tool-runtime';
import {
  type AnalyzeTarget,
  MODULARITY_MRI_SCHEMA_VERSION,
  type ModularityMriReport,
} from './analyze/types.js';
import { liveDevControl, liveDevStatus } from './live-dev.js';

interface DiagnosticArtifactEntry {
  readonly token: string;
  readonly path: string;
  readonly name: string;
  readonly bytes: number;
}

const MAX_SERVED_TAPES = 4;

/**
 * Bounded loopback HTTP file server for streaming large `.rhitape` artifacts
 * (up to hundreds of megabytes) directly to the View browser tab via `fetch()`,
 * avoiding WebSocket JSON / base64 overhead.
 */
class LoopbackTapeServer {
  private server: Server | undefined;
  private port: number | undefined;
  private starting: Promise<number> | undefined;
  private readonly entries = new Map<string, DiagnosticArtifactEntry>();

  private async ensurePort(): Promise<number> {
    if (this.port !== undefined) return this.port;
    this.starting ??= new Promise<number>((resolvePort, rejectPort) => {
      const srv = createServer((req, res) => {
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
        res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
        if (req.method === 'OPTIONS') {
          res.writeHead(204);
          res.end();
          return;
        }
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          res.writeHead(405);
          res.end();
          return;
        }
        const rawUrl = req.url ?? '';
        const match = /^\/rhi-tape\/([a-f0-9]+)\.rhitape(?:\?.*)?$/.exec(rawUrl);
        const token = match?.[1];
        const entry = token === undefined ? undefined : this.entries.get(token);
        if (entry === undefined) {
          res.writeHead(404);
          res.end('Not found');
          return;
        }
        res.setHeader('Content-Type', 'application/octet-stream');
        res.setHeader('Content-Length', String(entry.bytes));
        res.setHeader('Cache-Control', 'no-store');
        res.writeHead(200);
        if (req.method === 'HEAD') {
          res.end();
          return;
        }
        const stream = createReadStream(entry.path);
        stream.on('error', () => {
          if (!res.headersSent) res.writeHead(500);
          res.end();
        });
        stream.pipe(res);
      });
      srv.once('error', (error) => {
        this.starting = undefined;
        rejectPort(error);
      });
      srv.listen(0, '127.0.0.1', () => {
        const address = srv.address();
        if (address === null || typeof address === 'string') {
          this.starting = undefined;
          rejectPort(new Error('Failed to bind loopback RHI tape server'));
          return;
        }
        this.server = srv;
        this.port = address.port;
        resolvePort(address.port);
      });
    });
    return this.starting;
  }

  async register(filePath: string): Promise<{ readonly url: string; readonly bytes: number }> {
    const info = await stat(filePath);
    const port = await this.ensurePort();
    const token = randomBytes(16).toString('hex');
    const name = basename(filePath);
    this.entries.set(token, { token, path: filePath, name, bytes: info.size });
    while (this.entries.size > MAX_SERVED_TAPES) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    return {
      url: `http://127.0.0.1:${port}/rhi-tape/${token}.rhitape`,
      bytes: info.size,
    };
  }

  async close(): Promise<void> {
    this.entries.clear();
    const srv = this.server;
    this.server = undefined;
    this.port = undefined;
    this.starting = undefined;
    if (srv === undefined) return;
    await new Promise<void>((resolveClose) => srv.close(() => resolveClose()));
  }
}

export interface WorkspaceDiagnosticsHost {
  readonly tools: readonly ToolContribution[];
  readonly dispose: () => Promise<void>;
}

export interface WorkspaceDiagnosticsOptions {
  /** Override the `forgeax` CLI entrypoint used by `engine.diagnostics.analyze.run`. */
  readonly analyzeCliPath?: string;
  /** Override the stdout byte cap for `engine.diagnostics.analyze.run` (default 16 MiB). */
  readonly maxAnalyzeStdoutBytes?: number;
  /** Override the SIGTERM -> SIGKILL grace period on abort (default 3000 ms). */
  readonly analyzeKillGraceMs?: number;
}

const DEFAULT_MAX_ANALYZE_STDOUT_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_ANALYZE_STDERR_BYTES = 64 * 1024;
const DEFAULT_ANALYZE_KILL_GRACE_MS = 3_000;

const EMPTY_OBJECT_SCHEMA: ToolJsonSchema = {
  type: 'object',
  properties: {},
  additionalProperties: false,
};

const ANALYZE_TARGET_SCHEMA: ToolJsonSchema = {
  type: 'string',
  enum: ['browser', 'wechat', 'native'],
};

const ANALYZE_READ_SCHEMA: ToolJsonSchema = {
  type: 'object',
  properties: {
    target: ANALYZE_TARGET_SCHEMA,
  },
  additionalProperties: false,
};

const ANALYZE_RUN_SCHEMA: ToolJsonSchema = {
  type: 'object',
  properties: {
    target: ANALYZE_TARGET_SCHEMA,
    runtime: { type: 'boolean' },
  },
  additionalProperties: false,
};

const PROFILE_CAPTURE_SCHEMA: ToolJsonSchema = {
  type: 'object',
  properties: {
    frameLimit: { type: 'integer', minimum: 1, maximum: 120 },
    eventLimit: { type: 'integer', minimum: 64, maximum: 20_000 },
    lockToken: { type: 'string', minLength: 1 },
  },
  additionalProperties: false,
};

const RHI_CAPTURE_SCHEMA: ToolJsonSchema = {
  type: 'object',
  properties: {
    lockToken: { type: 'string', minLength: 1 },
  },
  additionalProperties: false,
};

const CAPTURE_LOCK_ACQUIRE_SCHEMA: ToolJsonSchema = {
  type: 'object',
  properties: {
    operation: { type: 'string', enum: ['profile-capture', 'rhi-capture'] },
  },
  required: ['operation'],
  additionalProperties: false,
};

const CAPTURE_LOCK_RELEASE_SCHEMA: ToolJsonSchema = {
  type: 'object',
  properties: {
    token: { type: 'string', minLength: 1 },
  },
  required: ['token'],
  additionalProperties: false,
};

const CAPTURE_LOCK_TTL_MS = 120_000;

type LiveDevError = {
  readonly code: string;
  readonly expected?: string;
  readonly hint: string;
  readonly detail?: unknown;
};

type LiveDevOutcome =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly error: LiveDevError };

function asLiveDevOutcome(raw: unknown): LiveDevOutcome {
  if (raw && typeof raw === 'object' && 'ok' in raw) {
    const record = raw as { ok?: unknown; value?: unknown; error?: unknown };
    if (record.ok === true) return { ok: true, value: record.value };
    if (record.error && typeof record.error === 'object') {
      const err = record.error as Partial<LiveDevError>;
      return {
        ok: false,
        error: {
          code: typeof err.code === 'string' ? err.code : 'live-dev-failed',
          ...(typeof err.expected === 'string' ? { expected: err.expected } : {}),
          hint: typeof err.hint === 'string' ? err.hint : 'Live dev request failed.',
          ...(err.detail === undefined ? {} : { detail: err.detail }),
        },
      };
    }
  }
  return {
    ok: false,
    error: {
      code: 'live-dev-failed',
      hint: 'Unexpected live dev response.',
    },
  };
}

function commandFailure(
  code: string,
  expected: string,
  hint: string,
  detail: Record<string, unknown>,
) {
  return {
    ok: false as const,
    error: { code, expected, hint, detail },
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isAnalyzeTarget(value: unknown): value is AnalyzeTarget {
  return value === 'browser' || value === 'wechat' || value === 'native';
}

function parseAnalyzeTarget(rawArgs: unknown): AnalyzeTarget | undefined {
  const args = isPlainRecord(rawArgs) ? rawArgs : {};
  if (args.target === undefined) return 'browser';
  return isAnalyzeTarget(args.target) ? args.target : undefined;
}

function isValidMriReport(value: unknown): value is ModularityMriReport {
  if (!isPlainRecord(value)) return false;
  if (value.schemaVersion !== MODULARITY_MRI_SCHEMA_VERSION) return false;
  if (!isAnalyzeTarget(value.target)) return false;
  if (typeof value.generatedAt !== 'string') return false;
  const project = value.project;
  if (!isPlainRecord(project)) return false;
  if (
    typeof project.id !== 'string' ||
    typeof project.name !== 'string' ||
    typeof project.root !== 'string'
  ) {
    return false;
  }
  const summary = value.summary;
  if (!isPlainRecord(summary) || !isPlainRecord(summary.byCategory)) return false;
  if (!Array.isArray(summary.duplicateModuleWarnings)) return false;
  return (
    Array.isArray(value.files) &&
    Array.isArray(value.wasm) &&
    Array.isArray(value.packages) &&
    Array.isArray(value.capabilities)
  );
}

function analyzeCachePath(root: string, target: AnalyzeTarget): string {
  return resolve(root, '.forgeax', 'modularity-mri', `${target}.json`);
}

function resolveDevkitCliPath(override?: string): string {
  if (override !== undefined) return override;
  const require = createRequire(import.meta.url);
  try {
    return require.resolve('@forgeax/engine-devkit/cli');
  } catch {
    return resolve(dirname(fileURLToPath(import.meta.url)), 'cli.mjs');
  }
}

function analyzeCliCommand(root: string, target: AnalyzeTarget, runtime: boolean): string {
  return `forgeax project analyze --root ${JSON.stringify(root)} --target ${target}${runtime ? ' --runtime' : ''} --json`;
}

async function readCachedMriReport(root: string, target: AnalyzeTarget) {
  const path = analyzeCachePath(root, target);
  let text: string;
  let cachedAt: string;
  try {
    const [content, info] = await Promise.all([readFile(path, 'utf8'), stat(path)]);
    text = content;
    cachedAt = info.mtime.toISOString();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return {
        ok: true as const,
        value: { target, cached: false, report: null },
      };
    }
    return commandFailure(
      'analyze-cache-invalid',
      `a readable ${MODULARITY_MRI_SCHEMA_VERSION} cache file`,
      'Re-run modularity analysis to rebuild the cached report.',
      { target, path, message: error instanceof Error ? error.message : String(error) },
    );
  }
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!isValidMriReport(parsed)) {
      return commandFailure(
        'analyze-cache-invalid',
        `a valid ${MODULARITY_MRI_SCHEMA_VERSION} JSON report`,
        'Re-run modularity analysis to overwrite the corrupted cache file.',
        { target, path },
      );
    }
    return {
      ok: true as const,
      value: { target, cached: true, cachedAt, report: parsed },
    };
  } catch {
    return commandFailure(
      'analyze-cache-invalid',
      `a valid ${MODULARITY_MRI_SCHEMA_VERSION} JSON report`,
      'Re-run modularity analysis to overwrite the corrupted cache file.',
      { target, path },
    );
  }
}

async function writeCachedMriReportAtomically(
  root: string,
  target: AnalyzeTarget,
  report: ModularityMriReport,
): Promise<string> {
  const path = analyzeCachePath(root, target);
  const directory = dirname(path);
  await mkdir(directory, { recursive: true });
  const tmpPath = join(directory, `.tmp-${process.pid}-${randomBytes(6).toString('hex')}`);
  try {
    await writeFile(tmpPath, JSON.stringify(report), 'utf8');
    await rename(tmpPath, path);
  } catch (error) {
    await unlink(tmpPath).catch(() => undefined);
    throw error;
  }
  const info = await stat(path);
  return info.mtime.toISOString();
}

type AnalyzeSubprocessOutcome =
  | {
      readonly kind: 'exit';
      readonly stdout: string;
      readonly stderr: string;
      readonly code: number | null;
    }
  | { readonly kind: 'aborted' }
  | { readonly kind: 'too-large'; readonly limitBytes: number }
  | { readonly kind: 'spawn-error'; readonly message: string };

function terminateChildProcess(
  child: ReturnType<typeof spawn>,
  graceMs: number,
): ReturnType<typeof setTimeout> {
  child.kill('SIGTERM');
  const timer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }, graceMs);
  timer.unref();
  return timer;
}

function runAnalyzeSubprocess(input: {
  readonly cliPath: string;
  readonly root: string;
  readonly target: AnalyzeTarget;
  readonly runtime: boolean;
  readonly signal: AbortSignal;
  readonly maxStdoutBytes: number;
  readonly killGraceMs: number;
}): Promise<AnalyzeSubprocessOutcome> {
  if (input.signal.aborted) return Promise.resolve({ kind: 'aborted' });
  const cliArgs = [
    input.cliPath,
    'project',
    'analyze',
    '--root',
    input.root,
    '--target',
    input.target,
    ...(input.runtime ? ['--runtime'] : []),
    '--json',
  ];
  return new Promise<AnalyzeSubprocessOutcome>((resolveOutcome) => {
    const child = spawn(process.execPath, cliArgs, {
      cwd: input.root,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let aborted = false;
    let tooLarge = false;
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;

    const finish = (outcome: AnalyzeSubprocessOutcome) => {
      if (settled) return;
      settled = true;
      input.signal.removeEventListener('abort', onAbort);
      if (killTimer !== undefined) clearTimeout(killTimer);
      resolveOutcome(outcome);
    };

    const onAbort = () => {
      if (aborted || tooLarge) return;
      aborted = true;
      killTimer = terminateChildProcess(child, input.killGraceMs);
    };

    input.signal.addEventListener('abort', onAbort, { once: true });

    child.stdout.on('data', (chunk: Buffer) => {
      if (tooLarge || aborted) return;
      stdoutBytes += chunk.byteLength;
      if (stdoutBytes > input.maxStdoutBytes) {
        tooLarge = true;
        killTimer = terminateChildProcess(child, input.killGraceMs);
        return;
      }
      stdoutChunks.push(chunk);
    });

    child.stderr.on('data', (chunk: Buffer) => {
      if (stderrBytes >= DEFAULT_MAX_ANALYZE_STDERR_BYTES) return;
      const remaining = DEFAULT_MAX_ANALYZE_STDERR_BYTES - stderrBytes;
      const slice = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk;
      stderrChunks.push(slice);
      stderrBytes += slice.byteLength;
    });

    child.once('error', (error) => {
      finish({ kind: 'spawn-error', message: error.message });
    });

    child.once('close', (code) => {
      if (aborted) return finish({ kind: 'aborted' });
      if (tooLarge) return finish({ kind: 'too-large', limitBytes: input.maxStdoutBytes });
      finish({
        kind: 'exit',
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        code,
      });
    });
  });
}

function parseAnalyzeErrorEnvelope(rawError: unknown, cliCommand: string, root: string) {
  const err = isPlainRecord(rawError) ? rawError : {};
  const detail = isPlainRecord(err.detail) ? { ...err.detail } : {};
  return commandFailure(
    typeof err.code === 'string' && err.code.length > 0 ? err.code : 'project-analyze-failed',
    typeof err.expected === 'string'
      ? err.expected
      : `a valid ${MODULARITY_MRI_SCHEMA_VERSION} report`,
    typeof err.hint === 'string' ? err.hint : `Re-run ${cliCommand} to inspect the failure.`,
    { ...detail, root, command: cliCommand },
  );
}

function parseAnalyzeSubprocessOutput(
  outcome: AnalyzeSubprocessOutcome,
  root: string,
  target: AnalyzeTarget,
  runtime: boolean,
) {
  const cliCommand = analyzeCliCommand(root, target, runtime);
  if (outcome.kind === 'aborted') {
    return commandFailure(
      'analyze-aborted',
      'a completed modularity analysis',
      'Analysis was cancelled before completion. Previous cached report is preserved.',
      { root, target, command: cliCommand },
    );
  }
  if (outcome.kind === 'too-large') {
    return commandFailure(
      'analyze-report-too-large',
      `stdout JSON within ${outcome.limitBytes} bytes`,
      `The report exceeded the ${outcome.limitBytes}-byte safety cap. Run ${cliCommand} directly to redirect output to a file.`,
      { root, target, limitBytes: outcome.limitBytes, command: cliCommand },
    );
  }
  if (outcome.kind === 'spawn-error') {
    return commandFailure(
      'project-analyze-failed',
      'the forgeax CLI child process to start',
      outcome.message,
      { root, target, command: cliCommand },
    );
  }
  const trimmed = outcome.stdout.trim();
  const stderrTail = outcome.stderr.trim().slice(-600);
  if (trimmed.length === 0) {
    return commandFailure(
      'analyze-invalid-report',
      `a JSON CommandResult containing ${MODULARITY_MRI_SCHEMA_VERSION}`,
      stderrTail.length > 0
        ? stderrTail
        : `Analysis exited (${outcome.code ?? 'signal'}) with empty stdout.`,
      { root, target, exitCode: outcome.code, command: cliCommand },
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return commandFailure(
      'analyze-invalid-report',
      `a JSON CommandResult containing ${MODULARITY_MRI_SCHEMA_VERSION}`,
      stderrTail.length > 0 ? stderrTail : `Could not parse JSON output from ${cliCommand}.`,
      { root, target, exitCode: outcome.code, command: cliCommand },
    );
  }
  if (!isPlainRecord(parsed)) {
    return commandFailure(
      'analyze-invalid-report',
      `a JSON CommandResult object containing ${MODULARITY_MRI_SCHEMA_VERSION}`,
      `Re-run ${cliCommand} to inspect the output.`,
      { root, target, command: cliCommand },
    );
  }
  if (parsed.ok === false) return parseAnalyzeErrorEnvelope(parsed.error, cliCommand, root);
  if (parsed.ok !== true || !isValidMriReport(parsed.value)) {
    return commandFailure(
      'analyze-invalid-report',
      `a valid ${MODULARITY_MRI_SCHEMA_VERSION} report`,
      `The analyzer output did not match ${MODULARITY_MRI_SCHEMA_VERSION}.`,
      { root, target, command: cliCommand },
    );
  }
  return { ok: true as const, report: parsed.value };
}

export interface WorkspaceDiagnosticsTarget {
  readonly root: string;
  readonly play?: EngineWorkspacePlay | undefined;
  readonly canStartPlay?: boolean | undefined;
}

export type WorkspaceDiagnosticsTargetResolver = (
  context: ToolExecutionContext,
) => string | WorkspaceDiagnosticsTarget | undefined;

type ActiveViewPlayCapture = 'profile-capture' | 'rhi-capture';

interface ActivePlayCaptureLease {
  readonly operation: ActiveViewPlayCapture;
  readonly token: string;
  readonly expiresAt: number;
}

function normalizeDiagnosticsTarget(
  raw: string | WorkspaceDiagnosticsTarget | undefined,
): WorkspaceDiagnosticsTarget | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw === 'string') return { root: raw };
  return raw;
}

function asFailureRecord(error: unknown): {
  readonly code: string;
  readonly expected: string;
  readonly hint: string;
  readonly detail: Record<string, unknown>;
} {
  const rec = isPlainRecord(error) ? error : {};
  const detail = isPlainRecord(rec.detail) ? { ...rec.detail } : {};
  const code = typeof rec.code === 'string' && rec.code.length > 0 ? rec.code : 'capture-failed';
  return {
    code,
    expected:
      typeof rec.expected === 'string' && rec.expected.length > 0
        ? rec.expected
        : 'the View Play diagnostics capture to complete',
    hint:
      typeof rec.hint === 'string' && rec.hint.length > 0
        ? rec.hint
        : error instanceof Error
          ? error.message
          : String(error),
    detail,
  };
}

function busyViewPlayFailure(root: string, activeOperation: ActiveViewPlayCapture) {
  return commandFailure(
    'capture-busy',
    'no concurrent View Play diagnostic capture for this project',
    activeOperation === 'rhi-capture'
      ? 'Live RHI frame capture is currently running; wait for it to finish and retry.'
      : 'Live CPU profile capture is currently running; wait for it to finish and retry.',
    { root, busy: true, activeOperation },
  );
}

function readDevStatusSnapshot(raw: unknown): {
  readonly phase: string;
  readonly rhiCapture: boolean;
  readonly frameId?: number;
} {
  const dev = asLiveDevOutcome(raw);
  const value = dev.ok ? (dev.value as Record<string, unknown>) : undefined;
  const phase = typeof value?.phase === 'string' ? value.phase : 'stopped';
  const rhiCapture = value?.rhiCapture === true;
  const frameId = typeof value?.frameId === 'number' ? value.frameId : undefined;
  return { phase, rhiCapture, ...(frameId === undefined ? {} : { frameId }) };
}

function buildDiagnosticsStatusValue(
  target: WorkspaceDiagnosticsTarget,
  dev: ReturnType<typeof readDevStatusSnapshot>,
) {
  const { root, play } = target;
  const playRunning = play?.phase === 'running';
  const canArmPlayRhi = target.canStartPlay === true;
  const startProfileCommand = `forgeax dev start --root ${JSON.stringify(root)}`;
  const startRhiCommand = `forgeax dev start --root ${JSON.stringify(root)} --rhi-capture true`;
  if (dev.phase === 'ready') {
    return {
      root,
      source: 'live-dev' as const,
      phase: 'ready',
      rhiCapture: dev.rhiCapture,
      ...(dev.frameId === undefined ? {} : { frameId: dev.frameId }),
      canCaptureProfile: true,
      canCaptureRhi: dev.rhiCapture,
      playRunning,
      canArmPlayRhi,
      startProfileCommand,
      startRhiCommand,
    };
  }
  if (playRunning) {
    const playRhi = play.rhiCapture === true;
    return {
      root,
      source: 'view-play' as const,
      phase: 'ready',
      rhiCapture: playRhi,
      ...(typeof play.target.frameId === 'number' ? { frameId: play.target.frameId } : {}),
      canCaptureProfile: true,
      canCaptureRhi: playRhi,
      playRunning: true,
      canArmPlayRhi,
      startProfileCommand,
      startRhiCommand,
    };
  }
  return {
    root,
    source: 'none' as const,
    phase: dev.phase,
    rhiCapture: false,
    ...(dev.frameId === undefined ? {} : { frameId: dev.frameId }),
    canCaptureProfile: false,
    canCaptureRhi: false,
    playRunning: false,
    canStartPlay: canArmPlayRhi,
    canArmPlayRhi,
    startProfileCommand,
    startRhiCommand,
  };
}

/**
 * Project-scoped diagnostics tools exposed to View's RHI Debug, Profiler, and
 * Modularity MRI plugins via `engine.workspace.call`.
 */
export function createWorkspaceDiagnosticsTools(
  targetForCaller: WorkspaceDiagnosticsTargetResolver,
  options: WorkspaceDiagnosticsOptions = {},
): WorkspaceDiagnosticsHost {
  const tapeServer = new LoopbackTapeServer();
  const activePlayCaptures = new Map<string, ActivePlayCaptureLease>();
  const activeAnalyze = new Set<string>();

  const readActivePlayCapture = (root: string): ActivePlayCaptureLease | undefined => {
    const existing = activePlayCaptures.get(root);
    if (existing === undefined) return undefined;
    if (existing.expiresAt <= Date.now()) {
      activePlayCaptures.delete(root);
      return undefined;
    }
    return existing;
  };

  const acquirePlayCaptureLock = (
    root: string,
    operation: ActiveViewPlayCapture,
  ):
    | { readonly ok: true; readonly token: string; readonly expiresAt: number }
    | { readonly ok: false; readonly activeOperation: ActiveViewPlayCapture } => {
    const existing = readActivePlayCapture(root);
    if (existing !== undefined) return { ok: false, activeOperation: existing.operation };
    const token = randomUUID();
    const expiresAt = Date.now() + CAPTURE_LOCK_TTL_MS;
    activePlayCaptures.set(root, { operation, token, expiresAt });
    return { ok: true, token, expiresAt };
  };

  const releasePlayCaptureLock = (root: string, token: string): boolean => {
    const existing = activePlayCaptures.get(root);
    if (existing === undefined || existing.token !== token) return false;
    activePlayCaptures.delete(root);
    return true;
  };

  const requireTarget = (context: ToolExecutionContext) => {
    const target = normalizeDiagnosticsTarget(targetForCaller(context));
    if (target === undefined) {
      return {
        ok: false as const,
        error: {
          code: 'diagnostics-project-required',
          expected: 'an open ForgeAX project in View',
          hint: 'Open a project in View before capturing live diagnostics.',
          detail: {},
        },
      };
    }
    return { ok: true as const, target };
  };

  const requireProjectRoot = (context: ToolExecutionContext) => {
    const resolved = requireTarget(context);
    return resolved.ok ? { ok: true as const, root: resolved.target.root } : resolved;
  };

  const runWithPlayCaptureSlot = async <T>(
    root: string,
    operation: ActiveViewPlayCapture,
    lockToken: string | undefined,
    task: () => Promise<T>,
  ) => {
    const existing = readActivePlayCapture(root);
    if (existing !== undefined && (lockToken === undefined || existing.token !== lockToken)) {
      return { busy: true as const, activeOperation: existing.operation };
    }
    const ownsSlot = existing === undefined;
    const ownedToken = ownsSlot ? randomUUID() : existing.token;
    if (ownsSlot) {
      activePlayCaptures.set(root, {
        operation,
        token: ownedToken,
        expiresAt: Date.now() + CAPTURE_LOCK_TTL_MS,
      });
    }
    try {
      return { busy: false as const, value: await task() };
    } finally {
      if (ownsSlot && activePlayCaptures.get(root)?.token === ownedToken) {
        activePlayCaptures.delete(root);
      }
    }
  };

  const readLockTokenArg = (rawArgs: unknown): string | undefined =>
    isPlainRecord(rawArgs) && typeof rawArgs.lockToken === 'string' ? rawArgs.lockToken : undefined;

  const checkActiveCaptureLock = (root: string, lockToken: string | undefined) => {
    const activeLock = readActivePlayCapture(root);
    if (activeLock === undefined) return undefined;
    if (lockToken !== undefined && activeLock.token === lockToken) return undefined;
    return busyViewPlayFailure(root, activeLock.operation);
  };

  const captureAcquireTool = defineCommand(
    {
      id: 'engine.diagnostics.capture.acquire',
      path: ['engine', 'diagnostics', 'capture', 'acquire'],
      title: 'Acquire live diagnostics capture lock',
      summary:
        'Reserves the project diagnostics capture slot across Play start/restart and capture.',
      realm: 'host',
      argsSchema: toolJsonSchema(CAPTURE_LOCK_ACQUIRE_SCHEMA),
      resultSchema: toolJsonSchema({ type: 'object' }),
      evidence: [],
      capabilities: [],
      errors: ['diagnostics-project-required', 'capture-busy'],
      inputSchema: CAPTURE_LOCK_ACQUIRE_SCHEMA as unknown as JsonValue,
    },
    async (rawArgs, context) => {
      const resolved = requireProjectRoot(context);
      if (!resolved.ok) return resolved;
      const args = (rawArgs && typeof rawArgs === 'object' ? rawArgs : {}) as {
        readonly operation?: ActiveViewPlayCapture;
      };
      const operation: ActiveViewPlayCapture =
        args.operation === 'rhi-capture' ? 'rhi-capture' : 'profile-capture';
      const acquired = acquirePlayCaptureLock(resolved.root, operation);
      if (!acquired.ok) return busyViewPlayFailure(resolved.root, acquired.activeOperation);
      return {
        ok: true as const,
        value: { token: acquired.token, operation, expiresAt: acquired.expiresAt },
      };
    },
  );

  const captureReleaseTool = defineCommand(
    {
      id: 'engine.diagnostics.capture.release',
      path: ['engine', 'diagnostics', 'capture', 'release'],
      title: 'Release live diagnostics capture lock',
      summary: 'Releases a previously acquired project diagnostics capture lock.',
      realm: 'host',
      argsSchema: toolJsonSchema(CAPTURE_LOCK_RELEASE_SCHEMA),
      resultSchema: toolJsonSchema({ type: 'object' }),
      evidence: [],
      capabilities: [],
      errors: ['diagnostics-project-required'],
      inputSchema: CAPTURE_LOCK_RELEASE_SCHEMA as unknown as JsonValue,
    },
    async (rawArgs, context) => {
      const resolved = requireProjectRoot(context);
      if (!resolved.ok) return resolved;
      const token =
        rawArgs &&
        typeof rawArgs === 'object' &&
        typeof (rawArgs as { token?: unknown }).token === 'string'
          ? (rawArgs as { token: string }).token
          : '';
      return {
        ok: true as const,
        value: {
          released: token.length > 0 ? releasePlayCaptureLock(resolved.root, token) : false,
        },
      };
    },
  );

  const statusTool = defineCommand(
    {
      id: 'engine.diagnostics.status',
      path: ['engine', 'diagnostics', 'status'],
      title: 'Live diagnostics status',
      summary: 'Checks whether a live dev runtime is ready for CPU profile and RHI frame capture.',
      realm: 'host',
      argsSchema: toolJsonSchema(EMPTY_OBJECT_SCHEMA),
      resultSchema: toolJsonSchema({ type: 'object' }),
      evidence: [],
      capabilities: [],
      errors: ['diagnostics-project-required'],
      inputSchema: EMPTY_OBJECT_SCHEMA as unknown as JsonValue,
    },
    async (_args, context) => {
      const resolved = requireTarget(context);
      if (!resolved.ok) return resolved;
      const dev = readDevStatusSnapshot(await liveDevStatus(resolved.target.root));
      return {
        ok: true as const,
        value: buildDiagnosticsStatusValue(resolved.target, dev),
      };
    },
  );

  const captureProfileFromViewPlay = async (
    target: WorkspaceDiagnosticsTarget,
    args: {
      readonly frameLimit?: number;
      readonly eventLimit?: number;
      readonly lockToken?: string;
    },
    signal: AbortSignal,
  ) => {
    const play = target.play;
    const captureProfile = play?.captureProfile;
    if (!captureProfile) return undefined;
    const slot = await runWithPlayCaptureSlot(
      target.root,
      'profile-capture',
      args.lockToken,
      async () => {
        const captured = await captureProfile({
          ...(typeof args.frameLimit === 'number' ? { frameLimit: args.frameLimit } : {}),
          ...(typeof args.eventLimit === 'number' ? { eventLimit: args.eventLimit } : {}),
          signal,
        });
        const output = resolve(target.root, '.forgeax', 'profiles', `view-play-${Date.now()}.json`);
        await mkdir(dirname(output), { recursive: true });
        await writeFile(output, `${JSON.stringify(captured.capture, null, 2)}\n`, 'utf8');
        return {
          name: basename(output),
          path: output,
          captureId: captured.captureId,
          source: 'view-play' as const,
          capture: captured.capture,
        };
      },
    );
    if (slot.busy) return busyViewPlayFailure(target.root, slot.activeOperation);
    return { ok: true as const, value: slot.value };
  };

  const profileCaptureTool = defineCommand(
    {
      id: 'engine.diagnostics.profile.capture',
      path: ['engine', 'diagnostics', 'profile', 'capture'],
      title: 'Capture live CPU profile',
      summary: 'Captures a bounded live CPU profile from the project active dev session.',
      realm: 'host',
      argsSchema: toolJsonSchema(PROFILE_CAPTURE_SCHEMA),
      resultSchema: toolJsonSchema({ type: 'object' }),
      evidence: [],
      capabilities: [],
      errors: [
        'diagnostics-project-required',
        'live-not-running',
        'live-not-ready',
        'profile-capture-unavailable',
        'capture-busy',
      ],
      inputSchema: PROFILE_CAPTURE_SCHEMA as unknown as JsonValue,
    },
    async (rawArgs, context) => {
      const resolved = requireTarget(context);
      if (!resolved.ok) return resolved;
      const target = resolved.target;
      const root = target.root;
      const args = (isPlainRecord(rawArgs) ? rawArgs : {}) as {
        readonly frameLimit?: number;
        readonly eventLimit?: number;
        readonly lockToken?: string;
      };
      const busyLock = checkActiveCaptureLock(root, args.lockToken);
      if (busyLock !== undefined) return busyLock;
      const dev = readDevStatusSnapshot(await liveDevStatus(root));
      if (dev.phase !== 'ready' && target.play?.phase === 'running' && target.play.captureProfile) {
        try {
          const captured = await captureProfileFromViewPlay(target, args, context.signal);
          if (captured !== undefined) return captured;
        } catch (error) {
          const failure = asFailureRecord(error);
          return commandFailure(failure.code, failure.expected, failure.hint, {
            ...failure.detail,
            root,
            source: 'view-play',
          });
        }
      }
      const outcome = asLiveDevOutcome(
        await liveDevControl(
          root,
          'profile/capture',
          {
            ...(typeof args.frameLimit === 'number' ? { frameLimit: args.frameLimit } : {}),
            ...(typeof args.eventLimit === 'number' ? { eventLimit: args.eventLimit } : {}),
            readyTimeoutMs: 5_000,
          },
          { signal: context.signal },
        ),
      );
      if (!outcome.ok) {
        return commandFailure(
          outcome.error.code,
          outcome.error.expected ?? 'a running live dev session for CPU profiling',
          outcome.error.hint,
          {
            ...(outcome.error.detail && typeof outcome.error.detail === 'object'
              ? (outcome.error.detail as Record<string, unknown>)
              : {}),
            root,
            ...(target.canStartPlay ? { canStartPlay: true } : {}),
            startCommand: `forgeax dev start --root ${JSON.stringify(root)}`,
          },
        );
      }
      const payload = outcome.value as {
        readonly captureId?: string;
        readonly revision?: string;
        readonly artifact?: { readonly path?: string; readonly digest?: string };
      };
      const artifactPath = payload.artifact?.path;
      if (typeof artifactPath !== 'string') {
        return commandFailure(
          'profile-capture-unavailable',
          'a written ProfileCapture JSON artifact',
          'Live profile capture succeeded without an artifact path.',
          { root },
        );
      }
      const text = await readFile(artifactPath, 'utf8');
      const capture = JSON.parse(text) as unknown;
      return {
        ok: true as const,
        value: {
          name: basename(artifactPath),
          path: artifactPath,
          source: 'live-dev' as const,
          ...(payload.captureId === undefined ? {} : { captureId: payload.captureId }),
          ...(payload.revision === undefined ? {} : { revision: payload.revision }),
          capture,
        },
      };
    },
  );

  const captureRhiFromViewPlay = async (
    target: WorkspaceDiagnosticsTarget,
    lockToken: string | undefined,
    signal: AbortSignal,
  ) => {
    const play = target.play;
    const captureRhi = play?.captureRhi;
    if (!captureRhi) return undefined;
    const slot = await runWithPlayCaptureSlot(target.root, 'rhi-capture', lockToken, async () => {
      const captured = await captureRhi({
        runId: `view-play-rhi-${randomUUID()}`,
        signal,
      });
      const served = await tapeServer.register(captured.path);
      return {
        url: served.url,
        name: basename(captured.path),
        path: captured.path,
        bytes: served.bytes,
        digest: captured.digest,
        ...(captured.frameId === undefined ? {} : { frameId: captured.frameId }),
        runId: captured.runId,
        source: 'view-play' as const,
      };
    });
    if (slot.busy) return busyViewPlayFailure(target.root, slot.activeOperation);
    return { ok: true as const, value: slot.value };
  };

  const rhiCaptureTool = defineCommand(
    {
      id: 'engine.diagnostics.rhi.capture',
      path: ['engine', 'diagnostics', 'rhi', 'capture'],
      title: 'Capture live RHI frame',
      summary:
        'Captures one live RHI tape from the active dev session and returns a loopback URL for streaming into RHI Debug.',
      realm: 'host',
      argsSchema: toolJsonSchema(RHI_CAPTURE_SCHEMA),
      resultSchema: toolJsonSchema({ type: 'object' }),
      evidence: [],
      capabilities: [],
      errors: [
        'diagnostics-project-required',
        'live-not-running',
        'live-not-ready',
        'play-rhi-capture-disabled',
        'capture-unavailable',
        'capture-busy',
      ],
      inputSchema: RHI_CAPTURE_SCHEMA as unknown as JsonValue,
    },
    async (rawArgs, context) => {
      const resolved = requireTarget(context);
      if (!resolved.ok) return resolved;
      const target = resolved.target;
      const root = target.root;
      const lockToken = readLockTokenArg(rawArgs);
      const busyLock = checkActiveCaptureLock(root, lockToken);
      if (busyLock !== undefined) return busyLock;
      const dev = readDevStatusSnapshot(await liveDevStatus(root));
      if (!(dev.phase === 'ready' && dev.rhiCapture) && target.play?.phase === 'running') {
        if (target.play.rhiCapture !== true) {
          return commandFailure(
            'play-rhi-capture-disabled',
            'View Play running with RHI capture enabled',
            'View Play is running without RHI capture armed. Restart Play with RHI Capture enabled to capture a live frame.',
            {
              root,
              playRunning: true,
              canArmPlayRhi: target.canStartPlay === true,
              startCommand: `forgeax dev start --root ${JSON.stringify(root)} --rhi-capture true`,
            },
          );
        }
        if (target.play.captureRhi) {
          try {
            const captured = await captureRhiFromViewPlay(target, lockToken, context.signal);
            if (captured !== undefined) return captured;
          } catch (error) {
            const failure = asFailureRecord(error);
            return commandFailure(failure.code, failure.expected, failure.hint, {
              ...failure.detail,
              root,
              source: 'view-play',
            });
          }
        }
      }
      const outcome = asLiveDevOutcome(
        await liveDevControl(
          root,
          'rhi/capture',
          { readyTimeoutMs: 5_000 },
          { signal: context.signal },
        ),
      );
      if (!outcome.ok) {
        return commandFailure(
          outcome.error.code,
          outcome.error.expected ?? 'a running live dev session started with --rhi-capture true',
          outcome.error.hint,
          {
            ...(outcome.error.detail && typeof outcome.error.detail === 'object'
              ? (outcome.error.detail as Record<string, unknown>)
              : {}),
            root,
            ...(target.canStartPlay ? { canArmPlayRhi: true } : {}),
            startCommand: `forgeax dev start --root ${JSON.stringify(root)} --rhi-capture true`,
          },
        );
      }
      const payload = outcome.value as {
        readonly path?: string;
        readonly digest?: string;
        readonly frameId?: number;
        readonly revision?: string;
        readonly runId?: string;
      };
      if (typeof payload.path !== 'string') {
        return commandFailure(
          'capture-artifact-invalid',
          'a written .rhitape file on disk',
          'Live RHI capture returned no local artifact path.',
          { root },
        );
      }
      const served = await tapeServer.register(payload.path);
      return {
        ok: true as const,
        value: {
          url: served.url,
          name: basename(payload.path),
          path: payload.path,
          bytes: served.bytes,
          source: 'live-dev' as const,
          ...(payload.digest === undefined ? {} : { digest: payload.digest }),
          ...(payload.frameId === undefined ? {} : { frameId: payload.frameId }),
          ...(payload.revision === undefined ? {} : { revision: payload.revision }),
          ...(payload.runId === undefined ? {} : { runId: payload.runId }),
        },
      };
    },
  );

  const analyzeReadTool = defineCommand(
    {
      id: 'engine.diagnostics.analyze.read',
      path: ['engine', 'diagnostics', 'analyze', 'read'],
      title: 'Read cached Modularity MRI report',
      summary: 'Reads the last cached forgeax-modularity-mri/1 report for the open project target.',
      realm: 'host',
      argsSchema: toolJsonSchema(ANALYZE_READ_SCHEMA),
      resultSchema: toolJsonSchema({ type: 'object' }),
      evidence: [],
      capabilities: [],
      errors: ['diagnostics-project-required', 'analyze-target-invalid', 'analyze-cache-invalid'],
      inputSchema: ANALYZE_READ_SCHEMA as unknown as JsonValue,
    },
    async (rawArgs, context) => {
      const resolved = requireProjectRoot(context);
      if (!resolved.ok) return resolved;
      const target = parseAnalyzeTarget(rawArgs);
      if (target === undefined) {
        return commandFailure(
          'analyze-target-invalid',
          'target to be browser, wechat, or native',
          'Choose browser, wechat, or native.',
          { root: resolved.root },
        );
      }
      return readCachedMriReport(resolved.root, target);
    },
  );

  const analyzeRunTool = defineCommand(
    {
      id: 'engine.diagnostics.analyze.run',
      path: ['engine', 'diagnostics', 'analyze', 'run'],
      title: 'Run Modularity MRI analysis',
      summary:
        'Runs forgeax project analyze --json in an isolated child process and atomically caches the report.',
      realm: 'host',
      argsSchema: toolJsonSchema(ANALYZE_RUN_SCHEMA),
      resultSchema: toolJsonSchema({ type: 'object' }),
      evidence: [],
      capabilities: [],
      errors: [
        'diagnostics-project-required',
        'analyze-target-invalid',
        'analyze-runtime-unsupported',
        'analyze-busy',
        'analyze-aborted',
        'analyze-invalid-report',
        'analyze-report-too-large',
        'project-analyze-failed',
      ],
      inputSchema: ANALYZE_RUN_SCHEMA as unknown as JsonValue,
    },
    async (rawArgs, context) => {
      const resolved = requireProjectRoot(context);
      if (!resolved.ok) return resolved;
      const root = resolved.root;
      const target = parseAnalyzeTarget(rawArgs);
      if (target === undefined) {
        return commandFailure(
          'analyze-target-invalid',
          'target to be browser, wechat, or native',
          'Choose browser, wechat, or native.',
          { root },
        );
      }
      const args = isPlainRecord(rawArgs) ? rawArgs : {};
      const runtime = args.runtime === true;
      if (runtime && target !== 'browser') {
        return commandFailure(
          'analyze-runtime-unsupported',
          'runtime probe only on the browser target',
          'Run with target browser or disable the runtime probe.',
          { root, target },
        );
      }
      if (activeAnalyze.has(root)) {
        return commandFailure(
          'analyze-busy',
          'no concurrent Modularity MRI analysis for this project',
          'A modularity analysis is already running for this project; wait for it to finish or cancel it and retry.',
          { root, busy: true, activeOperation: 'analyze' },
        );
      }
      activeAnalyze.add(root);
      try {
        const startMs = performance.now();
        const outcome = await runAnalyzeSubprocess({
          cliPath: resolveDevkitCliPath(options.analyzeCliPath),
          root,
          target,
          runtime,
          signal: context.signal,
          maxStdoutBytes: options.maxAnalyzeStdoutBytes ?? DEFAULT_MAX_ANALYZE_STDOUT_BYTES,
          killGraceMs: options.analyzeKillGraceMs ?? DEFAULT_ANALYZE_KILL_GRACE_MS,
        });
        const parsed = parseAnalyzeSubprocessOutput(outcome, root, target, runtime);
        if (!parsed.ok) return parsed;
        const cachedAt = await writeCachedMriReportAtomically(root, target, parsed.report);
        const durationMs = Math.round(performance.now() - startMs);
        return {
          ok: true as const,
          value: {
            target,
            cached: true,
            cachedAt,
            durationMs,
            report: parsed.report,
          },
        };
      } finally {
        activeAnalyze.delete(root);
      }
    },
  );

  return {
    tools: [
      statusTool,
      captureAcquireTool,
      captureReleaseTool,
      profileCaptureTool,
      rhiCaptureTool,
      analyzeReadTool,
      analyzeRunTool,
    ],
    dispose: () => {
      activePlayCaptures.clear();
      return tapeServer.close();
    },
  };
}
