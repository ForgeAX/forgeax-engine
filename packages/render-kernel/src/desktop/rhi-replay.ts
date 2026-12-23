import {
  type BatchReadRequest,
  type BatchReadResults,
  createRhiDebugError,
  decodeTapeContainerIndex,
  openDriverReplay,
  type ReadbackSubresource,
  type ReplayDriver,
  type ReplayDriverTimedRunOptions,
  type ReplayDriverTimedTicks,
  type ReplayReadbackResult,
  type ReplaySession,
  type RhiDebugError,
  type SteadyEntry,
  type SteadyRestoreSummary,
  type Tape,
} from '@forgeax/engine-rhi-debug';
import { err, ok, type Result } from '@forgeax/engine-types';
import { loadNativeAddon, type NativeAddonModule } from './core.js';

const WIRE_ERROR_PREFIX = 'RHI_REPLAY_ERR:';
const textDecoder = new TextDecoder();

export interface NativeRhiReplaySessionInfo {
  readonly generation: number;
  readonly adapterName: string;
  readonly adapterVendor: string;
  readonly adapterDevice: string;
  readonly adapterBackend: string;
  readonly adapterDriver: string;
  readonly adapterType: string;
  readonly rayQuerySupported: boolean;
  readonly timestampQuerySupported: boolean;
  readonly usesAccelerationStructures: boolean;
  readonly workCount: number;
  readonly closedPassCount: number;
  readonly steadySummary?: SteadyRestoreSummary;
  readonly steadyBlocker?: string;
}

export interface OpenNativeRhiReplayOptions {
  readonly addonPath?: string;
  readonly decodedTape?: Tape;
}

export interface OpenedNativeRhiReplay {
  readonly session: ReplaySession;
  readonly tape: Tape;
  readonly info: NativeRhiReplaySessionInfo;
}

interface WireErrorPayload {
  readonly code?: string;
  readonly stage?: string;
  readonly cause?: string;
  readonly eventIndex?: number | null;
  readonly kind?: string | null;
  readonly requested?: number | null;
  readonly available?: number | null;
}

interface WireSlotMeta {
  readonly ok: boolean;
  readonly resourceId: string;
  readonly kind?: 'buffer' | 'texture';
  readonly format?: string;
  readonly width?: number;
  readonly height?: number;
  readonly byteOffset: number;
  readonly byteLength: number;
  readonly generation: number;
  readonly selectedWorkIndex?: number;
  readonly availableWorks: number;
  readonly errorCode?: string;
  readonly errorCause?: string;
}

interface RequiredReplayAddon {
  readonly rhiReplayOpen: (tapeBytes: Uint8Array) => number;
  readonly rhiReplayInfoJson: (session: number) => string;
  readonly rhiReplayReadResources: (session: number, requestJson: string) => Uint8Array;
  readonly rhiReplayTimeFrame: (session: number, optionsJson?: string) => Uint8Array;
  readonly rhiReplayClose: (session: number) => void;
}

function parseWireErrorJson(rawMessage: string): WireErrorPayload | null {
  const marker = rawMessage.indexOf(WIRE_ERROR_PREFIX);
  if (marker < 0) return null;
  const jsonPart = rawMessage.slice(marker + WIRE_ERROR_PREFIX.length).trim();
  try {
    return JSON.parse(jsonPart) as WireErrorPayload;
  } catch {
    return null;
  }
}

function mapCodeToRhiError(
  code: string | undefined,
  cause: string,
  extra: {
    readonly stage?: string;
    readonly eventIndex?: number | null;
    readonly kind?: string | null;
    readonly requested?: number | null;
    readonly available?: number | null;
    readonly resourceId?: string;
  } = {},
): RhiDebugError {
  switch (code) {
    case 'tape-invalid':
      return createRhiDebugError('tape-invalid', {
        stage: extra.stage === 'validate' ? 'validate' : 'decode',
        cause,
      });
    case 'replay-position-invalid':
      return createRhiDebugError('replay-position-invalid', {
        requested: extra.requested ?? -1,
        available: extra.available ?? 0,
      });
    case 'replay-event-failed':
      return createRhiDebugError('replay-event-failed', {
        eventIndex: extra.eventIndex ?? -1,
        kind: extra.kind ?? 'nativeReplay',
        stage: extra.stage ?? 'submit',
        cause,
      });
    case 'readback-unsupported':
      return createRhiDebugError('readback-unsupported', {
        stage: 'readback',
        ...(extra.resourceId === undefined ? {} : { resourceId: extra.resourceId }),
        reason: cause,
      });
    case 'readback-failed':
      return createRhiDebugError('readback-failed', { stage: 'readback', cause });
    default:
      return createRhiDebugError('replay-capability-mismatch', { stage: 'replay', cause });
  }
}

function mapCaughtNativeError(caught: unknown): RhiDebugError {
  const message = caught instanceof Error ? caught.message : String(caught);
  const parsed = parseWireErrorJson(message);
  if (parsed === null) {
    return createRhiDebugError('replay-capability-mismatch', {
      stage: 'replay',
      cause: message,
    });
  }
  return mapCodeToRhiError(parsed.code, parsed.cause ?? message, parsed);
}

function requireReplayAddon(addon: NativeAddonModule): Result<RequiredReplayAddon, RhiDebugError> {
  if (
    typeof addon.rhiReplayOpen !== 'function' ||
    typeof addon.rhiReplayInfoJson !== 'function' ||
    typeof addon.rhiReplayReadResources !== 'function' ||
    typeof addon.rhiReplayTimeFrame !== 'function' ||
    typeof addon.rhiReplayClose !== 'function'
  ) {
    return err(
      createRhiDebugError('replay-capability-mismatch', {
        stage: 'replay',
        cause:
          'loaded native runtime addon lacks rhi_replay_* entrypoints; rebuild @forgeax/engine-native-runtime with the default rhi-debug feature',
      }),
    );
  }
  return ok({
    rhiReplayOpen: addon.rhiReplayOpen.bind(addon),
    rhiReplayInfoJson: addon.rhiReplayInfoJson.bind(addon),
    rhiReplayReadResources: addon.rhiReplayReadResources.bind(addon),
    rhiReplayTimeFrame: addon.rhiReplayTimeFrame.bind(addon),
    rhiReplayClose: addon.rhiReplayClose.bind(addon),
  });
}

interface GroupedBatchPlan {
  readonly groups: readonly {
    readonly workIndex?: number;
    readonly items: readonly {
      readonly resourceId: string;
      readonly subresource?: ReadbackSubresource;
    }[];
  }[];
  readonly slotOrder: readonly number[];
}

function buildGroupedBatchPlan(requests: readonly BatchReadRequest[]): GroupedBatchPlan {
  const bootstrapSlots: number[] = [];
  const byWork = new Map<number, number[]>();
  requests.forEach((req, slot) => {
    if (req.workIndex === undefined) {
      bootstrapSlots.push(slot);
      return;
    }
    const bucket = byWork.get(req.workIndex);
    if (bucket !== undefined) bucket.push(slot);
    else byWork.set(req.workIndex, [slot]);
  });

  const groups: {
    readonly workIndex?: number;
    readonly items: { readonly resourceId: string; readonly subresource?: ReadbackSubresource }[];
  }[] = [];
  const slotOrder: number[] = [];

  const pushBucket = (workIndex: number | undefined, slots: readonly number[]) => {
    if (slots.length === 0) return;
    const items = slots.map((slot) => {
      const req = requests[slot] as BatchReadRequest;
      return {
        resourceId: req.resourceId,
        ...(req.subresource === undefined ? {} : { subresource: req.subresource }),
      };
    });
    groups.push(workIndex === undefined ? { items } : { workIndex, items });
    slotOrder.push(...slots);
  };

  pushBucket(undefined, bootstrapSlots);
  for (const workIndex of [...byWork.keys()].sort((a, b) => a - b)) {
    pushBucket(workIndex, byWork.get(workIndex) ?? []);
  }
  return { groups, slotOrder };
}

function decodeSlotResult(
  meta: WireSlotMeta,
  payloadBase: number,
  packed: Uint8Array,
  request: BatchReadRequest,
): Result<ReplayReadbackResult, RhiDebugError> {
  if (!meta.ok) {
    return err(
      mapCodeToRhiError(meta.errorCode ?? 'readback-failed', meta.errorCause ?? 'readback failed', {
        requested: meta.selectedWorkIndex ?? null,
        available: meta.availableWorks,
        resourceId: meta.resourceId,
      }),
    );
  }
  const start = payloadBase + meta.byteOffset;
  const end = start + meta.byteLength;
  const bytes = new Uint8Array(meta.byteLength);
  bytes.set(packed.subarray(start, end));
  return ok({
    resourceId: meta.resourceId,
    kind: meta.kind ?? 'buffer',
    ...(meta.format === undefined ? {} : { format: meta.format }),
    ...(meta.width === undefined ? {} : { width: meta.width }),
    ...(meta.height === undefined ? {} : { height: meta.height }),
    bytes,
    provenance: {
      generation: meta.generation,
      resourceId: meta.resourceId,
      subresource: request.subresource ?? null,
      ...(meta.selectedWorkIndex === undefined
        ? {}
        : { selectedWorkIndex: meta.selectedWorkIndex }),
    },
  });
}

function unpackNativeReadBatch(
  packed: Uint8Array,
  requests: readonly BatchReadRequest[],
  slotOrder: readonly number[],
): Result<{ readonly results: BatchReadResults; readonly lastGeneration?: number }, RhiDebugError> {
  if (packed.byteLength < 4) {
    return err(
      createRhiDebugError('readback-failed', {
        stage: 'readback',
        cause: 'native readback buffer shorter than 4-byte header',
      }),
    );
  }
  const dv = new DataView(packed.buffer, packed.byteOffset, packed.byteLength);
  const metaLen = dv.getUint32(0, true);
  if (packed.byteLength < 4 + metaLen) {
    return err(
      createRhiDebugError('readback-failed', {
        stage: 'readback',
        cause: 'native readback buffer truncated in metadata header',
      }),
    );
  }
  const metas = JSON.parse(
    textDecoder.decode(packed.subarray(4, 4 + metaLen)),
  ) as readonly WireSlotMeta[];
  const payloadBase = 4 + metaLen;
  const results = new Array<Result<ReplayReadbackResult, RhiDebugError>>(requests.length);
  let lastGeneration: number | undefined;
  for (let idx = 0; idx < slotOrder.length; idx++) {
    const slot = slotOrder[idx] as number;
    const meta = metas[idx];
    const req = requests[slot] as BatchReadRequest;
    if (meta === undefined) {
      return err(
        createRhiDebugError('readback-failed', {
          stage: 'readback',
          cause: `native readback omitted slot ${idx}`,
        }),
      );
    }
    lastGeneration = meta.generation;
    results[slot] = decodeSlotResult(meta, payloadBase, packed, req);
  }
  return ok({
    results,
    ...(lastGeneration === undefined ? {} : { lastGeneration }),
  });
}

function unpackTimedTicks(raw: Uint8Array): Result<ReplayDriverTimedTicks, RhiDebugError> {
  if (raw.byteLength < 8 || (raw.byteLength - 8) % 8 !== 0) {
    return err(
      createRhiDebugError('readback-failed', {
        stage: 'readback',
        cause: `invalid native timed frame payload (${raw.byteLength} bytes)`,
      }),
    );
  }
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const periodNanoseconds = dv.getFloat64(0, true);
  const tickCount = (raw.byteLength - 8) / 8;
  const ticks = new BigUint64Array(tickCount);
  for (let i = 0; i < tickCount; i++) {
    ticks[i] = dv.getBigUint64(8 + i * 8, true);
  }
  return ok({ periodNanoseconds, ticks });
}

export function openNativeRhiReplaySession(
  tapeBytes: Uint8Array,
  options?: OpenNativeRhiReplayOptions,
): Result<OpenedNativeRhiReplay, RhiDebugError> {
  const loaded = loadNativeAddon(options?.addonPath);
  if (!loaded.ok) {
    return err(
      createRhiDebugError('replay-capability-mismatch', {
        stage: 'replay',
        cause: `${loaded.error.expected}${loaded.error.hint ? ` (${loaded.error.hint})` : ''}`,
      }),
    );
  }
  const replayAddonRes = requireReplayAddon(loaded.value);
  if (!replayAddonRes.ok) return replayAddonRes;
  const addon = replayAddonRes.value;

  let decodedTape: Tape;
  if (options?.decodedTape !== undefined) {
    decodedTape = options.decodedTape;
  } else {
    // Native Rust rhiReplayOpen inflates and SHA-256 verifies all blobs in parallel;
    // JS only needs the validated container index for FrameModel / TapeIndex.
    const indexed = decodeTapeContainerIndex(tapeBytes, tapeBytes.byteLength);
    if (!indexed.ok) return indexed;
    decodedTape = {
      header: indexed.value.header,
      bootstrap: indexed.value.bootstrap,
      events: indexed.value.events,
      blobs: [],
    };
  }

  let handle = 0;
  try {
    handle = addon.rhiReplayOpen(tapeBytes);
  } catch (caught) {
    return err(mapCaughtNativeError(caught));
  }

  let info: NativeRhiReplaySessionInfo;
  try {
    info = JSON.parse(addon.rhiReplayInfoJson(handle)) as NativeRhiReplaySessionInfo;
  } catch (caught) {
    try {
      addon.rhiReplayClose(handle);
    } catch {
      // Ignore secondary cleanup error.
    }
    return err(mapCaughtNativeError(caught));
  }

  let currentGeneration = info.generation;
  let closed = false;

  const driver: ReplayDriver = {
    generation: () => currentGeneration,
    async enterSteady(): Promise<Result<SteadyEntry, RhiDebugError>> {
      if (info.steadySummary !== undefined && info.steadyBlocker === undefined) {
        return ok({ steady: true, summary: info.steadySummary });
      }
      return ok({
        steady: false,
        reason: info.steadyBlocker ?? 'native steady restore unavailable',
      });
    },
    leaveSteady() {
      return ok(undefined);
    },
    async ensureWork(workIndex: number, signal?: AbortSignal) {
      if (signal?.aborted) {
        return err(
          createRhiDebugError('readback-failed', {
            stage: 'readback',
            cause: 'replay was aborted',
          }),
        );
      }
      try {
        addon.rhiReplayReadResources(handle, JSON.stringify([{ workIndex, items: [] }]));
        currentGeneration += 1;
        return ok(undefined);
      } catch (caught) {
        return err(mapCaughtNativeError(caught));
      }
    },
    async readAtWorks(
      requests: readonly BatchReadRequest[],
      signal?: AbortSignal,
    ): Promise<Result<BatchReadResults, RhiDebugError>> {
      if (signal?.aborted) {
        return err(
          createRhiDebugError('readback-failed', {
            stage: 'readback',
            cause: 'readback was aborted',
          }),
        );
      }
      if (requests.length === 0) return ok([]);
      const plan = buildGroupedBatchPlan(requests);
      let packed: Uint8Array;
      try {
        packed = addon.rhiReplayReadResources(handle, JSON.stringify(plan.groups));
      } catch (caught) {
        return err(mapCaughtNativeError(caught));
      }
      const unpacked = unpackNativeReadBatch(packed, requests, plan.slotOrder);
      if (!unpacked.ok) return unpacked;
      if (unpacked.value.lastGeneration !== undefined) {
        currentGeneration = unpacked.value.lastGeneration;
      }
      return ok(unpacked.value.results);
    },
    async replayTimedTicks(
      timedOptions: ReplayDriverTimedRunOptions,
      signal?: AbortSignal,
    ): Promise<Result<ReplayDriverTimedTicks, RhiDebugError>> {
      if (signal?.aborted) {
        return err(
          createRhiDebugError('readback-failed', {
            stage: 'readback',
            cause: 'timing was aborted',
          }),
        );
      }
      try {
        const raw = addon.rhiReplayTimeFrame(handle, JSON.stringify(timedOptions));
        currentGeneration += 1;
        return unpackTimedTicks(raw);
      } catch (caught) {
        return err(mapCaughtNativeError(caught));
      }
    },
    async dispose() {
      if (!closed) {
        closed = true;
        try {
          addon.rhiReplayClose(handle);
        } catch (caught) {
          return err(mapCaughtNativeError(caught));
        }
      }
      return ok(undefined);
    },
  };

  const sessionRes = openDriverReplay(decodedTape, driver);
  if (!sessionRes.ok) {
    try {
      addon.rhiReplayClose(handle);
    } catch {
      // Ignore cleanup error.
    }
    return sessionRes;
  }

  return ok({
    session: sessionRes.value,
    tape: decodedTape,
    info,
  });
}
