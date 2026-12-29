// @forgeax/engine-rhi-debug/src/recorder/core -- recorder state and event ownership.

/// <reference types="@webgpu/types" />

import type { Result } from '@forgeax/engine-types';
import type { RecordedDeviceCapabilities } from '../capabilities';
import { type CaptureFailureDetail, createRhiDebugError, type RhiDebugError } from '../errors';
import { textureReadbackLayout } from '../internal/texture-copy-layout';
import { digestBytes } from '../protocol/codec';
import type { RecordableGPUDevice } from '../ray-query';
import { computeTextureLayout, projectTextureExtent, textureBlockLayout } from '../texel-layout';
import type {
  HandleId,
  RecordedBlasBuild,
  RecordedTlasBuild,
  RhiCallEvent,
  RhiCapsRecorded,
} from '../types';
import type { RecorderBootstrap } from './bootstrap';

const SNAPSHOT_TIMEOUT_MS = 30_000;

export const PER_EVENT_OVERHEAD = 192 as const;

const BUFFER_USAGE_COPY_SRC = 0x04;
const BUFFER_USAGE_MAP_READ = 0x01;
const BUFFER_USAGE_MAP_WRITE = 0x02;
const TEXTURE_USAGE_COPY_SRC = 0x01;
const TEXTURE_USAGE_COPY_DST = 0x02;
const TEXTURE_USAGE_BINDING = 0x04;

export const SNAPSHOT_RESOURCE_BATCH_SIZE = 128;
export const SNAPSHOT_STAGING_BYTES = 32 * 1024 * 1024;

export interface SnapshotResourceDescriptor {
  readonly kind: 'buffer' | 'texture';
  readonly size?: number | GPUExtent3DStrict;
  readonly format?: GPUTextureFormat;
  readonly sampleCount?: number;
  readonly mipLevelCount?: number;
  readonly dimension?: GPUTextureDimension;
  readonly textureBindingViewDimension?: GPUTextureViewDimension;
  readonly usage: number;
}

export function snapshotResourceBytes(entry: SnapshotResourceDescriptor) {
  if (entry.kind === 'buffer') {
    const bytes = isMappableBuffer(entry.usage)
      ? 0
      : typeof entry.size === 'number'
        ? entry.size
        : 0;
    return { payload: bytes, staging: bytes };
  }
  if (!isSnapshottableTexture(entry.format, entry.size, entry.sampleCount)) {
    return { payload: 0, staging: 0 };
  }
  const extent = projectTextureExtent(entry.size);
  if (extent === undefined) return { payload: 0, staging: 0 };
  const { width, height, layerCount } = extent;
  const layout = computeTextureLayout(
    entry.format,
    width,
    height,
    layerCount,
    entry.mipLevelCount ?? 1,
    entry.dimension,
  );
  if (layout === undefined) return { payload: 0, staging: 0 };
  if (entry.format === 'depth32float') {
    return {
      payload: layout.totalBytes,
      staging: layout.slices.reduce(
        (peak, slice) =>
          Math.max(
            peak,
            textureReadbackLayout(slice.width, slice.height, {
              blockWidth: 1,
              blockHeight: 1,
              bytesPerBlock: 4,
            }).byteLength,
          ),
        0,
      ),
    };
  }
  const staging = layout.slices.reduce(
    (bytes, slice) => bytes + textureReadbackLayout(slice.width, slice.height, layout).byteLength,
    0,
  );
  return { payload: layout.totalBytes, staging };
}

function isDepthOrStencilFormat(format: GPUTextureFormat | undefined): boolean {
  return format !== undefined && (format.startsWith('depth') || format.startsWith('stencil'));
}

function isSnapshottableTexture(
  format: GPUTextureFormat | undefined,
  size: number | GPUExtent3DStrict | undefined,
  sampleCount?: number,
): boolean {
  if (isDepthOrStencilFormat(format) && format !== 'depth32float') return false;
  if (sampleCount !== undefined && sampleCount > 1) return false;
  if (textureBlockLayout(format) === undefined) return false;
  return projectTextureExtent(size) !== undefined;
}

function promoteBufferUsage(usage: number): number {
  if ((usage & (BUFFER_USAGE_MAP_READ | BUFFER_USAGE_MAP_WRITE)) !== 0) return usage;
  return usage | BUFFER_USAGE_COPY_SRC;
}

function isMappableBuffer(usage: number): boolean {
  return (usage & (BUFFER_USAGE_MAP_READ | BUFFER_USAGE_MAP_WRITE)) !== 0;
}

enum RecorderState {
  Idle = 'idle',
  Armed = 'armed',
  Snapshotting = 'snapshotting',
  Recording = 'recording',
  Error = 'error',
}

/** @internal */
let _nextHandleId = 0;

function allocHandleId(kind: string): HandleId {
  return `${kind}:${++_nextHandleId}`;
}

function storeOwnedBlob(state: RecorderInternal, data: ArrayBuffer): string {
  const hash = digestBytes(new Uint8Array(data));
  if (!state.blobPool.has(hash)) {
    state.blobPool.set(hash, data);
  }
  return hash;
}

function snapshotStageOf(error: RhiDebugError): 'copy' | 'map' | 'store' {
  const d = error.detail;
  if ('phase' in d && d.phase !== undefined) return d.phase;
  return 'copy';
}

type SnapshotProgress = {
  readonly startedAt: number;
  readonly stage: NonNullable<CaptureFailureDetail['progress']>['snapshotStage'];
  readonly totalResources: number;
  readonly completedResources: number;
  readonly skippedResources: number;
  readonly currentHandleId: string | null;
  readonly currentKind: 'buffer' | 'texture' | null;
  readonly currentSizeBytes: number | null;
};

export interface RegisteredHandleEntry {
  readonly handleId: HandleId;
  readonly kind: string;
  readonly device?: GPUDevice;
}

interface RecorderInternal {
  state: RecorderState;
  requestedFrames: number;
  recordedFrames: number;
  events: RhiCallEvent[];
  blobPool: Map<string, ArrayBuffer>;
  handleMap: WeakMap<object, RegisteredHandleEntry>;
  textureViewHandleMap: WeakMap<GPUTextureView, HandleId>;
  swapchainTextures: WeakSet<object>;
  deferredSwapchainViews: WeakMap<
    object,
    { readonly texture: GPUTexture; readonly desc: GPUTextureViewDescriptor | undefined }
  >;
  ensureSwapchainViewHandle: (view: object) => HandleId | undefined;
  externalTextures: WeakSet<object>;
  pendingExternalBindings: WeakMap<
    object,
    { readonly event: RhiCallEvent; readonly index: number }[]
  >;
  bootstrapCreates: RecorderBootstrap;
  snapshotSeededHandles: Set<HandleId>;
  omittedSeeds: Set<HandleId>;
  snapshotGeneration: number;
  snapshotProgress: SnapshotProgress | undefined;
  descriptorTable: Map<
    HandleId,
    SnapshotResourceDescriptor & { readonly resource: GPUBuffer | GPUTexture }
  >;
  tinyTextureShadow: Map<HandleId, Uint8Array>;
  /** @internal */
  /** @internal */
  _insideRecorder: number;
  frameIdx: number;
  bootstrap: boolean;
  recordedCaps: RhiCapsRecorded | undefined;
  deviceCapabilities: RecordedDeviceCapabilities | undefined;
  canvasConfiguration: Pick<RhiCapsRecorded, 'canvasFormat' | 'canvasColorSpace'> | undefined;
  valid: boolean;
  capturedDevice: RecordableGPUDevice | undefined;
  frameEndReleases: (() => void)[];
  deferredAccelerationStructureBuilds: {
    readonly blas: readonly RecordedBlasBuild[];
    readonly tlas: readonly RecordedTlasBuild[];
  }[];
}

function snapshotProgressDetail(
  progress: SnapshotProgress | undefined,
): NonNullable<CaptureFailureDetail['progress']> {
  const current = progress ?? {
    startedAt: Date.now(),
    stage: 'queue-drain' as const,
    totalResources: 0,
    completedResources: 0,
    skippedResources: 0,
    currentHandleId: null,
    currentKind: null,
    currentSizeBytes: null,
  };
  return {
    snapshotStage: current.stage,
    totalResources: current.totalResources,
    completedResources: current.completedResources,
    skippedResources: current.skippedResources,
    currentHandleId: current.currentHandleId,
    currentKind: current.currentKind,
    currentSizeBytes: current.currentSizeBytes,
    elapsedMs: Math.max(0, Date.now() - current.startedAt),
  };
}

function snapshotTimeoutDetail(
  progress: SnapshotProgress | undefined,
  timeoutMs: number,
): import('../errors').CaptureTimeoutDetail {
  return {
    stage: 'snapshot',
    cause:
      progress?.stage === 'resource-hash'
        ? 'resource SHA-256 did not complete before the bounded snapshot timeout'
        : 'GPU readback did not complete before the bounded snapshot timeout',
    timeoutMs,
    progress: snapshotProgressDetail(progress),
  };
}

function isRecordingActive(s: RecorderInternal): boolean {
  return s.state === RecorderState.Armed || s.state === RecorderState.Recording;
}

function retainsCaptureBootstrap(s: RecorderInternal): boolean {
  return isRecordingActive(s) || s.state === RecorderState.Snapshotting;
}

// Suppress only the synchronous calls issued by the recorder. A pending GPU drain or
// map must not prevent the application from registering resources for the next frame.
function runInside<T>(s: RecorderInternal, fn: () => T): T {
  s._insideRecorder += 1;
  try {
    return fn();
  } finally {
    s._insideRecorder -= 1;
  }
}

function shouldRecord(s: RecorderInternal): boolean {
  return s._insideRecorder === 0 && isRecordingActive(s);
}

function pushEvent(s: RecorderInternal, event: RhiCallEvent): void {
  if (!shouldRecord(s)) return;
  s.bootstrapCreates.retainEvent(event);
  s.events.push(event);
}

function pushSnapshotEvent(s: RecorderInternal, event: RhiCallEvent): void {
  if (!isRecordingActive(s) && s.state !== RecorderState.Snapshotting) {
    return;
  }
  s.bootstrapCreates.retainEvent(event);
  s.events.push(event);
}

function invalidateTinyTextureShadow(s: RecorderInternal, texture: object): void {
  const handleId = s.handleMap.get(texture)?.handleId;
  if (handleId !== undefined) s.tinyTextureShadow.delete(handleId);
}

function registerHandle(
  s: RecorderInternal,
  handle: object,
  kind: string,
  createEvent?: RhiCallEvent,
  device?: GPUDevice,
): HandleId {
  const hId = allocHandleId(kind);
  s.handleMap.set(handle, { handleId: hId, kind, ...(device === undefined ? {} : { device }) });
  s.bootstrapCreates.register(hId, handle);
  if (createEvent !== undefined) {
    if ('handleId' in createEvent) Object.assign(createEvent, { handleId: hId });
    s.bootstrapCreates.set(hId, createEvent);
  }
  return hId;
}

function ensureTextureCreateEvent(
  s: RecorderInternal,
  texture: object,
  textureId: HandleId,
  viewFormat?: GPUTextureFormat,
): RhiDebugError | undefined {
  const existing = s.bootstrapCreates.get(textureId);
  if (existing !== undefined) {
    if (
      viewFormat !== undefined &&
      existing.kind === 'createTexture' &&
      existing.origin === 'swapchain'
    ) {
      addSwapchainViewFormat(existing, viewFormat);
    }
    return undefined;
  }

  const raw = texture as Record<string, unknown>;
  const width = raw.width as number | undefined;
  const height = raw.height as number | undefined;
  const depthOrArrayLayers = (raw.depthOrArrayLayers as number | undefined) ?? 1;
  const format = raw.format as string | undefined;
  const rawUsage = raw.usage as number | undefined;

  if (
    width === undefined ||
    height === undefined ||
    format === undefined ||
    rawUsage === undefined
  ) {
    return createRhiDebugError('tape-invalid', {
      stage: 'validate',
      cause: `swapchain texture '${textureId}' has unreadable dimensions (width=${width}, height=${height}, format=${format}, usage=${rawUsage})`,
      handleId: textureId,
      eventIndex: -1,
    });
  }

  const event: RhiCallEvent = {
    kind: 'createTexture',
    handleId: textureId,
    origin: 'swapchain',
    desc: {
      size: { width, height, depthOrArrayLayers },
      format: format as GPUTextureFormat,
      usage: (rawUsage | TEXTURE_USAGE_COPY_SRC | TEXTURE_USAGE_COPY_DST) as GPUTextureUsageFlags,
      ...(viewFormat === undefined ? {} : { viewFormats: [viewFormat] }),
    },
  };
  s.bootstrapCreates.set(textureId, event);
  pushEvent(s, event);
  return undefined;
}

function addSwapchainViewFormat(
  texture: Extract<RhiCallEvent, { kind: 'createTexture' }>,
  viewFormat: GPUTextureFormat,
): void {
  if (texture.desc.format === viewFormat || texture.origin !== 'swapchain') return;
  const viewFormats = new Set(texture.desc.viewFormats ?? []);
  viewFormats.add(viewFormat);
  (texture as { desc: typeof texture.desc }).desc = {
    ...texture.desc,
    viewFormats: [...viewFormats],
  };
}

function getHandleId(s: RecorderInternal, handle: object, kind: string): HandleId {
  const id = s.handleMap.get(handle)?.handleId;
  if (id !== undefined) return id;
  const newId = registerHandle(s, handle, kind);
  if (kind === 'texture') ensureTextureCreateEvent(s, handle, newId);
  return newId;
}

export interface RecordedFrame {
  readonly bootstrapCreates: Pick<RecorderBootstrap, 'get'>;
  readonly omittedSeeds: ReadonlySet<HandleId>;
  readonly blobPool: ReadonlyMap<string, ArrayBuffer>;
  readonly prefix: readonly RhiCallEvent[];
  readonly events: readonly RhiCallEvent[];
  readonly caps: RhiCapsRecorded;
}

export interface DebugGpuRecorder {
  readonly device: RecordableGPUDevice;
  lookupPipeline(device: GPUDevice, pipeline: object): HandleId | undefined;
  arm(frames: number): Result<void, RhiDebugError>;
  onFrameEnd(): void;
  readFrame(): RecordedFrame | RhiDebugError | undefined;
  getState(): string;
  getEvents(): readonly RhiCallEvent[];
  getBlobPool(): ReadonlyMap<string, ArrayBuffer>;
  transitionToError(): void;
  disposeError(): void;
  releaseTape(): void;
  snapshotResource(
    handleId: HandleId,
  ): Promise<Result<{ handleId: HandleId; dataHash: string }, RhiDebugError>>;
  snapshotAllLiveResources(
    timeoutMs?: number,
    maxResourceBytes?: number,
  ): Promise<Result<void, RhiDebugError>>;
  recordCanvasConfiguration(
    configuration: Pick<RhiCapsRecorded, 'canvasFormat' | 'canvasColorSpace'>,
  ): void;
  resetForDeviceLoss(): void;
  valid(): boolean;
  bootstrapCreatesSize(): number;
  bootstrapEvents(): readonly RhiCallEvent[];
  descriptorTable(): ReadonlyMap<
    HandleId,
    SnapshotResourceDescriptor & { readonly resource: GPUBuffer | GPUTexture }
  >;
  pushExternalEvent(event: RhiCallEvent): void;
  pushExternalCreateEvent(resource: object, prefix: string, event: RhiCallEvent): HandleId;
  unhook(): void;
}

export type { RecorderInternal, SnapshotProgress };
export {
  addSwapchainViewFormat,
  allocHandleId,
  ensureTextureCreateEvent,
  getHandleId,
  invalidateTinyTextureShadow,
  isDepthOrStencilFormat,
  isMappableBuffer,
  isRecordingActive,
  isSnapshottableTexture,
  promoteBufferUsage,
  pushEvent,
  pushSnapshotEvent,
  RecorderState,
  registerHandle,
  retainsCaptureBootstrap,
  runInside,
  SNAPSHOT_TIMEOUT_MS,
  shouldRecord,
  snapshotProgressDetail,
  snapshotStageOf,
  snapshotTimeoutDetail,
  storeOwnedBlob,
  TEXTURE_USAGE_BINDING,
  TEXTURE_USAGE_COPY_DST,
  TEXTURE_USAGE_COPY_SRC,
};
