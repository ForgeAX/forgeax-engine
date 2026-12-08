import type {
  BindGroup,
  Buffer,
  ComputePassDescriptor,
  ComputePipeline,
  MappedBuffer,
  QuerySet,
  RhiCommandEncoder,
  RhiDevice,
} from '@forgeax/engine-rhi';
import { RhiError } from '@forgeax/engine-rhi';
import { err, ok, type Result } from '@forgeax/engine-types';
import {
  bgBuf,
  bglBuf,
  createBglOrThrow,
  createLayoutOrThrow,
  STAGE_C,
} from '../../assembly/bgl-helpers.js';
import type { PipelineBuilderShaderModuleFactory } from '../../pipeline-builder.js';
import { unwrapRhi } from '../helpers.js';
import {
  createGpuPassTimingFrame,
  freezeGpuPassTimingFrame,
  type GpuPassTimingEntry,
  type GpuPassTimingFrame,
  type GpuPassTimingObservation,
  type GpuPassTimingOptions,
  type GpuPassTimingPassIdentity,
  type NormalizedGpuPassTimingOptions,
  normalizeGpuPassTimingOptions,
} from './contract.js';
import type { GpuPassTimingError } from './errors.js';
import { parseGpuPassTimingTicks } from './parser.js';

const GPU_BUFFER_USAGE_MAP_READ = 0x01;
const GPU_BUFFER_USAGE_COPY_SRC = 0x04;
const GPU_BUFFER_USAGE_COPY_DST = 0x08;
const GPU_BUFFER_USAGE_QUERY_RESOLVE = 0x200;
const GPU_MAP_MODE_READ = 0x01;
const QUERY_RESOLVE_ALIGNMENT = 256;
const QUERY_RESULT_BYTES = 8;

type DetailRecord = { readonly [key: string]: null | boolean | number | string };
type TimestampWriteRange = {
  readonly querySet: QuerySet;
  readonly beginningOfPassWriteIndex: number;
  readonly endOfPassWriteIndex: number;
};

export function prepareGpuPassTimingSession(
  device: RhiDevice,
  options: GpuPassTimingOptions | undefined,
  shaderModuleFactory: PipelineBuilderShaderModuleFactory | undefined,
): {
  readonly gpuPassTimingSession?: GpuPassTimingSession | undefined;
  readonly gpuPassTimingUnavailable?: GpuPassTimingObservation | undefined;
} {
  if (options === undefined) return {};
  const created = createGpuPassTimingSession(device, options, { shaderModuleFactory });
  if (created.ok) return { gpuPassTimingSession: created.value };
  return {
    gpuPassTimingUnavailable: {
      status: 'unavailable',
      reason: created.error,
      capability: {
        timestampQuery: device.caps.timestampQuery,
        timestampPeriodNanoseconds: device.caps.timestampPeriodNanoseconds,
      },
    },
  };
}

export interface GpuPassTimingFrameIdentity {
  readonly frameId: number;
  readonly deviceGeneration: number;
  readonly graphGeneration: number;
}

export interface GpuPassTimingSessionOptions {
  readonly shaderModuleFactory?: PipelineBuilderShaderModuleFactory | undefined;
  readonly mapReadback?: ((buffer: Buffer) => Promise<Result<MappedBuffer, unknown>>) | undefined;
}

export interface GpuPassTimingCapture {
  readonly frameId: number;
  readonly nextExecutionIndex: number;
  recordPass(identity: GpuPassTimingPassIdentity): TimestampWriteRange | undefined;
  markOwnerConflict(identity: GpuPassTimingPassIdentity): void;
  markTimestampWriteFailure(
    identity: GpuPassTimingPassIdentity,
    phase: 'begin' | 'end',
    cause: unknown,
  ): void;
  copyBoundaryBefore(identity: GpuPassTimingPassIdentity, encoder: RhiCommandEncoder): void;
  copyBoundaryAfter(identity: GpuPassTimingPassIdentity, encoder: RhiCommandEncoder): void;
  timestampWrites(identity: GpuPassTimingPassIdentity): TimestampWriteRange | undefined;
  encodeTail(
    encoder: RhiCommandEncoder,
    graphGeneration?: number,
  ): Result<void, GpuPassTimingError>;
  markSubmitted(completion?: Promise<void>): void;
  snapshot(): GpuPassTimingFrame;
  observe(): Promise<Result<GpuPassTimingFrame, GpuPassTimingError>>;
  abort(cause?: { readonly code?: string | undefined }): void;
}

export interface GpuPassTimingSession {
  readonly options: NormalizedGpuPassTimingOptions;
  beginFrame(
    identity: GpuPassTimingFrameIdentity,
  ): Result<GpuPassTimingCapture, GpuPassTimingError>;
  dispose(): void;
}

type CaptureEntry = GpuPassTimingPassIdentity | GpuPassTimingEntry;

interface CaptureQueryPair {
  beginningQueryIndex: number;
  endQueryIndex: number;
  requiresBeginningMarker: boolean;
  requiresEndMarker: boolean;
  needsBeginningMarker: boolean;
  needsEndMarker: boolean;
}

interface CaptureMarkerWrites {
  readonly querySet: QuerySet;
  beginningOfPassWriteIndex?: number | undefined;
  endOfPassWriteIndex?: number | undefined;
}

interface CaptureStorage {
  readonly entries: CaptureEntry[];
  readonly queryPairs: CaptureQueryPair[];
  readonly entryIndexesByExecutionIndex: Array<number | undefined>;
  readonly timestampWrites: Array<{
    querySet: QuerySet;
    beginningOfPassWriteIndex: number;
    endOfPassWriteIndex: number;
  }>;
  readonly copyBeginningMarkerWrites: CaptureMarkerWrites;
  readonly copyEndMarkerWrites: CaptureMarkerWrites;
  readonly copyBeginningMarkerDescriptor: ComputePassDescriptor;
  readonly copyEndMarkerDescriptor: ComputePassDescriptor;
}

interface Slot {
  readonly queryCount: number;
  readonly querySet: QuerySet;
  readonly markerQuerySet: QuerySet;
  readonly lastMarkerTicks: Array<string | undefined>;
  readonly resolveBuffer: Buffer;
  readonly readbackBuffer: Buffer;
  readonly storage: CaptureStorage;
  state: 'idle' | 'encoding' | 'submitted' | 'terminal';
  capture?: CaptureState | undefined;
}

interface CaptureState {
  readonly identity: GpuPassTimingFrameIdentity;
  graphGeneration: number;
  readonly backendKind: RhiDevice['caps']['backendKind'];
  readonly timestampPeriodNanoseconds: number;
  readonly slot: Slot;
  readonly entries: CaptureEntry[];
  readonly queryPairs: CaptureQueryPair[];
  readonly entryIndexesByExecutionIndex: Array<number | undefined>;
  readonly layout: CaptureLayout | undefined;
  layoutCandidateValid: boolean;
  nextQueryIndex: number;
  droppedPassCount: number;
  timedPassCount: number;
  terminal: Result<GpuPassTimingFrame, GpuPassTimingError> | undefined;
  submitted: Promise<void> | undefined;
}

interface CaptureLayoutEntry {
  readonly identity: GpuPassTimingPassIdentity;
  readonly beginningQueryIndex: number;
  readonly endQueryIndex: number;
  readonly requiresBeginningMarker: boolean;
  readonly requiresEndMarker: boolean;
}

interface CaptureLayout {
  readonly graphGeneration: number;
  readonly queryCount: number;
  readonly entries: readonly CaptureLayoutEntry[];
}

interface CopyMarkerResources {
  readonly pipeline: ComputePipeline;
  readonly bindGroup: BindGroup;
  readonly buffer: Buffer;
}

const isTimingEntry = (entry: CaptureEntry): entry is GpuPassTimingEntry => 'status' in entry;
const isGenericEntry = (entry: CaptureEntry | undefined): entry is GpuPassTimingPassIdentity =>
  entry !== undefined && !isTimingEntry(entry);

const reason = (
  code: GpuPassTimingError['code'],
  expected: string,
  hint: string,
  detail: DetailRecord,
): GpuPassTimingError => ({ code, expected, hint, detail });

const errReason = (
  code: GpuPassTimingError['code'],
  expected: string,
  hint: string,
  detail: DetailRecord,
) => err(reason(code, expected, hint, detail));

const disposedErr = (frameId: number, expected: string, hint: string) =>
  errReason('timing-session-disposed', expected, hint, { frameId });

const unmeasured = (
  identity: GpuPassTimingPassIdentity,
  errCause: GpuPassTimingError,
): GpuPassTimingEntry => ({ ...identity, status: 'unmeasured', reason: errCause });

function causeDetail(value: unknown): DetailRecord {
  if (typeof value !== 'object' || value === null) return { type: typeof value };
  const code = 'code' in value && typeof value.code === 'string' ? value.code : undefined;
  const message = value instanceof Error ? value.message : undefined;
  return {
    type: 'rhi-failure',
    ...(code === undefined ? {} : { code }),
    ...(message === undefined ? {} : { message }),
  };
}

const alignedReadbackSize = (queryCount: number) =>
  Math.ceil((queryCount * QUERY_RESULT_BYTES) / QUERY_RESOLVE_ALIGNMENT) * QUERY_RESOLVE_ALIGNMENT;

const readTick = (bytes: ArrayBuffer, index: number) =>
  new DataView(bytes, index * QUERY_RESULT_BYTES, QUERY_RESULT_BYTES)
    .getBigUint64(0, true)
    .toString(10);

const createResourceFailure = (error: unknown, operation: string): GpuPassTimingError =>
  reason(
    'timestamp-readback-failed',
    `${operation} succeeds for the timing slot resource`,
    'wait for a later receipt and inspect the structured timing failure',
    { operation, cause: JSON.stringify(causeDetail(error)) },
  );

function destroySlotResources(
  device: RhiDevice,
  slot: Partial<Pick<Slot, 'resolveBuffer' | 'readbackBuffer' | 'querySet' | 'markerQuerySet'>>,
): void {
  if (slot.resolveBuffer !== undefined) device.destroyBuffer(slot.resolveBuffer);
  if (slot.readbackBuffer !== undefined) device.destroyBuffer(slot.readbackBuffer);
  if (slot.querySet !== undefined) device.destroyQuerySet(slot.querySet);
  if (slot.markerQuerySet !== undefined) device.destroyQuerySet(slot.markerQuerySet);
}

function createSlot(
  device: RhiDevice,
  options: NormalizedGpuPassTimingOptions,
): Result<Slot, GpuPassTimingError> {
  const queryCount = options.maxPassesPerFrame * 2;
  const querySet = device.createQuerySet({ type: 'timestamp', count: queryCount });
  if (!querySet.ok)
    return errReason(
      'timestamp-query-unsupported',
      'the active device creates a timestamp query set',
      'use a backend with timestamp-query support or keep timing disabled',
      { cause: querySet.error.code },
    );
  const owned: { querySet: QuerySet; markerQuerySet?: QuerySet; resolveBuffer?: Buffer } = {
    querySet: querySet.value,
  };
  const fail = (error: unknown, op: string) => {
    destroySlotResources(device, owned);
    return err(createResourceFailure(error, op));
  };
  const markerQuerySet = device.createQuerySet({ type: 'timestamp', count: queryCount });
  if (!markerQuerySet.ok) return fail(markerQuerySet.error, 'copy marker query set creation');
  owned.markerQuerySet = markerQuerySet.value;
  const size = alignedReadbackSize(queryCount) * 2;
  const resolveBuffer = device.createBuffer({
    size,
    usage: GPU_BUFFER_USAGE_QUERY_RESOLVE | GPU_BUFFER_USAGE_COPY_SRC,
  });
  if (!resolveBuffer.ok) return fail(resolveBuffer.error, 'resolve buffer creation');
  owned.resolveBuffer = resolveBuffer.value;
  const readbackBuffer = device.createBuffer({
    size,
    usage: GPU_BUFFER_USAGE_COPY_DST | GPU_BUFFER_USAGE_MAP_READ,
  });
  if (!readbackBuffer.ok) return fail(readbackBuffer.error, 'readback buffer creation');
  const copyBeginningMarkerWrites: CaptureMarkerWrites = {
    querySet: markerQuerySet.value,
    beginningOfPassWriteIndex: 0,
  };
  const copyEndMarkerWrites: CaptureMarkerWrites = {
    querySet: markerQuerySet.value,
    endOfPassWriteIndex: 0,
  };
  const max = options.maxPassesPerFrame;
  return ok({
    queryCount,
    querySet: querySet.value,
    markerQuerySet: markerQuerySet.value,
    lastMarkerTicks: new Array(queryCount),
    resolveBuffer: resolveBuffer.value,
    readbackBuffer: readbackBuffer.value,
    storage: {
      entries: [],
      queryPairs: Array.from({ length: max }, () => ({
        beginningQueryIndex: 0,
        endQueryIndex: 0,
        requiresBeginningMarker: false,
        requiresEndMarker: false,
        needsBeginningMarker: false,
        needsEndMarker: false,
      })),
      entryIndexesByExecutionIndex: new Array<number | undefined>(max).fill(undefined),
      timestampWrites: Array.from({ length: max }, () => ({
        querySet: querySet.value,
        beginningOfPassWriteIndex: 0,
        endOfPassWriteIndex: 1,
      })),
      copyBeginningMarkerWrites,
      copyEndMarkerWrites,
      copyBeginningMarkerDescriptor: { timestampWrites: copyBeginningMarkerWrites },
      copyEndMarkerDescriptor: { timestampWrites: copyEndMarkerWrites },
    },
    state: 'idle',
  });
}

function freezeSnapshot(state: CaptureState): GpuPassTimingFrame {
  const passes = state.entries.map((entry) =>
    isTimingEntry(entry)
      ? { ...entry }
      : unmeasured(
          entry,
          reason(
            'timestamp-write-unavailable',
            'the pass has a reserved timestamp pair',
            'inspect the terminal observation for the readback result',
            { passName: entry.passName },
          ),
        ),
  );
  return freezeGpuPassTimingFrame(
    createGpuPassTimingFrame({
      ...state.identity,
      graphGeneration: state.graphGeneration,
      backendKind: state.backendKind,
      timestampPeriodNanoseconds: state.timestampPeriodNanoseconds,
      passCapacity: state.slot.queryCount / 2,
      passes,
      droppedPassCount: state.droppedPassCount,
    }),
  );
}

function parseFailureWithPass(
  error: GpuPassTimingError,
  identity: GpuPassTimingPassIdentity,
  pair: CaptureQueryPair,
): GpuPassTimingError {
  return {
    ...error,
    detail: {
      ...error.detail,
      passName: identity.passName,
      passKind: identity.passKind,
      executionIndex: identity.executionIndex,
      beginningQueryIndex: pair.beginningQueryIndex,
      endQueryIndex: pair.endQueryIndex,
    },
  };
}

function decodeReadbackEntries(
  state: CaptureState,
  bytes: ArrayBuffer,
  period: number,
): Result<GpuPassTimingEntry[], GpuPassTimingError> {
  const measured: GpuPassTimingEntry[] = [];
  const markerReadOffset = alignedReadbackSize(state.slot.queryCount) / QUERY_RESULT_BYTES;
  for (let index = 0; index < state.entries.length; index += 1) {
    const identity = state.entries[index];
    if (identity === undefined) continue;
    if (isTimingEntry(identity)) {
      measured.push(identity);
      continue;
    }
    const pair = state.queryPairs[index];
    if (pair === undefined) {
      return err(
        reason(
          'timestamp-readback-failed',
          'every measured pass has a reserved query pair',
          'inspect the capture query allocator before consuming timing facts',
          { frameId: state.identity.frameId, passIndex: index },
        ),
      );
    }
    const isCopy = identity.passKind === 'copy';
    const offset = isCopy ? markerReadOffset : 0;
    const beginningTick = readTick(bytes, offset + pair.beginningQueryIndex);
    const endTick = readTick(bytes, offset + pair.endQueryIndex);
    if (isCopy) {
      const prevBegin = state.slot.lastMarkerTicks[pair.beginningQueryIndex];
      const prevEnd = state.slot.lastMarkerTicks[pair.endQueryIndex];
      state.slot.lastMarkerTicks[pair.beginningQueryIndex] = beginningTick;
      state.slot.lastMarkerTicks[pair.endQueryIndex] = endTick;
      if (
        beginningTick === '0' ||
        endTick === '0' ||
        beginningTick === prevBegin ||
        endTick === prevEnd
      ) {
        measured.push(
          unmeasured(
            identity,
            reason(
              'timestamp-write-unavailable',
              'both copy markers contain fresh nonzero timestamp writes',
              'use measured raster/compute pass facts; this adapter did not produce reliable copy markers',
              {
                frameId: state.identity.frameId,
                beginningTick,
                endTick,
                passName: identity.passName,
              },
            ),
          ),
        );
        continue;
      }
    }
    const parsed = parseGpuPassTimingTicks({
      beginningTick,
      endTick,
      timestampPeriodNanoseconds: period,
    });
    if (!parsed.ok) {
      const detailed = parseFailureWithPass(parsed.error, identity, pair);
      if (isCopy) {
        measured.push(unmeasured(identity, detailed));
        continue;
      }
      return err(detailed);
    }
    measured.push({
      ...identity,
      measurementSource: isCopy ? 'copy-boundary-envelope' : 'pass-boundary',
      ...parsed.value,
    });
  }
  return ok(measured);
}

function makeCapture(
  state: CaptureState,
  device: RhiDevice,
  period: number,
  mapReadback: GpuPassTimingSessionOptions['mapReadback'],
  layout: CaptureLayout | undefined,
  publishLayout: (layout: CaptureLayout) => void,
  copyMarker: () => CopyMarkerResources,
): GpuPassTimingCapture {
  const syncTimestampWrites = (index: number): void => {
    const pair = state.queryPairs[index];
    const writes = state.slot.storage.timestampWrites[index];
    if (pair === undefined || writes === undefined) return;
    writes.querySet =
      state.entries[index]?.passKind === 'copy' ? state.slot.markerQuerySet : state.slot.querySet;
    writes.beginningOfPassWriteIndex = pair.beginningQueryIndex;
    writes.endOfPassWriteIndex = pair.endQueryIndex;
  };
  const configureDynamicPair = (index: number): void => {
    const entry = state.entries[index];
    const pair = state.queryPairs[index];
    if (entry === undefined || pair === undefined) return;
    const isCopy = entry.passKind === 'copy';
    pair.beginningQueryIndex = state.nextQueryIndex++;
    pair.endQueryIndex = state.nextQueryIndex++;
    pair.requiresBeginningMarker = isCopy;
    pair.requiresEndMarker = isCopy;
    pair.needsBeginningMarker = isCopy;
    pair.needsEndMarker = isCopy;
    syncTimestampWrites(index);
  };
  const rebuildDynamicLayout = (): void => {
    state.nextQueryIndex = 0;
    for (let i = 0; i < state.entries.length; i += 1) configureDynamicPair(i);
  };
  const pendingEntryIndex = (identity: GpuPassTimingPassIdentity): number | undefined => {
    const index = state.entryIndexesByExecutionIndex[identity.executionIndex];
    const entry = index === undefined ? undefined : state.entries[index];
    return index !== undefined &&
      isGenericEntry(entry) &&
      entry.passName === identity.passName &&
      entry.passKind === identity.passKind &&
      state.terminal === undefined
      ? index
      : undefined;
  };
  const markEntry = (index: number, replacement: GpuPassTimingEntry): void => {
    if (!isGenericEntry(state.entries[index])) return;
    state.timedPassCount -= 1;
    state.entries[index] = replacement;
  };
  const markTimestampWriteFailure = (
    identity: GpuPassTimingPassIdentity,
    phase: 'begin' | 'end',
    cause: unknown,
  ): void => {
    const index = pendingEntryIndex(identity);
    if (index === undefined) return;
    markEntry(
      index,
      unmeasured(identity, {
        ...reason(
          'timestamp-write-unavailable',
          `the ${phase} timestamp write succeeds for the copy pass`,
          'keep this pass unmeasured and inspect a later receipt for timing recovery',
          { passName: identity.passName, phase },
        ),
        cause: causeDetail(cause),
      }),
    );
  };
  const encodeCopyMarker = (
    encoder: RhiCommandEncoder,
    descriptor: ComputePassDescriptor,
  ): void => {
    const resources = copyMarker();
    const marker = encoder.beginComputePass(descriptor);
    try {
      marker.setPipeline(resources.pipeline);
      marker.setBindGroup(0, resources.bindGroup);
      marker.dispatchWorkgroups(1);
    } finally {
      marker.end();
    }
  };
  const recordPass = (identity: GpuPassTimingPassIdentity): TimestampWriteRange | undefined => {
    if (state.terminal !== undefined) return;
    if (state.entries.length >= state.slot.queryCount / 2) {
      state.droppedPassCount += 1;
      return;
    }
    const index = state.entries.length;
    const layoutEntry = state.layoutCandidateValid ? layout?.entries[index] : undefined;
    const reusable =
      layoutEntry !== undefined &&
      layoutEntry.identity.passName === identity.passName &&
      layoutEntry.identity.passKind === identity.passKind &&
      layoutEntry.identity.executionIndex === identity.executionIndex &&
      layoutEntry.identity.viewId === identity.viewId;
    const mismatch = layout !== undefined && state.layoutCandidateValid && !reusable;
    if (mismatch) state.layoutCandidateValid = false;
    const pair = state.queryPairs[index];
    const writes = state.slot.storage.timestampWrites[index];
    if (pair === undefined || writes === undefined) {
      state.droppedPassCount += 1;
      return;
    }
    state.entries.push(reusable ? layoutEntry.identity : { ...identity });
    state.entryIndexesByExecutionIndex[identity.executionIndex] = index;
    if (reusable) {
      pair.beginningQueryIndex = layoutEntry.beginningQueryIndex;
      pair.endQueryIndex = layoutEntry.endQueryIndex;
      pair.requiresBeginningMarker = layoutEntry.requiresBeginningMarker;
      pair.requiresEndMarker = layoutEntry.requiresEndMarker;
      pair.needsBeginningMarker = layoutEntry.requiresBeginningMarker;
      pair.needsEndMarker = layoutEntry.requiresEndMarker;
      syncTimestampWrites(index);
    } else if (mismatch) {
      rebuildDynamicLayout();
    } else {
      configureDynamicPair(index);
    }
    state.timedPassCount += 1;
    return writes;
  };
  const maybePublishLayout = (): void => {
    if (
      (layout !== undefined &&
        layout.graphGeneration === state.graphGeneration &&
        state.layoutCandidateValid &&
        state.entries.length === layout.entries.length) ||
      state.droppedPassCount > 0 ||
      state.entries.length === 0 ||
      state.entries.some((entry) => !isGenericEntry(entry))
    )
      return;
    const entries: CaptureLayoutEntry[] = [];
    for (let i = 0; i < state.entries.length; i += 1) {
      const identity = state.entries[i];
      const pair = state.queryPairs[i];
      if (!isGenericEntry(identity) || pair === undefined) return;
      entries.push(
        Object.freeze({
          identity: Object.freeze({ ...identity }),
          beginningQueryIndex: pair.beginningQueryIndex,
          endQueryIndex: pair.endQueryIndex,
          requiresBeginningMarker: pair.requiresBeginningMarker,
          requiresEndMarker: pair.requiresEndMarker,
        }),
      );
    }
    publishLayout(
      Object.freeze({
        graphGeneration: state.graphGeneration,
        queryCount: state.nextQueryIndex,
        entries: Object.freeze(entries),
      }),
    );
  };
  const hasCopyTiming = (): boolean =>
    state.entries.some((entry) => isGenericEntry(entry) && entry.passKind === 'copy');
  const readbackSize = (): number =>
    (hasCopyTiming() ? alignedReadbackSize(state.slot.queryCount) : 0) +
    state.nextQueryIndex * QUERY_RESULT_BYTES;
  const finishWith = (result: Result<GpuPassTimingFrame, GpuPassTimingError>): void => {
    if (state.terminal === undefined) {
      state.terminal = result;
      state.slot.state = 'terminal';
    }
    state.slot.state = 'idle';
  };
  const readback = async (): Promise<void> => {
    if (state.terminal !== undefined) return;
    const mapped = await sessionMapReadback(state.slot.readbackBuffer, period, mapReadback);
    if (!mapped.ok) {
      if (state.terminal === undefined) finishWith(err(mapped.error));
      return;
    }
    if (state.terminal !== undefined) {
      mapped.value.unmap();
      return;
    }
    const range = mapped.value.getMappedRange(0, readbackSize());
    if (!range.ok) {
      mapped.value.unmap();
      finishWith(err(createResourceFailure(range.error, 'mapped timing range')));
      return;
    }
    const decoded = decodeReadbackEntries(state, range.value, period);
    mapped.value.unmap();
    if (!decoded.ok) {
      finishWith(err(decoded.error));
      return;
    }
    state.entries.splice(0, state.entries.length, ...decoded.value);
    finishWith(ok(freezeSnapshot(state)));
  };
  const encodeCopyBoundary = (
    identity: GpuPassTimingPassIdentity,
    encoder: RhiCommandEncoder,
    phase: 'begin' | 'end',
  ): void => {
    const index = pendingEntryIndex(identity);
    const entry = index === undefined ? undefined : state.entries[index];
    const pair = index === undefined ? undefined : state.queryPairs[index];
    if (
      pair === undefined ||
      !isGenericEntry(entry) ||
      (phase === 'end' && entry.passKind !== 'copy') ||
      !(phase === 'begin' ? pair.needsBeginningMarker : pair.needsEndMarker)
    )
      return;
    try {
      const storage = state.slot.storage;
      if (phase === 'begin') {
        storage.copyBeginningMarkerWrites.beginningOfPassWriteIndex = pair.beginningQueryIndex;
        encodeCopyMarker(encoder, storage.copyBeginningMarkerDescriptor);
        pair.needsBeginningMarker = false;
      } else {
        storage.copyEndMarkerWrites.endOfPassWriteIndex = pair.endQueryIndex;
        encodeCopyMarker(encoder, storage.copyEndMarkerDescriptor);
        pair.needsEndMarker = false;
      }
    } catch (cause) {
      markTimestampWriteFailure(phase === 'end' ? entry : identity, phase, cause);
    }
  };
  return {
    frameId: state.identity.frameId,
    get nextExecutionIndex() {
      return state.entries.length + state.droppedPassCount;
    },
    recordPass,
    markOwnerConflict: (identity) => {
      const index = pendingEntryIndex(identity);
      if (index === undefined) return;
      markEntry(
        index,
        unmeasured(
          identity,
          reason(
            'timestamp-owner-conflict',
            'the pass already has producer-owned timestamp writes',
            'keep the producer timestamps and report this pass without generic timing',
            { passName: identity.passName },
          ),
        ),
      );
    },
    markTimestampWriteFailure,
    copyBoundaryBefore: (identity, encoder) => encodeCopyBoundary(identity, encoder, 'begin'),
    copyBoundaryAfter: (identity, encoder) => encodeCopyBoundary(identity, encoder, 'end'),
    timestampWrites: (identity) => {
      const index = pendingEntryIndex(identity);
      const pair = index === undefined ? undefined : state.queryPairs[index];
      const writes = index === undefined ? undefined : state.slot.storage.timestampWrites[index];
      if (pair === undefined || writes === undefined) return undefined;
      writes.beginningOfPassWriteIndex = pair.beginningQueryIndex;
      writes.endOfPassWriteIndex = pair.endQueryIndex;
      return writes;
    },
    encodeTail: (encoder, graphGeneration) => {
      if (
        graphGeneration !== undefined &&
        state.submitted === undefined &&
        state.terminal === undefined
      )
        state.graphGeneration = graphGeneration;
      if (state.terminal !== undefined) {
        return state.terminal.ok
          ? disposedErr(
              state.identity.frameId,
              'the timing capture is still encoding',
              'encode timing before terminalizing the capture',
            )
          : err(state.terminal.error);
      }
      if (
        layout !== undefined &&
        state.layoutCandidateValid &&
        state.entries.length !== layout.entries.length
      ) {
        state.layoutCandidateValid = false;
        rebuildDynamicLayout();
      }
      maybePublishLayout();
      if (state.timedPassCount <= 0) return ok(undefined);
      try {
        const resolved = encoder.resolveQuerySet(
          state.slot.querySet,
          0,
          state.nextQueryIndex,
          state.slot.resolveBuffer,
          0,
        );
        if (!resolved.ok)
          return errReason(
            'timestamp-resolve-failed',
            'the used timestamp range resolves into the resolve buffer',
            'inspect the RHI cause and wait for a later receipt',
            { cause: resolved.error.code },
          );
        if (hasCopyTiming()) {
          const markerResolved = encoder.resolveQuerySet(
            state.slot.markerQuerySet,
            0,
            state.nextQueryIndex,
            state.slot.resolveBuffer,
            alignedReadbackSize(state.slot.queryCount),
          );
          if (!markerResolved.ok)
            return err(createResourceFailure(markerResolved.error, 'copy marker resolve'));
        }
        encoder.copyBufferToBuffer(
          state.slot.resolveBuffer,
          0,
          state.slot.readbackBuffer,
          0,
          readbackSize(),
        );
        return ok(undefined);
      } catch (error) {
        return err(createResourceFailure(error, 'timing resolve/copy'));
      }
    },
    markSubmitted: (completion) => {
      if (state.terminal !== undefined || state.submitted !== undefined) return;
      if (state.timedPassCount <= 0) {
        finishWith(ok(freezeSnapshot(state)));
        return;
      }
      state.slot.state = 'submitted';
      state.submitted = (completion ?? device.queue.onSubmittedWorkDone())
        .then(readback)
        .catch((error) => finishWith(err(createResourceFailure(error, 'queue completion'))));
    },
    snapshot: () => (state.terminal?.ok === true ? state.terminal.value : freezeSnapshot(state)),
    observe: async () => {
      if (state.submitted !== undefined) await state.submitted;
      return (
        state.terminal ??
        disposedErr(
          state.identity.frameId,
          'the timing capture reaches a terminal state before observation',
          'submit the frame or abort the capture before observing it',
        )
      );
    },
    abort: (cause) =>
      finishWith(
        errReason(
          'timestamp-readback-failed',
          'an aborted timing capture is terminal without GPU readback',
          'ignore the failed timing receipt and continue rendering',
          { frameId: state.identity.frameId, cause: cause?.code ?? 'aborted' },
        ),
      ),
  };
}

async function sessionMapReadback(
  buffer: Buffer,
  period: number,
  override: GpuPassTimingSessionOptions['mapReadback'],
): Promise<Result<MappedBuffer, GpuPassTimingError>> {
  try {
    const mapped = await (override === undefined
      ? buffer.mapAsync(GPU_MAP_MODE_READ)
      : override(buffer));
    return mapped.ok
      ? ok(mapped.value)
      : err(
          reason(
            'timestamp-readback-failed',
            'the resolved timing buffer maps for read access',
            'inspect the RHI map error and wait for a later receipt',
            { ...causeDetail(mapped.error), timestampPeriodNanoseconds: period },
          ),
        );
  } catch (error) {
    return err(createResourceFailure(error, 'timing readback map'));
  }
}

function createCopyMarkerResources(
  device: RhiDevice,
  factory: PipelineBuilderShaderModuleFactory | undefined,
): CopyMarkerResources {
  if (factory === undefined) {
    throw RhiError.unavailable(
      'a shader module factory for copy timing markers',
      'assemble the timing session with the active device shader module factory',
    );
  }
  const module = unwrapRhi(
    factory.createShaderModule({
      code: `@group(0) @binding(0) var<storage, read_write> serial: atomic<u32>;
@compute @workgroup_size(1) fn copy_timing_marker() { atomicAdd(&serial, 1u); }`,
      label: 'gpu-pass-timing-copy-marker',
    }),
  );
  const bindings = createBglOrThrow(device, {
    entries: [bglBuf(0, STAGE_C, 'storage', undefined, 4)],
  });
  const layout = createLayoutOrThrow(device, 'gpu-pass-timing-copy-marker', [bindings]);
  const pipeline = unwrapRhi(
    device.createComputePipeline({
      label: 'gpu-pass-timing-copy-marker',
      layout,
      compute: { module, entryPoint: 'copy_timing_marker' },
    }),
  );
  const buffer = unwrapRhi(device.createBuffer({ size: 4, usage: 0x80 }));
  const bindGroup = device.createBindGroup({ layout: bindings, entries: [bgBuf(0, buffer, 0, 4)] });
  if (!bindGroup.ok) {
    device.destroyBuffer(buffer);
    throw bindGroup.error;
  }
  return { pipeline, bindGroup: bindGroup.value, buffer };
}

export function createGpuPassTimingSession(
  device: RhiDevice,
  options: GpuPassTimingOptions = {},
  sessionOptions: GpuPassTimingSessionOptions = {},
): Result<GpuPassTimingSession, GpuPassTimingError> {
  const normalized = normalizeGpuPassTimingOptions(options);
  if (!normalized.ok) return normalized;
  const period = device.caps.timestampPeriodNanoseconds;
  if (!device.caps.timestampQuery || period === null || !Number.isFinite(period) || period <= 0) {
    return err(
      reason(
        'timestamp-period-unavailable',
        'timestamp-query capability and a positive finite timestamp period are available',
        'use a backend with timestamp-query support and a trustworthy period',
        { timestampQuery: device.caps.timestampQuery, timestampPeriodNanoseconds: period },
      ),
    );
  }
  const slots: Slot[] = [];
  for (let i = 0; i < normalized.value.maxFramesInFlight; i += 1) {
    const slot = createSlot(device, normalized.value);
    if (!slot.ok) {
      for (const created of slots) destroySlotResources(device, created);
      return slot;
    }
    slots.push(slot.value);
  }
  let disposed = false;
  let skippedFrames = 0;
  let markerResources: CopyMarkerResources | undefined;
  let cachedLayout: CaptureLayout | undefined;
  const copyMarker = () =>
    (markerResources ??= createCopyMarkerResources(device, sessionOptions.shaderModuleFactory));
  const publishLayout = (next: CaptureLayout): void => {
    cachedLayout = next;
  };
  return ok({
    options: normalized.value,
    beginFrame: (identity) => {
      if (disposed)
        return disposedErr(
          identity.frameId,
          'the timing session is active',
          'create a new session after renderer recovery or disposal',
        );
      const slot = slots.find((candidate) => candidate.state === 'idle');
      if (slot === undefined) {
        skippedFrames += 1;
        return errReason(
          'timing-in-flight-exhausted',
          'a bounded timing slot is idle',
          'increase maxFramesInFlight or reduce the capture rate',
          { maxFramesInFlight: normalized.value.maxFramesInFlight, skippedFrames },
        );
      }
      slot.state = 'encoding';
      slot.storage.entries.length = 0;
      slot.storage.entryIndexesByExecutionIndex.fill(undefined);
      const layout =
        cachedLayout?.graphGeneration === identity.graphGeneration ? cachedLayout : undefined;
      const state: CaptureState = {
        identity,
        graphGeneration: identity.graphGeneration,
        backendKind: device.caps.backendKind,
        timestampPeriodNanoseconds: period,
        slot,
        entries: slot.storage.entries,
        queryPairs: slot.storage.queryPairs,
        entryIndexesByExecutionIndex: slot.storage.entryIndexesByExecutionIndex,
        layout,
        layoutCandidateValid: true,
        nextQueryIndex: layout?.queryCount ?? 0,
        droppedPassCount: 0,
        timedPassCount: 0,
        terminal: undefined,
        submitted: undefined,
      };
      slot.capture = state;
      return ok(
        makeCapture(
          state,
          device,
          period,
          sessionOptions.mapReadback,
          layout,
          publishLayout,
          copyMarker,
        ),
      );
    },
    dispose: () => {
      if (disposed) return;
      disposed = true;
      if (markerResources !== undefined) device.destroyBuffer(markerResources.buffer);
      markerResources = undefined;
      for (const slot of slots) {
        if (slot.capture !== undefined && slot.capture.terminal === undefined)
          slot.capture.terminal = disposedErr(
            slot.capture.identity.frameId,
            'the timing session is active while resources are disposed',
            'create a new session after renderer recovery or disposal',
          );
        destroySlotResources(device, slot);
        slot.state = 'terminal';
      }
    },
  });
}
