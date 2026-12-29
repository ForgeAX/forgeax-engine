import { randomUUID } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type ArtifactRef,
  defineTool,
  type JsonValue,
  type ToolJsonSchema,
  type ToolTerminal,
  toolJsonSchema,
} from '@forgeax/engine-tool-runtime';
import { sha256 } from '@forgeax/engine-types';
import { createEvidenceHistoryTools } from './evidence-reference.js';
import { writeFileAtomic } from './filesystem-path.js';

export type OperationHistoryArtifact = ArtifactRef & {
  available: boolean;
  unavailableReason?: string;
};
export interface OperationHistoryEntry {
  schemaVersion: 1;
  id: string;
  root: string;
  operation: string;
  startedAt: string;
  completedAt?: string;
  durationMs?: number;
  state: 'running' | 'succeeded' | 'failed';
  args: JsonValue;
  result?: JsonValue;
  failure?: JsonValue;
  artifacts: OperationHistoryArtifact[];
}
export type OperationHistorySummary = Omit<
  OperationHistoryEntry,
  'args' | 'result' | 'failure' | 'artifacts'
> & { artifactCount: number; imageCount: number };
export interface OperationHistoryPage {
  root: string;
  items: OperationHistorySummary[];
  nextCursor?: string;
}
export interface OperationHistoryStoreOptions {
  readonly maxEntries?: number;
  readonly maxBytes?: number;
}
export type OperationHistoryStore = Awaited<ReturnType<typeof createOperationHistoryStore>>;
const ID = /^\d{13}-[0-9a-f-]{36}$/;
const MAX_IMAGE = 32 * 1024 * 1024;
const DEFAULT_MAX_ENTRIES = 200;
const DEFAULT_MAX_BYTES = 256 * 1024 * 1024;
const DATA_PNG_PREFIX = 'data:image/png;base64,';
const PNG_MAGIC_HEX = '89504e470d0a1a0a';
const digest = (bytes: Uint8Array) => `sha256:${sha256(bytes)}`;

interface ExtractedInlinePng {
  readonly bytes: Buffer;
  readonly digest: string;
  readonly dataUrl: string;
}

function asPlainRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function isPreviewCaptureOperation(operation: string, args: unknown): boolean {
  if (operation === 'view.workspace.preview.capture' || operation === 'engine.preview.capture') {
    return true;
  }
  if (operation !== 'view.workspace.call') return false;
  return asPlainRecord(args)?.operation === 'preview.capture';
}

function readPreviewCaptureOptions(
  operation: string,
  args: unknown,
): { readonly includeImage: boolean; readonly output?: string } {
  const rootArgs = asPlainRecord(args);
  const nested = operation === 'view.workspace.call' ? asPlainRecord(rootArgs?.args) : rootArgs;
  const includeImage = nested?.includeImage === true;
  const rawOutput = typeof nested?.output === 'string' ? nested.output.trim() : '';
  return rawOutput.length > 0 ? { includeImage, output: rawOutput } : { includeImage };
}

function extractInlinePngFromResult(result: unknown): ExtractedInlinePng | undefined {
  const rec = asPlainRecord(result);
  const rawPng = rec?.png;
  if (typeof rawPng !== 'string' || !rawPng.startsWith(DATA_PNG_PREFIX)) return undefined;
  const b64 = rawPng.slice(DATA_PNG_PREFIX.length);
  if (b64.length > Math.ceil((MAX_IMAGE * 4) / 3) + 8) return undefined;
  const bytes = Buffer.from(b64, 'base64');
  if (bytes.length === 0 || bytes.length > MAX_IMAGE) return undefined;
  if (bytes.subarray(0, 8).toString('hex') !== PNG_MAGIC_HEX) return undefined;
  return { bytes, digest: digest(bytes), dataUrl: rawPng };
}

function collectEntryArtifacts<T>(terminal: ToolTerminal<T>): OperationHistoryArtifact[] {
  const sourceArtifacts = terminal.artifacts.slice(0, 64);
  const inlinePng =
    terminal.outcome === 'succeeded' ? extractInlinePngFromResult(terminal.result) : undefined;
  if (
    inlinePng !== undefined &&
    !sourceArtifacts.some((ref) => ref.mediaType === 'image/png' || ref.kind === 'png')
  ) {
    sourceArtifacts.push({
      kind: 'png',
      uri: inlinePng.dataUrl,
      mediaType: 'image/png',
      digest: inlinePng.digest,
    });
  }
  return sourceArtifacts.slice(0, 64).map((ref) => ({ ...ref, available: false }));
}

async function finalizePreviewCaptureTerminal<T>(
  root: string,
  operation: string,
  args: unknown,
  entry: OperationHistoryEntry,
  terminal: ToolTerminal<T>,
): Promise<ToolTerminal<T>> {
  if (terminal.outcome !== 'succeeded') return terminal;
  const inlinePng = extractInlinePngFromResult(terminal.result);
  const resultRecord = asPlainRecord(terminal.result);
  if (
    inlinePng === undefined ||
    resultRecord === undefined ||
    !isPreviewCaptureOperation(operation, args)
  ) {
    return terminal;
  }
  const compacted = await compactPreviewCaptureResult(
    root,
    operation,
    args,
    entry,
    resultRecord,
    inlinePng,
  );
  entry.result = project(compacted.nextResult);
  return {
    ...terminal,
    result: compacted.nextResult as T,
    artifacts: compacted.artifacts.length > 0 ? compacted.artifacts : terminal.artifacts,
  };
}

async function compactPreviewCaptureResult(
  root: string,
  operation: string,
  args: unknown,
  entry: OperationHistoryEntry,
  result: Record<string, unknown>,
  inlinePng: ExtractedInlinePng,
): Promise<{ readonly nextResult: Record<string, unknown>; readonly artifacts: ArtifactRef[] }> {
  const { includeImage, output } = readPreviewCaptureOptions(operation, args);
  let outputPath: string | undefined;
  if (output !== undefined) {
    outputPath = resolve(root, output);
    await mkdir(dirname(outputPath), { recursive: true });
    await writeFileAtomic(outputPath, inlinePng.bytes);
  }
  const persistedIndex = Math.max(
    0,
    entry.artifacts.findIndex((item) => item.available && item.digest === inlinePng.digest),
  );
  const persisted = entry.artifacts[persistedIndex];
  const historyUri = persisted?.uri ?? `artifacts/${persistedIndex}.png`;
  const artifactSummary: Record<string, unknown> = {
    artifactId: `${entry.id}:${persistedIndex}`,
    operationId: entry.id,
    index: persistedIndex,
    uri: outputPath ?? historyUri,
    historyUri,
    mediaType: 'image/png',
    digest: inlinePng.digest,
    byteLength: inlinePng.bytes.byteLength,
    ...(typeof result.width === 'number' ? { width: result.width } : {}),
    ...(typeof result.height === 'number' ? { height: result.height } : {}),
    ...(outputPath === undefined ? {} : { outputPath }),
  };
  const { png: _omittedPng, ...rest } = result;
  const nextResult: Record<string, unknown> = {
    ...rest,
    historyId: entry.id,
    artifact: artifactSummary,
    ...(includeImage ? { png: inlinePng.dataUrl } : { pngOmitted: true }),
  };
  const artifacts: ArtifactRef[] = entry.artifacts
    .filter((item) => item.available)
    .map(({ available: _available, unavailableReason: _reason, ...ref }) => ref);
  return { nextResult, artifacts };
}

function positiveBound(value: number | undefined, envKey: string, fallback: number, min: number) {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= min) return value;
  const raw = process.env[envKey];
  if (raw !== undefined) {
    const parsed = Number(raw);
    if (Number.isSafeInteger(parsed) && parsed >= min) return parsed;
  }
  return fallback;
}

async function entryDiskBytes(folder: string): Promise<number> {
  let total = 0;
  try {
    total += (await stat(join(folder, 'record.json'))).size;
  } catch {
    return 0;
  }
  const artifactDir = join(folder, 'artifacts');
  const names = await readdir(artifactDir).catch(() => [] as string[]);
  for (const name of names) {
    try {
      total += (await stat(join(artifactDir, name))).size;
    } catch {
      /* Concurrent prune or missing artifact. */
    }
  }
  return total;
}

/** Bounded diagnostic projection. Binary payloads and credentials are never history text. */
function project(value: unknown, depth = 0, budget = { remaining: 65536 }): JsonValue {
  if (budget.remaining <= 0 || depth > 6) return '[omitted]';
  budget.remaining -= 16;
  if (budget.remaining <= 0) return '[omitted]';
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return '[binary artifact]';
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    if (value.startsWith('data:')) return '[binary artifact]';
    const size = Math.min(value.length, 2048, budget.remaining);
    budget.remaining -= size;
    return (
      value
        .slice(0, size)
        .replace(
          /([?&][^?&=\s]*(?:token|password|secret|authorization)[^?&=\s]*=)[^&#\s]*/gi,
          '$1[redacted]',
        ) + (size < value.length ? '…' : '')
    );
  }
  if (Array.isArray(value))
    return value.slice(0, 64).map((item) => project(item, depth + 1, budget));
  if (!value || typeof value !== 'object') return null;
  return Object.fromEntries(
    Object.entries(value)
      .slice(0, 64)
      .map(([key, item]) => [
        key.slice(0, 256),
        /token|password|secret|authorization|cookie/i.test(key)
          ? '[redacted]'
          : project(item, depth + 1, budget),
      ]),
  );
}
function requireId(id: string) {
  if (!ID.test(id)) throw new TypeError('Invalid operation history ID');
}
function artifactIndex(index: number) {
  if (!Number.isSafeInteger(index) || index < 0 || index >= 64)
    throw new TypeError('Invalid artifact index');
}
function summary(entry: OperationHistoryEntry): OperationHistorySummary {
  const { args: _args, result: _result, failure: _failure, artifacts, ...metadata } = entry;
  return {
    ...metadata,
    artifactCount: artifacts.length,
    imageCount: artifacts.filter((item) => item.available).length,
  };
}

/** Node-owned durable command receipts; no renderer, View, background game, or parallel run authority. */
export async function createOperationHistoryStore(
  rootInput: string,
  directoryInput?: string,
  options: OperationHistoryStoreOptions = {},
) {
  let root = resolve(rootInput);
  try {
    root = await realpath(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const maxEntries = positiveBound(
    options.maxEntries,
    'FORGEAX_HISTORY_MAX_ENTRIES',
    DEFAULT_MAX_ENTRIES,
    1,
  );
  const maxBytes = positiveBound(
    options.maxBytes,
    'FORGEAX_HISTORY_MAX_BYTES',
    DEFAULT_MAX_BYTES,
    1024,
  );
  const directory =
    directoryInput ??
    join(
      process.env.FORGEAX_HISTORY_DIR ??
        join(process.env.XDG_DATA_HOME || join(homedir(), '.local/share'), 'ForgeaX/operations'),
      sha256(root),
    );
  const enforceRetention = async (preserveId: string): Promise<void> => {
    const ids = (
      await readdir(directory).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return [] as string[];
        throw error;
      })
    )
      .filter((id) => ID.test(id))
      .sort(); // oldest first
    if (ids.length <= maxEntries) {
      let totalBytes = 0;
      const sizes: { id: string; bytes: number }[] = [];
      for (const id of ids) {
        const bytes = await entryDiskBytes(join(directory, id));
        sizes.push({ id, bytes });
        totalBytes += bytes;
      }
      if (totalBytes <= maxBytes) return;
      for (const item of sizes) {
        if (totalBytes <= maxBytes) break;
        if (item.id === preserveId) continue;
        await rm(join(directory, item.id), { recursive: true, force: true }).catch(() => {});
        totalBytes -= item.bytes;
      }
      return;
    }
    const sizes: { id: string; bytes: number }[] = [];
    let totalBytes = 0;
    for (const id of ids) {
      const bytes = await entryDiskBytes(join(directory, id));
      sizes.push({ id, bytes });
      totalBytes += bytes;
    }
    let remaining = sizes.length;
    for (const item of sizes) {
      if (remaining <= maxEntries && totalBytes <= maxBytes) break;
      if (item.id === preserveId) continue;
      await rm(join(directory, item.id), { recursive: true, force: true }).catch(() => {});
      remaining -= 1;
      totalBytes -= item.bytes;
    }
  };
  const read = async (id: string): Promise<OperationHistoryEntry> => {
    requireId(id);
    const path = join(directory, id, 'record.json');
    const bytes = await readFile(path);
    if (bytes.length > 1024 * 1024) throw new Error('Operation history record exceeds its bound');
    const entry = JSON.parse(bytes.toString()) as OperationHistoryEntry;
    if (
      entry.schemaVersion !== 1 ||
      entry.id !== id ||
      entry.root !== root ||
      !Array.isArray(entry.artifacts)
    )
      throw new Error('Invalid operation history record');
    return entry;
  };
  const save = async (entry: OperationHistoryEntry, initial = false) => {
    const folder = join(directory, entry.id);
    if (initial) {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const staging = await mkdtemp(join(directory, '.staging-'));
      try {
        await writeFile(join(staging, 'record.json'), JSON.stringify(entry), { mode: 0o600 });
        await rename(staging, folder);
      } catch (error) {
        await rm(staging, { recursive: true, force: true });
        throw error;
      }
      return;
    }
    await mkdir(folder, { recursive: true });
    await writeFileAtomic(join(folder, 'record.json'), JSON.stringify(entry), { mode: 0o600 });
  };
  return {
    root,
    async list({
      limit = 50,
      before,
    }: {
      limit?: number;
      before?: string;
    } = {}): Promise<OperationHistoryPage> {
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
        throw new TypeError('History limit must be between 1 and 100');
      if (before !== undefined) requireId(before);
      const ids = await readdir(directory).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return [];
        throw error;
      });
      const page = ids
        .filter((id) => ID.test(id) && (before === undefined || id < before))
        .sort()
        .reverse()
        .slice(0, limit + 1);
      const entries = await Promise.all(page.slice(0, limit).map(read));
      return {
        root,
        items: entries.map(summary),
        ...(page.length > limit ? { nextCursor: page[limit - 1] } : {}),
      };
    },
    get: read,
    async readArtifactBytes(id: string, index: number) {
      artifactIndex(index);
      const entry = await read(id);
      const artifact = entry.artifacts[index];
      if (!artifact?.available)
        throw Object.assign(
          new Error(artifact?.unavailableReason ?? 'Screenshot artifact is unavailable'),
          { code: 'artifact-expired' },
        );
      let bytes: Buffer;
      try {
        bytes = await readFile(join(directory, id, 'artifacts', `${index}.png`));
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code === 'ENOENT') {
          throw Object.assign(
            new Error('Screenshot artifact has expired or is no longer present on disk', { cause }),
            { code: 'artifact-expired' },
          );
        }
        throw cause;
      }
      if (bytes.length > MAX_IMAGE || digest(bytes) !== artifact.digest)
        throw Object.assign(new Error('Screenshot artifact digest mismatch'), {
          code: 'artifact-digest-mismatch',
        });
      return {
        mediaType: 'image/png' as const,
        digest: artifact.digest,
        bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
      };
    },
    async readArtifact(id: string, index: number) {
      artifactIndex(index);
      const entry = await read(id);
      const artifact = entry.artifacts[index];
      if (!artifact?.available)
        throw Object.assign(
          new Error(artifact?.unavailableReason ?? 'Screenshot artifact is unavailable'),
          { code: 'artifact-expired' },
        );
      let bytes: Buffer;
      try {
        bytes = await readFile(join(directory, id, 'artifacts', `${index}.png`));
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code === 'ENOENT') {
          throw Object.assign(
            new Error('Screenshot artifact has expired or is no longer present on disk', { cause }),
            { code: 'artifact-expired' },
          );
        }
        throw cause;
      }
      if (bytes.length > MAX_IMAGE || digest(bytes) !== artifact.digest)
        throw Object.assign(new Error('Screenshot artifact digest mismatch'), {
          code: 'artifact-digest-mismatch',
        });
      return {
        mediaType: 'image/png' as const,
        digest: artifact.digest,
        data: bytes.toString('base64'),
      };
    },
    async track<T>(
      operation: string,
      args: unknown,
      execute: () => Promise<ToolTerminal<T>>,
      onRecorded?: (id: string) => void,
    ): Promise<ToolTerminal<T>> {
      // Reading history never creates more history. Help has no execution effect.
      if (
        operation.startsWith('engine.history.') ||
        operation.startsWith('view.workspace.history.') ||
        operation === 'help'
      )
        return execute();
      const started = Date.now();
      const entry: OperationHistoryEntry = {
        schemaVersion: 1,
        id: `${started}-${randomUUID()}`,
        root,
        operation,
        startedAt: new Date(started).toISOString(),
        state: 'running',
        args: project(args),
        artifacts: [],
      };
      try {
        await save(entry, true);
      } catch (cause) {
        throw Object.assign(new Error('Operation history directory is not writable', { cause }), {
          code: 'operation-history-write-failed',
          expected: 'a writable directory for durable operation receipts before command execution',
          hint: 'Set FORGEAX_HISTORY_DIR or XDG_DATA_HOME to a writable data directory and retry the same command.',
          detail: { directory, reason: cause instanceof Error ? cause.message : String(cause) },
        });
      }
      let terminal: ToolTerminal<T>;
      try {
        terminal = await execute();
      } catch (error) {
        Object.assign(entry, {
          state: 'failed',
          completedAt: new Date().toISOString(),
          durationMs: Date.now() - started,
          failure: project({ message: error instanceof Error ? error.message : String(error) }),
        });
        await save(entry);
        throw error;
      }
      entry.state = terminal.outcome;
      entry.completedAt = new Date().toISOString();
      entry.durationMs = Date.now() - started;
      if (terminal.outcome === 'succeeded') entry.result = project(terminal.result);
      else entry.failure = project(terminal.failure);
      entry.artifacts = collectEntryArtifacts(terminal);
      for (const [index, artifact] of entry.artifacts.entries()) {
        if (artifact.mediaType !== 'image/png' && artifact.kind !== 'png') continue;
        try {
          if (!artifact.uri) throw new Error('Producer returned no image URI');
          let bytes: Buffer;
          if (artifact.uri.startsWith(DATA_PNG_PREFIX)) {
            const b64 = artifact.uri.slice(DATA_PNG_PREFIX.length);
            if (b64.length > Math.ceil((MAX_IMAGE * 4) / 3) + 8)
              throw new Error('Screenshot exceeds 32 MiB');
            bytes = Buffer.from(b64, 'base64');
            if (bytes.length > MAX_IMAGE) throw new Error('Screenshot exceeds 32 MiB');
          } else {
            const path = artifact.uri.startsWith('file:')
              ? fileURLToPath(artifact.uri)
              : resolve(root, artifact.uri);
            if ((await stat(path)).size > MAX_IMAGE) throw new Error('Screenshot exceeds 32 MiB');
            bytes = await readFile(path);
            if (bytes.length > MAX_IMAGE) throw new Error('Screenshot exceeds 32 MiB');
          }
          if (digest(bytes) !== artifact.digest) throw new Error('Producer image digest mismatch');
          if (bytes.subarray(0, 8).toString('hex') !== PNG_MAGIC_HEX)
            throw new Error('Producer image is not PNG');
          const folder = join(directory, entry.id, 'artifacts');
          await mkdir(folder, { recursive: true });
          await writeFile(join(folder, `${index}.png`), bytes, { mode: 0o600 });
          entry.artifacts[index] = {
            ...artifact,
            available: true,
            ...(artifact.uri.startsWith(DATA_PNG_PREFIX) ? { uri: `artifacts/${index}.png` } : {}),
          };
        } catch (error) {
          artifact.unavailableReason = error instanceof Error ? error.message : String(error);
        }
      }
      terminal = await finalizePreviewCaptureTerminal(root, operation, args, entry, terminal);
      await save(entry);
      await enforceRetention(entry.id).catch(() => {});
      onRecorded?.(entry.id);
      return terminal;
    },
  };
}

export function createOperationHistoryTools(defaultRoot?: string) {
  const root = { type: 'string' as const };
  const create = (
    operation: string,
    properties: Record<string, ToolJsonSchema>,
    required: string[],
    execute: (
      store: Awaited<ReturnType<typeof createOperationHistoryStore>>,
      args: Record<string, unknown>,
    ) => Promise<unknown>,
  ) => {
    const schema: ToolJsonSchema = {
      type: 'object',
      properties: { root, ...properties },
      required: defaultRoot ? required : ['root', ...required],
      additionalProperties: false,
    };
    return defineTool(
      {
        id: `engine.history.${operation}`,
        title: `Engine operation history ${operation}`,
        summary: 'Read durable Engine command history without starting a game or View.',
        realm: 'host',
        argsSchema: toolJsonSchema(schema),
        resultSchema: toolJsonSchema({ type: 'object' }),
        evidence: [],
        inputSchema: schema as JsonValue,
      },
      async (value) => {
        const args = value as Record<string, unknown>;
        return execute(await createOperationHistoryStore(String(args.root ?? defaultRoot)), args);
      },
    );
  };
  return [
    create(
      'list',
      { limit: { type: 'integer', minimum: 1, maximum: 100 }, before: { type: 'string' } },
      [],
      (store, args) => store.list(args as { limit?: number; before?: string }),
    ),
    create('get', { id: { type: 'string' } }, ['id'], (store, args) => store.get(String(args.id))),
    create(
      'artifact.read',
      { id: { type: 'string' }, index: { type: 'integer', minimum: 0, maximum: 63 } },
      ['id', 'index'],
      (store, args) => store.readArtifact(String(args.id), Number(args.index)),
    ),
    ...createEvidenceHistoryTools(createOperationHistoryStore, defaultRoot),
  ];
}
