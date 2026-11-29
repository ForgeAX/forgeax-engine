import type { Buffer, RhiCommandEncoder, RhiDevice } from '@forgeax/engine-rhi';
import { textureFormatBlock } from '@forgeax/engine-types';
import { uuidv7 } from 'uuidv7';
import { CUBE_CAMERA_FACE_ORDER } from '../components/cube-camera';
import type { RenderError } from '../errors/render';
import {
  RenderTargetCapabilityMissingError,
  RenderTargetDescriptorInvalidError,
  RenderTargetLayerInvalidError,
  RenderTargetOperationFailedError,
  RenderTargetStateInvalidError,
} from '../errors/render';
import { GPU_BUFFER_USAGE_COPY_DST, GPU_BUFFER_USAGE_MAP_READ } from '../gpu-usage';
import type { Renderer, RenderResult } from '../render-contract';
import {
  admitRenderTargetDescriptor,
  type FramebufferSnapshotData,
  type FramebufferSnapshotRequest,
  type FramebufferSnapshotTicket,
  type RenderTarget,
  type RenderTargetAdmissionLimits,
  type RenderTargetDescriptor,
  type RenderTargetReadbackData,
  type RenderTargetReadbackRequest,
  type RenderTargetReadbackTicket,
  type RenderTargetTextureSource,
  type RenderTargetTextureSourceOptions,
  renderTargetLayerCount,
  renderTargetMipCount,
  resolveRenderTargetMipExtent,
} from '../targets/contracts';
import {
  createFramebufferSnapshotQueue,
  type FramebufferSnapshotSource,
} from '../targets/framebuffer-snapshot';
import {
  createRenderTargetMaterialSource,
  type RenderTargetMaterialSourceBinding,
  resolveRenderTargetMaterialSource,
  retireRenderTargetMaterialSources,
} from '../targets/material-source';
import { createRenderTargetOwner, type RenderTargetOwner } from '../targets/owner';
import {
  createRenderTargetPhysical,
  destroyRenderTargetPhysical,
  type RenderTargetPhysical,
  retireRenderTargetPhysical,
} from '../targets/physical';
import {
  bindRenderTargetReadbackTicket,
  completeRenderTargetReadback,
  createRenderTargetReadbackTicket,
  type RenderTargetReadbackTicket as InternalReadbackTicket,
  type RenderTargetReadbackReceipt,
} from '../targets/readback';

interface RenderTargetHostOptions {
  readonly onError?: (error: RenderError) => void;
  readonly rendererId?: symbol;
  readonly initialGeneration?: number;
  readonly getGeneration?: () => number;
  readonly limits?: RenderTargetAdmissionLimits;
  readonly getDevice?: () => RhiDevice;
  /**
   * Renderer-owned candidate publication gate. Progressive cube capture keeps
   * a target candidate across face submissions and returns true only after the
   * capture scheduler has committed all faces for the matching fence.
   */
  readonly canPromoteTarget?: (target: RenderTarget) => boolean;
}

const DEFAULT_LIMITS: RenderTargetAdmissionLimits = {
  maxTextureDimension2D: 8192,
  maxTextureDimension3D: 2048,
  maxTextureArrayLayers: 256,
  maxBytesPerTarget: 256 * 1024 * 1024,
  renderableFormats: [
    'rgba16float',
    'rgba8unorm',
    'rgba8unorm-srgb',
    'r8unorm',
    'rg8unorm',
    'r16float',
    'rg16float',
    'r32float',
    'rg32float',
    'rgba32float',
  ],
  sampleCounts: [1, 4],
  depthFormats: ['depth24plus-stencil8', 'depth32float'],
};

/** One encoded write to a physical cube face, array layer, or 3D slice. */
export interface RenderTargetPhysicalWrite {
  readonly target: RenderTarget;
  readonly physical: RenderTargetPhysical;
  readonly layer: number;
  readonly mipLevel?: number;
}

interface ReadbackRecord {
  readonly target: RenderTarget;
  readonly ticket: InternalReadbackTicket;
  readonly format: RenderTargetDescriptor['format'];
  allocation?: { readonly device: RhiDevice; readonly buffer: Buffer };
  finishMapping?: (result: RenderResult<Uint8Array, RenderError>) => void;
  invalidated?: RenderTargetStateInvalidError;
  state:
    | { readonly kind: 'pending' | 'encoded' | 'submitted' }
    | { readonly kind: 'failed'; readonly error: RenderError };
}

type TargetObservationInvalidation = 'destroyed' | 'generation-mismatch';

function readbackInvalidated(
  reason: TargetObservationInvalidation,
  generation: number,
): RenderTargetStateInvalidError {
  return new RenderTargetStateInvalidError({
    operation: 'readback',
    reason,
    state: reason === 'destroyed' ? 'destroyed' : 'rebuilding',
    generation,
  });
}

function readbackCopyFailed(generation: number, cause: unknown): RenderTargetOperationFailedError {
  return new RenderTargetOperationFailedError({
    operation: 'readback',
    stage: 'copy',
    generation,
    cause,
    recovery: 'retry',
  });
}

async function copyReadbackBytes(
  record: ReadbackRecord,
): Promise<RenderResult<Uint8Array, RenderError>> {
  const buffer = record.allocation?.buffer;
  if (buffer === undefined || typeof buffer.mapAsync !== 'function') {
    return { ok: true, value: new Uint8Array(record.ticket.byteLength) };
  }
  const generation = record.ticket.deviceGeneration;
  if (record.finishMapping !== undefined) {
    return {
      ok: false,
      error: readbackCopyFailed(generation, 'ticket is already being observed'),
    };
  }
  const result = await new Promise<RenderResult<Uint8Array, RenderError>>((resolve) => {
    record.finishMapping = resolve;
    const map = async (): Promise<void> => {
      const mapped = await buffer.mapAsync(1);
      if (!mapped.ok) {
        if (record.finishMapping === resolve)
          resolve({ ok: false, error: readbackCopyFailed(generation, mapped.error) });
        return;
      }
      try {
        // A notification from a retired device can arrive after logical cancellation.
        if (record.finishMapping !== resolve) return;
        const range = mapped.value.getMappedRange();
        resolve(
          range.ok
            ? { ok: true, value: new Uint8Array(range.value.slice(0)) }
            : { ok: false, error: readbackCopyFailed(generation, range.error) },
        );
      } finally {
        if (mapped.value.mapState === 'mapped') mapped.value.unmap();
      }
    };
    void map().catch((cause: unknown) => {
      if (record.finishMapping === resolve)
        resolve({ ok: false, error: readbackCopyFailed(generation, cause) });
    });
  });
  if (!result.ok) delete record.finishMapping;
  return record.invalidated === undefined ? result : { ok: false, error: record.invalidated };
}

/** A ticket keeps the format and footprint it requested, including across resize. */
function readbackMatchesPhysical(record: ReadbackRecord, physical: RenderTargetPhysical): boolean {
  const ticket = record.ticket,
    descriptor = physical.descriptor;
  if (
    physical.generation !== ticket.deviceGeneration ||
    descriptor.format !== record.format ||
    ticket.mipLevel >= renderTargetMipCount(descriptor) ||
    (ticket.layer ?? 0) >= renderTargetLayerCount(descriptor)
  )
    return false;
  const extent = resolveRenderTargetMipExtent(descriptor, ticket.mipLevel);
  return extent.width === ticket.width && extent.height === ticket.height;
}

export interface RenderTargetHost
  extends Pick<
    Renderer,
    | 'createRenderTarget'
    | 'resizeRenderTarget'
    | 'createRenderTargetTextureSource'
    | 'requestTargetReadback'
    | 'requestFramebufferSnapshot'
    | 'destroyRenderTarget'
  > {
  /** The logical owner for every target lifecycle operation. */
  readonly owner: 'renderer';
  /** The current raw cube, matched either by six submitted faces or by GPU completion. */
  environmentTarget(
    target: RenderTarget,
    faces?: readonly RenderTargetReadbackReceipt[],
  ): { physical: RenderTargetPhysical; revision: number } | undefined;
  /** Logical descriptions for the source publication boundary; no physical state escapes. */
  descriptions(): readonly {
    readonly target: RenderTarget;
    readonly descriptor: RenderTargetDescriptor;
  }[];
  /** @internal Resolve a source for the existing material projection path. */
  resolveRenderTargetTextureSource(
    source: RenderTargetTextureSource,
  ): RenderTargetMaterialSourceBinding | undefined;
  observeTargetReadbacks(
    receipt: RenderTargetReadbackReceipt,
    tickets: readonly RenderTargetReadbackTicket[],
  ): Promise<RenderResult<readonly RenderTargetReadbackData[], RenderError>>;
  observeFramebufferSnapshots(
    receipt: RenderTargetReadbackReceipt,
    tickets: readonly FramebufferSnapshotTicket[],
  ): Promise<RenderResult<readonly FramebufferSnapshotData[], RenderError>>;
  /** Settle observations of the active device without revoking logical targets. */
  onDeviceLost(): void;
  /** @internal Copy pending snapshot regions from a final linear-HDR scene color. */
  encodeFramebufferSnapshots(encoder: RhiCommandEncoder, source: FramebufferSnapshotSource): void;
  /** @internal Physical target used by the active Standard frame. */
  getPhysicalTarget(target: RenderTarget): RenderTargetPhysical | undefined;
  /** @internal A target write was accepted by the frame's sole queue submission. */
  markTargetSubmitted(target: RenderTarget, physical: RenderTargetPhysical): void;
  /** Stage the exact physical subresource written by an encoded view. */
  stageRenderTargetWrite(write: RenderTargetPhysicalWrite): void;
  /** Encode pending copies from the matching captured output or the accepted target. */
  encodePendingReadbacks(encoder: RhiCommandEncoder): void;
  /** Begin the next encoding attempt. */
  beginFrame(): void;
  /** Settle target writes against the frame's physical submission. */
  onFrameSubmitted(
    completed?: Promise<RenderResult<void, RenderError>>,
    receipt?: RenderTargetReadbackReceipt,
    accepted?: boolean,
  ): void;
  /** Called after a replacement DeviceScope generation becomes active. */
  recover(): void;
  /** Called before Renderer-owned physical resources are released. */
  dispose(): void;
}

function opaqueTicket(): RenderTargetReadbackTicket {
  return Object.freeze({}) as RenderTargetReadbackTicket;
}

export function createRenderTargetHost(options: RenderTargetHostOptions = {}): RenderTargetHost {
  let disposed = false;
  let observationDeviceLost = false;
  const limits = options.limits ?? DEFAULT_LIMITS;
  const currentGeneration = (): number =>
    options.getGeneration?.() ?? options.initialGeneration ?? 0;
  const owner: RenderTargetOwner = createRenderTargetOwner({
    rendererId: options.rendererId ?? Symbol('renderer'),
    getGeneration: currentGeneration,
  });
  const targets = new Set<RenderTarget>();
  const staged = new Set<RenderTarget>();
  const activePhysical = new WeakMap<object, RenderTargetPhysical>();
  const candidatePhysical = new WeakMap<object, RenderTargetPhysical>();
  const submittedPhysicals = new WeakSet<RenderTargetPhysical>();
  const sourceOwner = uuidv7();
  let nextSourceId = 1;
  const readbacks = new Map<RenderTargetReadbackTicket, ReadbackRecord>();
  const frameWriters = new Set<RenderTarget>();
  const frameWrites: RenderTargetPhysicalWrite[] = [];
  type CubeLayer = { frameId: number | undefined; completed: boolean };
  const cubeWrites = new WeakMap<
    RenderTarget,
    { physical: RenderTargetPhysical; layers: Map<number, CubeLayer>; revision: number }
  >();
  const resetFailedReadbacks = (
    records: readonly ReadbackRecord[],
    receipt: RenderTargetReadbackReceipt | undefined,
  ): void => {
    for (const record of records) {
      if (
        record.state.kind !== 'submitted' ||
        record.ticket.frameId !== receipt?.frameId ||
        record.ticket.consumed
      )
        continue;
      record.state = { kind: 'pending' };
      record.ticket.frameId = undefined;
    }
  };
  const recordFrameWrites = (
    receipt: RenderTargetReadbackReceipt | undefined,
  ): CubeLayer[] | undefined => {
    let submitted: CubeLayer[] | undefined;
    for (const { target, physical, layer, mipLevel } of frameWrites) {
      if ((candidatePhysical.get(target) ?? activePhysical.get(target)) !== physical) continue;
      markTargetSubmitted(target, physical);
      if ((mipLevel ?? 0) !== 0 || physical.descriptor.shape !== 'cube') continue;
      let cube = cubeWrites.get(target);
      if (cube?.physical !== physical) {
        cube = { physical, layers: new Map(), revision: 0 };
        cubeWrites.set(target, cube);
      }
      const write = { frameId: receipt?.frameId, completed: false };
      cube.layers.set(layer, write);
      cube.revision++;
      submitted ??= [];
      submitted.push(write);
    }
    return submitted;
  };
  const markTargetSubmitted = (target: RenderTarget, physical: RenderTargetPhysical): void => {
    if (candidatePhysical.get(target) === physical) submittedPhysicals.add(physical);
  };
  const snapshots = createFramebufferSnapshotQueue({
    owner,
    currentGeneration,
    writablePhysical: (target) => candidatePhysical.get(target) ?? activePhysical.get(target),
    activePhysical: (target) => activePhysical.get(target),
    claimedByWriter: (target) => frameWriters.has(target),
    markWritten: markTargetSubmitted,
  });
  const report = (error: RenderError) => options.onError?.(error);
  const releasePhysical = (physical: RenderTargetPhysical | undefined, failures: RenderError[]) => {
    const result = destroyRenderTargetPhysical(physical);
    if (!result.ok) failures.push(result.error);
  };
  const releaseReadback = (record: ReadbackRecord, failures: RenderError[]): void => {
    if (record.allocation === undefined) return;
    try {
      const destroyed = record.allocation.device.destroyBuffer(record.allocation.buffer);
      if (!destroyed.ok) throw destroyed.error;
      delete record.allocation;
    } catch (cause) {
      failures.push(
        new RenderTargetOperationFailedError({
          operation: 'destroy',
          stage: 'retire',
          generation: record.ticket.deviceGeneration,
          cause,
          recovery: 'recover',
        }),
      );
    }
  };
  const encodeReadback = (record: ReadbackRecord, encoder: RhiCommandEncoder): void => {
    if (record.state.kind !== 'pending' || record.allocation === undefined) return;
    const layer = record.ticket.layer ?? 0;
    const pending = candidatePhysical.get(record.target);
    let candidate: RenderTargetPhysical | undefined;
    if (pending !== undefined && record.ticket.layer !== undefined)
      for (const write of frameWrites) {
        if (
          write.target === record.target &&
          write.physical === pending &&
          write.layer === layer &&
          (write.mipLevel ?? 0) === record.ticket.mipLevel
        ) {
          candidate = pending;
          break;
        }
      }
    // A resize candidate cannot satisfy a ticket for the still-accepted extent.
    const physical =
      candidate !== undefined && readbackMatchesPhysical(record, candidate)
        ? candidate
        : (activePhysical.get(record.target as object) ?? candidate);
    if (physical === undefined) return;
    if (!readbackMatchesPhysical(record, physical)) {
      const error = new RenderTargetOperationFailedError({
        operation: 'readback',
        stage: 'copy',
        generation: record.ticket.deviceGeneration,
        cause: new RenderTargetDescriptorInvalidError({
          field: 'readback',
          value: {
            requested: {
              width: record.ticket.width,
              height: record.ticket.height,
              mipLevel: record.ticket.mipLevel,
              layer,
              format: record.format,
            },
            actual: physical.descriptor,
          },
          expected:
            'a physical target matching the requested readback format, extent, layer and generation',
        }),
        recovery: 'retry',
      });
      record.state = { kind: 'failed', error };
      const failures: RenderError[] = [];
      releaseReadback(record, failures);
      for (const failure of failures) report(failure);
      return;
    }
    encoder.copyTextureToBuffer(
      {
        texture: physical.resolveTexture ?? physical.texture,
        mipLevel: record.ticket.mipLevel,
        origin: { x: 0, y: 0, z: layer },
      },
      {
        buffer: record.allocation.buffer,
        bytesPerRow: record.ticket.bytesPerRow,
        rowsPerImage: record.ticket.height,
      },
      [record.ticket.width, record.ticket.height, 1],
    );
    record.state = { kind: 'encoded' };
  };
  const invalidateReadback = (
    ticket: RenderTargetReadbackTicket,
    record: ReadbackRecord,
    reason: TargetObservationInvalidation,
    failures: RenderError[],
  ): void => {
    readbacks.delete(ticket);
    if (record.finishMapping !== undefined) {
      const error = readbackInvalidated(reason, record.ticket.deviceGeneration);
      record.invalidated = error;
      record.finishMapping({ ok: false, error });
      delete record.finishMapping;
    }
    releaseReadback(record, failures);
  };
  const releaseTarget = (
    target: RenderTarget,
    reason: TargetObservationInvalidation,
  ): RenderError[] => {
    const failures: RenderError[] = [];
    const physicals = new Set([activePhysical.get(target), candidatePhysical.get(target)]);
    activePhysical.delete(target);
    candidatePhysical.delete(target);
    staged.delete(target);
    cubeWrites.delete(target);
    for (const physical of physicals) releasePhysical(physical, failures);
    for (const [ticket, record] of readbacks)
      if (record.target === target) invalidateReadback(ticket, record, reason, failures);
    snapshots.release(target, reason);
    return failures;
  };
  const retirementResult = (failures: readonly RenderError[]): RenderResult<void, RenderError> =>
    failures.length === 0
      ? { ok: true, value: undefined }
      : {
          ok: false,
          error: new RenderTargetOperationFailedError({
            operation: 'destroy',
            stage: 'retire',
            generation: currentGeneration(),
            cause: new AggregateError(failures, 'Render target cleanup failed'),
            recovery: 'recover',
          }),
        };
  const stagePhysical = (
    target: RenderTarget,
    descriptor?: RenderTargetDescriptor,
  ): RenderResult<void, RenderError> => {
    const stagedTarget = owner.stage(target, descriptor);
    if (!stagedTarget.ok) return stagedTarget;
    const device = options.getDevice?.();
    if (device === undefined) {
      staged.add(target);
      return { ok: true, value: undefined };
    }
    const physical = createRenderTargetPhysical(
      device,
      stagedTarget.value.descriptor,
      stagedTarget.value.generation,
      // A sampled 2D target (a planar mirror) lets Features read its scene depth.
      stagedTarget.value.descriptor.sampled && stagedTarget.value.descriptor.shape === '2d',
      limits.maxBytesPerTarget,
    );
    const previous = candidatePhysical.get(target);
    candidatePhysical.delete(target);
    if (previous !== undefined) {
      retireRenderTargetPhysical(previous, report);
    }
    if (!physical.ok) {
      staged.delete(target);
      owner.rejectCandidate(target, stagedTarget.value.generation, 'allocation');
      return physical;
    }
    candidatePhysical.set(target as object, physical.value);
    staged.add(target);
    return { ok: true, value: undefined };
  };

  return Object.freeze({
    owner: 'renderer' as const,
    environmentTarget(target: RenderTarget, faces?: readonly RenderTargetReadbackReceipt[]) {
      const cube = cubeWrites.get(target);
      const physical = candidatePhysical.get(target) ?? activePhysical.get(target);
      const faceCount = CUBE_CAMERA_FACE_ORDER.length;
      if (
        !owner.inspect(target).ok ||
        cube === undefined ||
        physical !== cube.physical ||
        physical.generation !== currentGeneration() ||
        cube.layers.size !== faceCount ||
        (faces !== undefined && faces.length !== faceCount)
      )
        return undefined;
      for (let layer = 0; layer < faceCount; layer++) {
        const write = cube.layers.get(layer);
        if (write === undefined) return undefined;
        if (faces === undefined) {
          if (!write.completed) return undefined;
        } else {
          const receipt = faces[layer];
          if (
            receipt === undefined ||
            receipt.deviceGeneration !== physical.generation ||
            receipt.frameId !== write.frameId
          )
            return undefined;
        }
      }
      return { physical, revision: cube.revision };
    },
    descriptions() {
      return [...targets].map((target) => {
        const state = owner.inspect(target);
        if (!state.ok) throw state.error;
        return { target, descriptor: state.value.candidate?.descriptor ?? state.value.descriptor };
      });
    },
    createRenderTarget(
      descriptor: RenderTargetDescriptor,
    ): RenderResult<RenderTarget, RenderError> {
      if (disposed) {
        return {
          ok: false,
          error: new RenderTargetStateInvalidError({
            operation: 'inspect',
            reason: 'destroyed',
            state: 'destroyed',
            generation: currentGeneration(),
          }),
        };
      }
      const admitted = admitRenderTargetDescriptor(descriptor, limits);
      if (!admitted.ok) return admitted;
      const created = owner.create(admitted.value);
      if (created.ok) targets.add(created.value);
      return created;
    },
    resizeRenderTarget(
      target: RenderTarget,
      descriptor: RenderTargetDescriptor,
    ): RenderResult<void, RenderError> {
      const admitted = admitRenderTargetDescriptor(descriptor, limits);
      if (!admitted.ok) return admitted;
      return stagePhysical(target, admitted.value);
    },
    createRenderTargetTextureSource(
      target: RenderTarget,
      sourceOptions: RenderTargetTextureSourceOptions,
    ): RenderResult<RenderTargetTextureSource, RenderError> {
      const inspected = owner.inspect(target);
      if (!inspected.ok) return inspected;
      if (!inspected.value.descriptor.sampled) {
        return {
          ok: false,
          error: new RenderTargetCapabilityMissingError({
            operation: 'source',
            requested: 'sampled=true',
            capability: 'sampled',
            actual: 'false',
          }),
        };
      }
      if (sourceOptions.dimension !== inspected.value.descriptor.shape) {
        return {
          ok: false,
          error: new RenderTargetDescriptorInvalidError({
            field: 'dimension',
            value: sourceOptions.dimension,
            expected: `dimension matches ${inspected.value.descriptor.shape}`,
          }),
        };
      }
      if (
        !Number.isInteger(sourceOptions.mipLevel) ||
        sourceOptions.mipLevel < 0 ||
        (inspected.value.descriptor.mipLevels === 1 && sourceOptions.mipLevel !== 0)
      ) {
        return {
          ok: false,
          error: new RenderTargetDescriptorInvalidError({
            field: 'mipLevel',
            value: sourceOptions.mipLevel,
            expected: 'an admitted mip level for the target',
          }),
        };
      }
      const binding = createRenderTargetMaterialSource(target, inspected.value.descriptor, {
        ...sourceOptions,
        generation: inspected.value.generation,
        source: Object.freeze({
          kind: 'render-texture-source',
          owner: sourceOwner,
          id: nextSourceId++,
          source: 'target',
        }),
      });
      if (!binding.ok) return binding;
      return { ok: true, value: binding.value.source };
    },
    resolveRenderTargetTextureSource(source: RenderTargetTextureSource) {
      if (disposed || source.owner !== sourceOwner || source.source !== 'target') return undefined;
      const binding = resolveRenderTargetMaterialSource(source);
      if (binding === undefined) return undefined;
      if (!owner.inspect(binding.target).ok) return undefined;
      const candidate = candidatePhysical.get(binding.target);
      const physical =
        candidate !== undefined &&
        submittedPhysicals.has(candidate) &&
        options.canPromoteTarget?.(binding.target) !== false
          ? candidate
          : activePhysical.get(binding.target);
      if (physical === undefined) return binding;
      const view =
        binding.aspect === 'depth'
          ? physical.depthSampleView
          : binding.view.mipChain
            ? physical.view
            : (physical.mipViews[binding.view.mipLevel] ?? physical.view);
      if (binding.generation !== physical.generation || view === undefined) return binding;
      return { ...binding, textureView: view };
    },
    requestTargetReadback(
      target: RenderTarget,
      request: RenderTargetReadbackRequest,
    ): RenderResult<RenderTargetReadbackTicket, RenderError> {
      const inspected = owner.inspect(target);
      if (!inspected.ok) return inspected;
      if (observationDeviceLost) {
        return {
          ok: false,
          error: readbackInvalidated('generation-mismatch', inspected.value.generation),
        };
      }
      if (!inspected.value.descriptor.readback) {
        return {
          ok: false,
          error: new RenderTargetCapabilityMissingError({
            operation: 'readback',
            requested: 'readback=true',
            capability: 'readback',
            actual: 'false',
          }),
        };
      }
      if (!Number.isInteger(request.mipLevel) || request.mipLevel < 0) {
        return {
          ok: false,
          error: new RenderTargetDescriptorInvalidError({
            field: 'mipLevel',
            value: request.mipLevel,
            expected: 'a non-negative integer',
          }),
        };
      }
      const mipCount = renderTargetMipCount(inspected.value.descriptor);
      if (request.mipLevel >= mipCount) {
        return {
          ok: false,
          error: new RenderTargetDescriptorInvalidError({
            field: 'mipLevel',
            value: request.mipLevel,
            expected: `mipLevel < ${mipCount}`,
          }),
        };
      }
      const layers = renderTargetLayerCount(inspected.value.descriptor);
      if (
        request.layer !== undefined &&
        (!Number.isInteger(request.layer) || request.layer < 0 || request.layer >= layers)
      ) {
        return {
          ok: false,
          error: new RenderTargetLayerInvalidError({
            operation: 'readback',
            layer: request.layer,
            shape: inspected.value.descriptor.shape,
            layerCount: layers,
          }),
        };
      }
      const ticket = opaqueTicket();
      const extent = resolveRenderTargetMipExtent(inspected.value.descriptor, request.mipLevel);
      const device = options.getDevice?.();
      const buffer = device?.createBuffer({
        label: `render-target-readback.${request.mipLevel}.${request.layer ?? 0}`,
        size:
          Math.ceil(
            (extent.width * textureFormatBlock(inspected.value.descriptor.format).bytesPerBlock) /
              256,
          ) *
          256 *
          extent.height,
        usage: GPU_BUFFER_USAGE_COPY_DST | GPU_BUFFER_USAGE_MAP_READ,
        mappedAtCreation: false,
      });
      if (buffer !== undefined && !buffer.ok) {
        return {
          ok: false,
          error: new RenderTargetOperationFailedError({
            operation: 'readback',
            stage: 'allocation',
            generation: inspected.value.generation,
            cause: buffer.error,
            recovery: 'retry',
          }),
        };
      }
      const internalTicket = createRenderTargetReadbackTicket(target, {
        deviceGeneration: inspected.value.generation,
        mipLevel: request.mipLevel,
        ...(request.layer === undefined ? {} : { layer: request.layer }),
        width: extent.width,
        height: extent.height,
        bytesPerPixel: textureFormatBlock(inspected.value.descriptor.format).bytesPerBlock,
      });
      if (!internalTicket.ok) return internalTicket;
      const record = {
        target,
        ticket: internalTicket.value,
        ...(buffer === undefined || device === undefined
          ? {}
          : { allocation: { device, buffer: buffer.value } }),
        format: inspected.value.descriptor.format,
        state: { kind: 'pending' },
      } satisfies ReadbackRecord;
      readbacks.set(ticket, record);
      return { ok: true, value: ticket };
    },
    async observeTargetReadbacks(
      receipt: RenderTargetReadbackReceipt,
      tickets: readonly RenderTargetReadbackTicket[],
    ): Promise<RenderResult<readonly RenderTargetReadbackData[], RenderError>> {
      const results: RenderTargetReadbackData[] = [];
      for (const publicTicket of tickets) {
        const record = readbacks.get(publicTicket);
        if (record === undefined) {
          return {
            ok: false,
            error: new RenderTargetStateInvalidError({
              operation: 'readback',
              reason: 'foreign-renderer',
              state: 'destroyed',
              generation: receipt.deviceGeneration,
            }),
          };
        }
        if (record.state.kind === 'failed') {
          readbacks.delete(publicTicket);
          return { ok: false, error: record.state.error };
        }
        const inspected = owner.inspect(record.target);
        if (!inspected.ok) return inspected;
        if (activePhysical.get(record.target) === undefined || record.state.kind !== 'submitted') {
          return {
            ok: false,
            error: new RenderTargetStateInvalidError({
              operation: 'readback',
              reason: 'uninitialized',
              state: inspected.value.state,
              generation: inspected.value.generation,
            }),
          };
        }
        if (
          inspected.value.generation !== receipt.deviceGeneration ||
          record.ticket.frameId !== receipt.frameId ||
          record.ticket.deviceGeneration !== receipt.deviceGeneration
        ) {
          return {
            ok: false,
            error: new RenderTargetStateInvalidError({
              operation: 'readback',
              reason: 'generation-mismatch',
              state: inspected.value.state,
              generation: inspected.value.generation,
            }),
          };
        }
        const bytes = await copyReadbackBytes(record);
        if (!bytes.ok) return bytes;
        if (readbacks.get(publicTicket) !== record) {
          return {
            ok: false,
            error: record.invalidated ?? readbackInvalidated('destroyed', receipt.deviceGeneration),
          };
        }
        const completed = completeRenderTargetReadback(record.ticket, receipt, bytes.value);
        delete record.finishMapping;
        if (!completed.ok) return completed;
        readbacks.delete(publicTicket);
        const failures: RenderError[] = [];
        releaseReadback(record, failures);
        const retired = retirementResult(failures);
        if (!retired.ok) return retired;
        results.push({
          ticket: publicTicket,
          bytes: completed.value.bytes,
          frameId: completed.value.frameId,
          deviceGeneration: completed.value.deviceGeneration,
          mipLevel: completed.value.mipLevel,
          ...(completed.value.layer === undefined ? {} : { layer: completed.value.layer }),
          bytesPerRow: record.ticket.bytesPerRow,
          byteLength: record.ticket.byteLength,
        });
      }
      return { ok: true, value: Object.freeze(results) };
    },
    destroyRenderTarget(target: RenderTarget): RenderResult<void, RenderError> {
      const destroyed = owner.destroy(target);
      if (!destroyed.ok) return destroyed;
      const failures = releaseTarget(target, 'destroyed');
      targets.delete(target);
      return retirementResult(failures);
    },
    requestFramebufferSnapshot(
      target: RenderTarget,
      request: FramebufferSnapshotRequest,
    ): RenderResult<FramebufferSnapshotTicket, RenderError> {
      if (observationDeviceLost) {
        return {
          ok: false,
          error: new RenderTargetStateInvalidError({
            operation: 'snapshot',
            reason: 'generation-mismatch',
            state: 'rebuilding',
            generation: currentGeneration(),
          }),
        };
      }
      return snapshots.request(target, request);
    },
    observeFramebufferSnapshots: snapshots.observe,
    onDeviceLost(): void {
      observationDeviceLost = true;
      frameWrites.length = 0;
      const failures: RenderError[] = [];
      for (const [ticket, record] of readbacks)
        invalidateReadback(ticket, record, 'generation-mismatch', failures);
      snapshots.onDeviceLost();
      for (const failure of failures) report(failure);
    },
    encodeFramebufferSnapshots(encoder: RhiCommandEncoder, source: FramebufferSnapshotSource) {
      if (!disposed) snapshots.encode(encoder, source);
    },
    beginFrame(): void {
      if (disposed) return;
      frameWrites.length = 0;
      frameWriters.clear();
      snapshots.beginFrame();
      for (const record of readbacks.values())
        if (record.state.kind === 'encoded') record.state = { kind: 'pending' };
      for (const target of targets) {
        const inspected = owner.inspect(target);
        if (
          !inspected.ok ||
          inspected.value.state === 'active' ||
          inspected.value.state === 'candidate'
        ) {
          continue;
        }
        stagePhysical(target);
      }
    },
    onFrameSubmitted(
      completed = Promise.resolve({ ok: true, value: undefined } as const),
      receipt?: RenderTargetReadbackReceipt,
      accepted = true,
    ): void {
      if (disposed) return;
      const submittedReadbacks: ReadbackRecord[] = [];
      if (receipt !== undefined) snapshots.onFrameSubmitted(receipt, completed);
      if (receipt !== undefined) {
        for (const record of readbacks.values()) {
          if (record.state.kind !== 'encoded') continue;
          const bound = bindRenderTargetReadbackTicket(record.ticket, receipt);
          if (!bound.ok) {
            report(bound.error);
            continue;
          }
          record.state = { kind: 'submitted' };
          submittedReadbacks.push(record);
        }
      }
      const writtenCubeLayers = accepted ? recordFrameWrites(receipt) : undefined;
      frameWrites.length = 0;
      const generation = currentGeneration();
      const submittedTargets = [...staged].flatMap((target) => {
        const physical = candidatePhysical.get(target);
        if (physical === undefined || !submittedPhysicals.has(physical)) return [];
        staged.delete(target);
        return [{ target, physical }];
      });
      const completeSubmission = (result: RenderResult<void, RenderError>) => {
        if (!disposed && result.ok && writtenCubeLayers !== undefined)
          for (const write of writtenCubeLayers) write.completed = true;
        if (disposed || (submittedTargets.length === 0 && submittedReadbacks.length === 0)) return;
        const failures: RenderError[] = result.ok ? [] : [result.error];
        if (!result.ok) resetFailedReadbacks(submittedReadbacks, receipt);
        for (const { target, physical: submittedPhysical } of submittedTargets) {
          if (candidatePhysical.get(target) !== submittedPhysical) continue;
          const candidate = owner.inspect(target);
          if (!candidate.ok || candidate.value.candidate === undefined) continue;
          try {
            if (!result.ok) {
              owner.rejectCandidate(target, candidate.value.candidate.generation, 'submit');
              candidatePhysical.delete(target);
              releasePhysical(submittedPhysical, failures);
              continue;
            }
            // Keep progressive captures staged until their final matching face completes.
            if (options.canPromoteTarget?.(target) === false) {
              staged.add(target);
              continue;
            }
            if (submittedPhysical === undefined) {
              owner.rejectCandidate(target, candidate.value.candidate.generation, 'submit');
              continue;
            }
            const promoted = owner.promote(target, candidate.value.candidate.generation);
            if (!promoted.ok) {
              failures.push(promoted.error);
              candidatePhysical.delete(target);
              releasePhysical(submittedPhysical, failures);
              continue;
            }
            const previous = activePhysical.get(target);
            activePhysical.set(target, submittedPhysical);
            candidatePhysical.delete(target);
            releasePhysical(previous, failures);
          } catch (cause) {
            owner.rejectCandidate(target, candidate.value.candidate.generation, 'submit');
            candidatePhysical.delete(target);
            releasePhysical(submittedPhysical, failures);
            failures.push(
              new RenderTargetOperationFailedError({
                operation: 'create',
                stage: 'submit',
                generation,
                cause,
                recovery: 'retain-last-known-good',
              }),
            );
          }
        }
        for (const failure of failures) report(failure);
      };
      void completed.then(completeSubmission, (cause) =>
        completeSubmission({
          ok: false,
          error: new RenderTargetOperationFailedError({
            operation: 'create',
            stage: 'submit',
            generation,
            cause,
            recovery: 'retain-last-known-good',
          }),
        }),
      );
    },
    markTargetSubmitted,
    stageRenderTargetWrite(write: RenderTargetPhysicalWrite) {
      frameWrites.push(write);
    },
    getPhysicalTarget(target: RenderTarget): RenderTargetPhysical | undefined {
      frameWriters.add(target);
      return candidatePhysical.get(target as object) ?? activePhysical.get(target as object);
    },
    encodePendingReadbacks(encoder: RhiCommandEncoder): void {
      for (const record of readbacks.values()) encodeReadback(record, encoder);
    },
    recover(): void {
      if (disposed) return;
      const generation = currentGeneration();
      const failures: RenderError[] = [];
      for (const target of targets) {
        const inspected = owner.inspect(target);
        if (!inspected.ok || inspected.value.generation >= generation) continue;
        const begun = owner.beginRecovery(target, generation);
        if (!begun.ok) {
          failures.push(begun.error);
          continue;
        }
        failures.push(...releaseTarget(target, 'generation-mismatch'));
        const finished = owner.finishRecovery(target);
        if (!finished.ok) failures.push(finished.error);
      }
      observationDeviceLost = false;
      for (const failure of failures) report(failure);
    },
    dispose(): void {
      disposed = true;
      retireRenderTargetMaterialSources(sourceOwner);
      const failures: RenderError[] = [];
      for (const target of targets) {
        failures.push(...releaseTarget(target, 'destroyed'));
        const destroyed = owner.destroy(target);
        if (!destroyed.ok) failures.push(destroyed.error);
      }
      targets.clear();
      staged.clear();
      readbacks.clear();
      frameWriters.clear();
      frameWrites.length = 0;
      for (const failure of failures) report(failure);
    },
  });
}
