// Layer 2 V8 Host implementation of `NativeHostSpi` (ZERO `node:*` imports).
// Consumes the generated C++ `binding_v8` object (`__forgeaxNative`) and the minimal
// Layer 2 V8 Host primitives (`__v8Serialize`, `__v8Deserialize`, `__forgeaxHost`).
import {
  createNativeExtensionRegistry,
  type ForgeaxNativeCAbiHost,
} from '@forgeax/engine-native-runtime/cabi';
import { err, ok, type Result } from '@forgeax/engine-types';
import { decodeBase64ToBytes } from './media.js';
import type {
  NativeBridgeError,
  NativeBridgeEvent,
  NativeBridgeTransport,
  NativeHostSpi,
  NativeHttpRequest,
  NativeHttpResponse,
  NativeOsPlatform,
  NativeVfsByteRange,
  NativeVfsReadResult,
  NativeWorkerHandle,
  NativeWorkerSpawnOptions,
} from './spi.js';

export interface V8HostGlobals extends Partial<NonNullable<NativeHostSpi['displayClock']>> {
  readonly __forgeaxNative: ForgeaxNativeCAbiHost;
  readonly __v8Serialize: (value: unknown) => Uint8Array;
  readonly __v8Deserialize: (bytes: Uint8Array) => unknown;
  readonly __forgeaxHost: {
    readonly platform: NativeOsPlatform;
    readonly arch: 'arm64' | 'x64';
    readonly hardwareConcurrency: number;
    readonly observedLogicalCores?: number;
    readonly memoryGiB?: number;
    readonly v8Version?: string;
    readonly osVersion?: string;
    readonly deviceModel?: string;
    readonly nowMs: () => number;
    readonly getRandomValues: (target: Uint8Array) => Uint8Array;
    readonly spawnWorker: (
      scriptOrSource: string,
      isBlob: boolean,
      options?: NativeWorkerSpawnOptions,
    ) => NativeWorkerHandle;
    readonly bridgeHasPlugin?: (plugin: string) => boolean;
    readonly bridgeInvoke?: (
      plugin: string,
      method: string,
      payloadJson: string,
      transfer?: Uint8Array,
    ) => Promise<{ ok: boolean; valueJson?: string; errorCode?: string; errorMessage?: string }>;
    readonly bridgeSubscribe?: (listener: (event: NativeBridgeEvent) => void) => () => void;
    readonly httpRequest?: (request: NativeHttpRequest) => Promise<NativeHttpResponse>;
  };
}

export function createV8HostSpi(
  globals: V8HostGlobals = globalThis as unknown as V8HostGlobals,
): NativeHostSpi {
  const native = globals.__forgeaxNative;
  const host = globals.__forgeaxHost;
  if (!native || !host) {
    throw new Error(
      'Layer 2 V8 Host globals (__forgeaxNative / __forgeaxHost) are not installed in this Isolate',
    );
  }

  const bridge: NativeBridgeTransport = {
    hasPlugin(plugin: string): boolean {
      return host.bridgeHasPlugin?.(plugin) ?? false;
    },
    async invoke<T = unknown>(
      plugin: string,
      method: string,
      payload?: unknown,
      transfer?: Uint8Array,
    ): Promise<Result<T, NativeBridgeError>> {
      if (!host.bridgeInvoke) {
        return err({
          code: 'bridge-plugin-unavailable',
          plugin,
          method,
          message: 'NativeBridge transport is unavailable on this V8 Host',
        });
      }
      const res = await host.bridgeInvoke(
        plugin,
        method,
        payload === undefined ? '' : JSON.stringify(payload),
        transfer,
      );
      if (res.ok) {
        const parsed = res.valueJson ? (JSON.parse(res.valueJson) as T) : (undefined as T);
        return ok(parsed);
      }
      return err({
        code: (res.errorCode as NativeBridgeError['code']) ?? 'bridge-method-failed',
        plugin,
        method,
        message: res.errorMessage ?? 'NativeBridge invocation failed',
      });
    },
    subscribe(listener: (event: NativeBridgeEvent) => void): () => void {
      return host.bridgeSubscribe?.(listener) ?? (() => {});
    },
  };

  const bridgeHttpRequest = bridge.hasPlugin('forgeax.http')
    ? async (req: NativeHttpRequest): Promise<NativeHttpResponse> => {
        const res = await bridge.invoke<{
          readonly status?: number;
          readonly statusText?: string;
          readonly headers?: Readonly<Record<string, string>>;
          readonly bodyBase64?: string;
          readonly url?: string;
        }>(
          'forgeax.http',
          'request',
          {
            url: req.url,
            ...(req.method ? { method: req.method } : {}),
            ...(req.headers ? { headers: req.headers } : {}),
          },
          req.body,
        );
        if (!res.ok) {
          throw new Error(res.error.message);
        }
        const payload = res.value;
        const body =
          typeof payload?.bodyBase64 === 'string' && payload.bodyBase64.length > 0
            ? decodeBase64ToBytes(payload.bodyBase64)
            : new Uint8Array(0);
        return {
          status: typeof payload?.status === 'number' ? payload.status : 0,
          statusText: typeof payload?.statusText === 'string' ? payload.statusText : '',
          headers: payload?.headers && typeof payload.headers === 'object' ? payload.headers : {},
          body,
          ...(typeof payload?.url === 'string' && payload.url.length > 0
            ? { finalUrl: payload.url }
            : {}),
        };
      }
    : undefined;
  const httpRequest = host.httpRequest ?? bridgeHttpRequest;
  const extensions = createNativeExtensionRegistry(native);
  const ioReadAssetCandidatesAsync = (
    native as unknown as {
      readonly ioReadAssetCandidatesAsync?: (
        candidates: readonly string[],
        hasRange: boolean,
        rangeStart: number,
        rangeEnd: number,
      ) => Promise<NativeVfsReadResult>;
    }
  ).ioReadAssetCandidatesAsync;
  return {
    hostKind: 'v8-host',
    platform: host.platform,
    ...(host.platform === 'android' &&
    typeof globals.requestAnimationFrame === 'function' &&
    typeof globals.cancelAnimationFrame === 'function'
      ? {
          displayClock: {
            requestAnimationFrame: globals.requestAnimationFrame,
            cancelAnimationFrame: globals.cancelAnimationFrame,
          },
        }
      : {}),
    arch: host.arch,
    hardwareConcurrency: host.hardwareConcurrency,
    ...(host.observedLogicalCores ? { observedLogicalCores: host.observedLogicalCores } : {}),
    ...(host.memoryGiB ? { memoryGiB: host.memoryGiB } : {}),
    ...(typeof host.osVersion === 'string' && host.osVersion.length > 0
      ? { osVersion: host.osVersion }
      : {}),
    ...(typeof host.deviceModel === 'string' && host.deviceModel.length > 0
      ? { deviceModel: host.deviceModel }
      : {}),
    ...(typeof host.v8Version === 'string' && host.v8Version.length > 0
      ? { v8Version: host.v8Version }
      : {}),

    readAsset: (relPath) => native.ioReadAsset(relPath),
    assetExists: (relPath) => native.ioAssetExists(relPath),
    ...(typeof ioReadAssetCandidatesAsync === 'function'
      ? {
          readAssetCandidatesAsync: (
            candidates: readonly string[],
            range?: NativeVfsByteRange | null,
          ): Promise<NativeVfsReadResult> =>
            ioReadAssetCandidatesAsync(
              candidates,
              range != null,
              range ? range.start : 0,
              range ? range.end : -1,
            ),
        }
      : {}),
    readData: (relPath) => {
      try {
        return native.ioReadData(relPath);
      } catch {
        return null;
      }
    },
    writeDataAtomic: (relPath, bytes) => native.ioWriteDataAtomic(relPath, bytes),
    deleteData: (relPath) => native.ioDeleteData(relPath),
    listData: (relDir) => JSON.parse(native.ioListDataJson(relDir)) as string[],

    serialize: (value) => globals.__v8Serialize(value),
    deserialize: (bytes) => globals.__v8Deserialize(bytes),

    gzipCompress: (bytes) => native.ioGzipCompress(bytes),
    gzipDecompress: (bytes) => native.ioGzipDecompress(bytes),

    nowMs: () => host.nowMs(),
    getRandomValues: (target) => host.getRandomValues(target),

    ...(httpRequest ? { httpRequest: (req) => httpRequest(req) } : {}),
    spawnWorker: (scriptOrSource, isBlob, options) =>
      host.spawnWorker(scriptOrSource, isBlob, options),
    bridge,
    ...(extensions ? { extensions } : {}),
  };
}
