// @forgeax/engine-rhi-debug/vite -- opt-in Node replay proxy for native Ray Query & headless WebGPU.
//
// Exposes `/__forgeax-debug/replay/{open,inspect-work,read-resource,close}` when the
// consumer opts in with `vitePluginRhiDebug({ replayProxy: true })`. Replay providers
// (`@forgeax/engine-render-kernel/native` and `upstream-webgpu`) are loaded dynamically
// at runtime so `@forgeax/engine-rhi-debug` retains zero hard dependency on either provider.

import { randomUUID } from 'node:crypto';
import { access } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { ok, type Result } from '@forgeax/engine-types';
import { createRhiDebugError, debugFailure, type RhiDebugError } from '../errors';
import { decodeTape } from '../protocol/codec';
import type { Tape } from '../protocol/types';
import { RHITAPE_MIME } from '../protocol/upload';
import { usesAccelerationStructures } from '../replay/device-request';
import { type GpuLike, openReplayOnGpu } from '../replay/gpu';
import type { ReadbackSubresource } from '../replay/readback';
import type { InspectField, ReplaySession } from '../replay/session';

export const REPLAY_PROXY_PREFIX = '/__forgeax-debug/replay' as const;
export const REPLAY_OPEN_ROUTE = `${REPLAY_PROXY_PREFIX}/open` as const;
export const REPLAY_INSPECT_WORK_ROUTE = `${REPLAY_PROXY_PREFIX}/inspect-work` as const;
export const REPLAY_READ_RESOURCE_ROUTE = `${REPLAY_PROXY_PREFIX}/read-resource` as const;
export const REPLAY_CLOSE_ROUTE = `${REPLAY_PROXY_PREFIX}/close` as const;

export type ReplayProxyProvider = 'wgpu-native' | 'dawn';

export interface ReplayProxySessionHandle {
  readonly provider: ReplayProxyProvider;
  readonly session: Pick<ReplaySession, 'inspectWork' | 'readResource' | 'dispose'>;
  readonly dispose?: () => Promise<unknown>;
}

export type ReplayProxySessionOpener = (
  tape: Tape,
  bytes?: Uint8Array,
) => Promise<Result<ReplayProxySessionHandle, RhiDebugError>>;

export interface ReplayProxyControllerOptions {
  readonly rootDir?: string;
  readonly openSession?: ReplayProxySessionOpener;
}

export interface ReplayProxyHttpResponse {
  readonly status: number;
  readonly body: unknown;
}

export interface ReplayProxyController {
  open(contentType: string, bytes: Uint8Array): Promise<ReplayProxyHttpResponse>;
  inspectWork(payload: unknown): Promise<ReplayProxyHttpResponse>;
  readResource(payload: unknown): Promise<ReplayProxyHttpResponse>;
  close(payload: unknown): Promise<ReplayProxyHttpResponse>;
  dispose(): Promise<void>;
}

interface ActiveReplaySession {
  readonly id: string;
  readonly handle: ReplayProxySessionHandle;
}

interface ResolvedNodeGpu {
  readonly gpu: GpuLike;
  readonly provider: ReplayProxyProvider;
}

const VALID_OPEN_MIMES = new Set<string>([RHITAPE_MIME, 'application/octet-stream']);
const VALID_INSPECT_FIELDS = new Set<InspectField>(['bindings', 'pipeline', 'pixels', 'outputs']);

let cachedDawnGpu: GpuLike | undefined;

function dynamicImport<T>(specifier: string): Promise<T> {
  return import(/* @vite-ignore */ specifier) as Promise<T>;
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function toFileHref(filePath: string): Promise<string> {
  const { pathToFileURL } = await dynamicImport<typeof import('node:url')>('node:url');
  return pathToFileURL(filePath).href;
}

async function findNativeKernelEntry(startDir: string): Promise<string | undefined> {
  for (let dir = resolve(startDir); ; dir = dirname(dir)) {
    for (const relative of [
      'packages/render-kernel/dist/desktop/index.mjs',
      'node_modules/@forgeax/engine-render-kernel/dist/desktop/index.mjs',
    ]) {
      const candidate = join(dir, relative);
      if (await fileExists(candidate)) return candidate;
    }
    if (dirname(dir) === dir) return undefined;
  }
}

interface NativeKernelReplayModule {
  isNativeRenderKernelAvailable?(): boolean;
  openNativeRhiReplaySession(
    tapeBytes: Uint8Array,
    options?: { readonly decodedTape?: Tape },
  ): Result<{ readonly session: ReplaySession }, RhiDebugError>;
}

async function openNativeRuntimeSession(
  tape: Tape,
  bytes: Uint8Array,
  rootDir: string,
): Promise<Result<ReplayProxySessionHandle, RhiDebugError>> {
  try {
    const entry = await findNativeKernelEntry(rootDir);
    const mod =
      entry !== undefined
        ? await dynamicImport<NativeKernelReplayModule>(await toFileHref(entry))
        : await dynamicImport<NativeKernelReplayModule>('@forgeax/engine-render-kernel/native');
    if (mod.isNativeRenderKernelAvailable !== undefined && !mod.isNativeRenderKernelAvailable()) {
      return debugFailure('replay-capability-mismatch', {
        stage: 'replay',
        cause:
          'native runtime addon is unavailable; build @forgeax/engine-native-runtime (`build:native`) for native wgpu replay',
      });
    }
    const opened = mod.openNativeRhiReplaySession(bytes, { decodedTape: tape });
    if (!opened.ok) return opened;
    return ok({
      provider: 'wgpu-native',
      session: opened.value.session,
      dispose: () => opened.value.session.dispose(),
    });
  } catch (cause) {
    return debugFailure('replay-capability-mismatch', {
      stage: 'replay',
      cause: `failed to load @forgeax/engine-render-kernel/native: ${errorMessage(cause)}`,
    });
  }
}

interface DawnModule {
  readonly globals: Record<string, unknown>;
  create(options: readonly string[]): GpuLike;
}

async function resolveProjectDawnPath(rootDir: string): Promise<string | undefined> {
  try {
    const { createRequire } = await dynamicImport<typeof import('node:module')>('node:module');
    return createRequire(resolve(rootDir, 'package.json')).resolve('upstream-webgpu');
  } catch {
    return undefined;
  }
}

async function loadDawnGpu(rootDir: string): Promise<Result<ResolvedNodeGpu, RhiDebugError>> {
  if (cachedDawnGpu !== undefined) {
    return ok({ gpu: cachedDawnGpu, provider: 'dawn' });
  }
  try {
    const entry = await resolveProjectDawnPath(rootDir);
    const dawn =
      entry !== undefined
        ? await dynamicImport<DawnModule>(await toFileHref(entry))
        : await dynamicImport<DawnModule>('upstream-webgpu');
    Object.assign(globalThis, dawn.globals);
    cachedDawnGpu = dawn.create(['disable-dawn-features=timestamp_quantization']);
    return ok({ gpu: cachedDawnGpu, provider: 'dawn' });
  } catch (cause) {
    return debugFailure('replay-capability-mismatch', {
      stage: 'replay',
      cause: `failed to load upstream-webgpu: ${errorMessage(cause)}`,
    });
  }
}

function defaultSessionOpener(rootDir: string): ReplayProxySessionOpener {
  return async (tape, bytes) => {
    const providerEnv = process.env.FORGEAX_RHI_REPLAY_PROVIDER?.trim().toLowerCase();
    const preferNative =
      providerEnv !== 'dawn' && (usesAccelerationStructures(tape) || providerEnv === 'native');
    if (preferNative && bytes !== undefined) {
      return openNativeRuntimeSession(tape, bytes, rootDir);
    }
    const dawn = await loadDawnGpu(rootDir);
    if (dawn.ok) {
      const opened = await openReplayOnGpu(tape, dawn.value.gpu);
      if (!opened.ok) return opened;
      return ok({
        provider: 'dawn',
        session: opened.value.replay,
        dispose: () => opened.value.dispose(),
      });
    }
    if (bytes !== undefined && providerEnv !== 'dawn') {
      const nativeFallback = await openNativeRuntimeSession(tape, bytes, rootDir);
      if (nativeFallback.ok) return nativeFallback;
    }
    return dawn;
  };
}

/** Recursively serialize any `Uint8Array` payload as a base64 string for JSON transport. */
export function serializeReplayBytes(value: unknown): unknown {
  if (value instanceof Uint8Array) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('base64');
  }
  if (Array.isArray(value)) {
    return value.map(serializeReplayBytes);
  }
  if (value !== null && typeof value === 'object') {
    const output: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      output[key] = serializeReplayBytes(entry);
    }
    return output;
  }
  return value;
}

function normalizeMime(contentType: string): string {
  return (contentType.split(';')[0] ?? '').trim().toLowerCase();
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function parseInspectFields(value: unknown): readonly InspectField[] | undefined | null {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) return null;
  for (const item of value) {
    if (typeof item !== 'string' || !VALID_INSPECT_FIELDS.has(item as InspectField)) return null;
  }
  return value as readonly InspectField[];
}

function sessionNotFoundError(sessionId: unknown): RhiDebugError {
  return createRhiDebugError('readback-failed', {
    stage: 'readback',
    cause: `replay proxy session ${typeof sessionId === 'string' ? sessionId : '<missing>'} is not active`,
  });
}

function invalidRequestError(cause: string): RhiDebugError {
  return createRhiDebugError('readback-failed', { stage: 'readback', cause });
}

async function disposeHandle(handle: ReplayProxySessionHandle): Promise<void> {
  try {
    if (handle.dispose !== undefined) {
      await handle.dispose();
    } else {
      await handle.session.dispose();
    }
  } catch {
    // Disposal errors must not prevent subsequent sessions or server shutdown.
  }
}

export function createReplayProxyController(
  options: ReplayProxyControllerOptions = {},
): ReplayProxyController {
  const rootDir = resolve(options.rootDir ?? process.cwd());
  const openSession = options.openSession ?? defaultSessionOpener(rootDir);
  let active: ActiveReplaySession | null = null;
  let queue: Promise<unknown> = Promise.resolve();

  function serial<T>(task: () => Promise<T>): Promise<T> {
    const run = queue.then(task, task);
    queue = run.catch(() => undefined);
    return run;
  }

  async function evictActive(): Promise<void> {
    const previous = active;
    active = null;
    if (previous !== null) await disposeHandle(previous.handle);
  }

  function resolveActive(sessionId: unknown): ActiveReplaySession | null {
    return typeof sessionId === 'string' && active !== null && active.id === sessionId
      ? active
      : null;
  }

  return {
    open(contentType, bytes) {
      const mime = normalizeMime(contentType);
      if (!VALID_OPEN_MIMES.has(mime)) {
        return Promise.resolve({
          status: 400,
          body: {
            ok: false,
            error: invalidRequestError(
              `content-type must be ${RHITAPE_MIME} or application/octet-stream`,
            ),
          },
        });
      }
      const decoded = decodeTape(bytes);
      if (!decoded.ok) {
        return Promise.resolve({ status: 400, body: { ok: false, error: decoded.error } });
      }
      return serial(async () => {
        await evictActive();
        let opened: Result<ReplayProxySessionHandle, RhiDebugError>;
        try {
          opened = await openSession(decoded.value, bytes);
        } catch (cause) {
          return {
            status: 503,
            body: {
              ok: false,
              error: createRhiDebugError('replay-capability-mismatch', {
                stage: 'replay',
                cause: errorMessage(cause),
              }),
            },
          };
        }
        if (!opened.ok) {
          return { status: 503, body: { ok: false, error: opened.error } };
        }
        const sessionId = randomUUID();
        active = { id: sessionId, handle: opened.value };
        return { status: 200, body: { sessionId, provider: opened.value.provider } };
      });
    },

    async inspectWork(payload) {
      const body = asRecord(payload);
      const current = resolveActive(body?.sessionId);
      if (current === null) {
        return { status: 404, body: { ok: false, error: sessionNotFoundError(body?.sessionId) } };
      }
      const workIndex = body?.workIndex;
      const fields = parseInspectFields(body?.fields);
      if (
        typeof workIndex !== 'number' ||
        !Number.isInteger(workIndex) ||
        workIndex < 0 ||
        fields === null
      ) {
        return {
          status: 400,
          body: { ok: false, error: invalidRequestError('invalid workIndex or fields') },
        };
      }
      try {
        const result = await current.handle.session.inspectWork(workIndex, fields);
        if (!result.ok) return { status: 200, body: { ok: false, error: result.error } };
        return {
          status: 200,
          body: { ok: true, value: serializeReplayBytes(result.value) },
        };
      } catch (cause) {
        return {
          status: 500,
          body: { ok: false, error: invalidRequestError(errorMessage(cause)) },
        };
      }
    },

    async readResource(payload) {
      const body = asRecord(payload);
      const current = resolveActive(body?.sessionId);
      if (current === null) {
        return { status: 404, body: { ok: false, error: sessionNotFoundError(body?.sessionId) } };
      }
      const resourceId = body?.resourceId;
      if (typeof resourceId !== 'string' || resourceId.length === 0) {
        return {
          status: 400,
          body: { ok: false, error: invalidRequestError('resourceId must be a non-empty string') },
        };
      }
      const subresource = body?.subresource as ReadbackSubresource | undefined;
      try {
        const result = await current.handle.session.readResource(resourceId, subresource);
        if (!result.ok) return { status: 200, body: { ok: false, error: result.error } };
        return {
          status: 200,
          body: { ok: true, value: serializeReplayBytes(result.value) },
        };
      } catch (cause) {
        return {
          status: 500,
          body: { ok: false, error: invalidRequestError(errorMessage(cause)) },
        };
      }
    },

    close(payload) {
      const body = asRecord(payload);
      const sessionId = body?.sessionId;
      return serial(async () => {
        if (typeof sessionId === 'string' && active?.id === sessionId) {
          await evictActive();
        }
        return { status: 200, body: { ok: true } };
      });
    },

    dispose() {
      return serial(evictActive);
    },
  };
}

export const REPLAY_PROXY_ROUTES = new Set<string>([
  REPLAY_OPEN_ROUTE,
  REPLAY_INSPECT_WORK_ROUTE,
  REPLAY_READ_RESOURCE_ROUTE,
  REPLAY_CLOSE_ROUTE,
]);

export async function dispatchReplayProxyRoute(
  controller: ReplayProxyController,
  pathname: string,
  contentType: string,
  body: Uint8Array,
): Promise<ReplayProxyHttpResponse> {
  if (pathname === REPLAY_OPEN_ROUTE) {
    return controller.open(contentType, body);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(body));
  } catch {
    return {
      status: 400,
      body: { ok: false, error: invalidRequestError('request body must be valid JSON') },
    };
  }
  switch (pathname) {
    case REPLAY_INSPECT_WORK_ROUTE:
      return controller.inspectWork(parsed);
    case REPLAY_READ_RESOURCE_ROUTE:
      return controller.readResource(parsed);
    case REPLAY_CLOSE_ROUTE:
      return controller.close(parsed);
    default:
      return {
        status: 404,
        body: { ok: false, error: invalidRequestError(`unknown replay proxy route ${pathname}`) },
      };
  }
}
