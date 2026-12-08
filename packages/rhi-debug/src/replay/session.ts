import type { MappedBuffer, RhiDevice, Texture } from '@forgeax/engine-rhi';
import { err, ok, type Result, textureCompressionFeature } from '@forgeax/engine-types';
import { RECORDED_CAPABILITY_KEYS } from '../capabilities';
import { createRhiDebugError, debugFailure, type RhiDebugError } from '../errors';
import { buildFrameModel, type WorkEntry, type WorkPipeline } from '../frame-model';
import { buildTapeIndex } from '../protocol/tape-index';
import type { BootstrapResource, RhiCallEvent, Tape } from '../protocol/types';
import type { CreateShaderModuleFn } from '../recorder';
import { computeTextureLayout, projectTextureExtent, type TextureLayout } from '../texel-layout';
import {
  type BatchReadRequest,
  type BatchReadResults,
  bindingReadRequest,
  readAtWorks,
} from './batch';
import {
  RECORDED_CAPABILITY_FEATURES,
  requiredReplayDescriptorFeatures,
  usesAccelerationStructures,
  usesFilterableFloat32Textures,
} from './device-request';
import {
  encodeAccelerationStructureBuild,
  eventFailure,
  executeEvent,
  type ReplayExecutionContext,
} from './execute';
import { bootstrapBlob } from './execute-support';
import { replayThroughWork } from './prefix';
import {
  type ReadbackSubresource,
  type ReplayReadbackResult,
  readReplayResource,
} from './readback';
import { ResourceTable } from './resources';
import { type FrameTiming, type TimingHost, timeReplayPasses } from './timing';
import {
  benchmarkReplayPasses,
  type ReplayBenchmark,
  type ReplayBenchmarkOptions,
} from './timing-bench';
import {
  compareReplays,
  type ReplayComparison,
  type ReplayComparisonOptions,
  registerTimingHost,
} from './timing-compare';
import {
  destroySteadySnapshot,
  restoreSteadyState,
  type SteadySnapshot,
  snapshotSteadyState,
  steadyBlocker,
  steadyRetainedHandles,
  withSteadyCopyUsage,
} from './timing-steady';

export interface ReplayBackend {
  readonly device: RhiDevice;
  readonly createShaderModule: CreateShaderModuleFn;
}

/**
 * `pixels` reads the work's first color output, else its depth attachment,
 * else its first writable storage texture. `outputs` reads every output.
 */
export type InspectField = 'bindings' | 'pipeline' | 'pixels' | 'outputs';

/** One `workOutputs` entry read from the post-work state; failures stay per slot. */
export interface WorkOutputRead extends Omit<WorkOutput, 'request'> {
  readonly result: Result<ReplayReadbackResult, RhiDebugError>;
}

export interface WorkInspection
  extends Partial<Pick<WorkEntry, 'pipeline' | 'bindings' | 'vertexBuffers' | 'indexBuffer'>> {
  readonly workIndex: number;
  readonly eventIndex: number;
  readonly passIndex: number;
  readonly attachment: ReplayReadbackResult | undefined;
  readonly outputs?: readonly WorkOutputRead[];
  readonly shaders?: WorkPipeline['shaders'];
  readonly resourceIds?: readonly string[];
}

export interface ReplaySession {
  readonly generation: number;
  inspectWork(
    workIndex: number,
    fields?: readonly InspectField[],
    signal?: AbortSignal,
  ): Promise<Result<WorkInspection, RhiDebugError>>;
  readResource(
    resourceId: string,
    subresource?: ReadbackSubresource,
    signal?: AbortSignal,
  ): Promise<Result<ReplayReadbackResult, RhiDebugError>>;
  /**
   * Replay the captured stream through one indexed work item, then read the
   * resource from that exact post-work state.  Unlike readResource(), this is
   * not a bootstrap-only read and therefore can inspect compute/storage
   * outputs produced by the selected work without creating a second tape.
   */
  readResourceAtWork(
    resourceId: string,
    workIndex: number,
    subresource?: ReadbackSubresource,
    signal?: AbortSignal,
  ): Promise<Result<ReplayReadbackResult, RhiDebugError>>;
  /**
   * Read several resources at several works in one call. Reads at the same
   * work share one replay; ascending works share one forward replay split at
   * each requested work. A request without `workIndex` reads bootstrap state.
   * Per-request failures stay in their slot; the outer Result fails only when
   * the replay itself cannot advance.
   */
  readAtWorks(
    requests: readonly BatchReadRequest[],
    signal?: AbortSignal,
  ): Promise<Result<BatchReadResults, RhiDebugError>>;
  /**
   * Replay the whole frame once with replay-owned timestamps around every pass.
   * Needs a replay device with `timestamp-query`; times rank passes on the
   * replay device and do not restate the capture device's frame time.
   */
  timePasses(signal?: AbortSignal): Promise<Result<FrameTiming, RhiDebugError>>;
  /**
   * Replay the frame `warmup + repeat` times and report per-pass and
   * whole-frame (sum, union, envelope) GPU time over the measured replays,
   * optionally isolated per pass or with work skipped for a cost estimate.
   */
  benchmarkPasses(
    options?: ReplayBenchmarkOptions,
    signal?: AbortSignal,
  ): Promise<Result<ReplayBenchmark, RhiDebugError>>;
  /**
   * Time this session's tape (the baseline) against `candidate`, another open
   * session, in alternating chunks; see `compareReplays`.
   */
  compareWith(
    candidate: ReplaySession,
    options?: ReplayComparisonOptions,
    signal?: AbortSignal,
  ): Promise<Result<ReplayComparison, RhiDebugError>>;
  dispose(): Promise<Result<void, RhiDebugError>>;
}

export async function openReplay(
  tape: Tape,
  backend: ReplayBackend,
): Promise<Result<ReplaySession, RhiDebugError>> {
  if (tape.header.formatVersion !== 7) {
    return debugFailure('tape-version-unsupported', {
      foundVersion: tape.header.formatVersion,
      expectedVersion: 7,
    });
  }
  const capabilityFailure = checkCapabilities(tape, backend.device);
  if (capabilityFailure !== undefined) return err(capabilityFailure);

  const index = buildTapeIndex(tape);
  const model = buildFrameModel(tape);
  const retained = retainedReplayHandles(tape);
  const table = new ResourceTable(backend.device, 0);
  let disposed = false;
  let prepared = false;
  // Steady replay keeps every bootstrap resource and restores mutable bytes by GPU copy.
  let kept: Set<string> | undefined;
  let steady: SteadySnapshot | undefined;

  const context: ReplayExecutionContext = {
    device: backend.device,
    queue: backend.device.queue,
    tape,
    table,
    createShaderModule: backend.createShaderModule,
  };

  const reset = async (): Promise<Result<void, RhiDebugError>> => {
    const cleared = table.reset(kept ?? retained);
    if (!cleared.ok) return cleared;
    prepared = false;
    return ok(undefined);
  };

  const leaveSteady = (): Result<void, RhiDebugError> => {
    if (steady !== undefined) destroySteadySnapshot(backend.device, steady);
    steady = undefined;
    kept = undefined;
    prepared = false;
    // Drop the copy-usage variants so later reads replay the recorded descriptors.
    return table.reset(retained);
  };

  const prepare = async (): Promise<Result<void, RhiDebugError>> => {
    if (prepared) return ok(undefined);
    for (let index = 0; index < tape.bootstrap.length; index++) {
      const resource = tape.bootstrap[index];
      if (resource === undefined) continue;
      if ((kept ?? retained).has(resource.handleId) && table.get(resource.handleId) !== undefined)
        continue;
      const created = await executeBootstrapResource(context, resource, index, kept !== undefined);
      if (!created.ok) return created;
      const seeded = await seedBootstrapResource(context, resource, index);
      if (!seeded.ok) return seeded;
    }
    prepared = true;
    return ok(undefined);
  };

  const host: TimingHost = {
    context,
    index,
    get retained() {
      return kept ?? retained;
    },
    reset: async (): Promise<Result<void, RhiDebugError>> => {
      const cleared = await reset();
      if (!cleared.ok) return cleared;
      if (steady === undefined) return prepare();
      return restoreSteadyState(backend.device, table, steady);
    },
    async enterSteady() {
      if (steady !== undefined) return ok({ steady: true, summary: steady.summary });
      const blocker = steadyBlocker(tape, retained);
      if (blocker !== undefined) return ok({ steady: false, reason: blocker });
      const cleared = table.reset(retained);
      if (!cleared.ok) return cleared;
      kept = steadyRetainedHandles(tape, retained);
      prepared = false;
      const bootstrapped = await prepare();
      if (!bootstrapped.ok) {
        leaveSteady();
        return bootstrapped;
      }
      const snapshot = snapshotSteadyState(backend.device, table, tape, retained);
      if (!snapshot.ok) {
        leaveSteady();
        return snapshot;
      }
      steady = snapshot.value;
      return ok({ steady: true, summary: steady.summary });
    },
    leaveSteady,
    keep(handleId) {
      kept?.add(handleId);
    },
  };

  const resetAndPrepare = async (): Promise<Result<void, RhiDebugError>> => {
    const cleared = await reset();
    return cleared.ok ? prepare() : cleared;
  };

  const session: ReplaySession = {
    get generation() {
      return table.generation;
    },
    async inspectWork(workIndex, fields, signal) {
      if (disposed || signal?.aborted) return positionError(workIndex, index.works.length);
      const work = index.works[workIndex];
      const modelWork = model.works[workIndex];
      if (work === undefined || modelWork === undefined)
        return positionError(workIndex, index.works.length);
      const ready = await resetAndPrepare();
      if (!ready.ok) return ready;
      const replayed = await replayThroughWork(context, index, work, retained, signal);
      if (!replayed.ok) return replayed;
      const outputs = workOutputs(modelWork);
      const attachment = fields?.includes('pixels')
        ? withWork(await readWorkAttachment(context, outputs), work.workIndex)
        : undefined;
      if (attachment !== undefined && !attachment.ok) return attachment;
      const outputReads: WorkOutputRead[] = [];
      if (fields?.includes('outputs'))
        for (const { request, ...output } of outputs)
          outputReads.push({
            ...output,
            result: withWork(await readOutput(context, request), work.workIndex),
          });
      return ok({
        workIndex: work.workIndex,
        eventIndex: work.eventIndex,
        passIndex: work.passIndex,
        attachment: attachment?.value,
        ...(fields?.includes('outputs') ? { outputs: outputReads } : {}),
        ...(fields?.includes('pipeline') ? { pipeline: modelWork.pipeline } : {}),
        ...(fields?.includes('bindings')
          ? {
              bindings: modelWork.bindings,
              vertexBuffers: modelWork.vertexBuffers,
              indexBuffer: modelWork.indexBuffer,
              shaders: modelWork.pipeline.shaders,
              resourceIds: modelWork.bindings
                .map((binding) => binding.resourceId)
                .filter((resourceId): resourceId is string => resourceId !== null),
            }
          : {}),
      });
    },
    async readResource(resourceId, subresource, signal) {
      if (disposed) return positionError(-1, 0);
      if (signal?.aborted)
        return debugFailure('readback-failed', {
          stage: 'readback',
          cause: 'readback was aborted',
        });
      const ready = await resetAndPrepare();
      if (!ready.ok) return ready;
      return readOutput(context, { resourceId, ...(subresource ? { subresource } : {}) });
    },
    async readResourceAtWork(resourceId, workIndex, subresource, signal) {
      if (disposed) return positionError(workIndex, index.works.length);
      if (signal?.aborted)
        return debugFailure('readback-failed', {
          stage: 'readback',
          cause: 'readback was aborted',
        });
      const work = index.works[workIndex];
      if (work === undefined || model.works[workIndex] === undefined)
        return positionError(workIndex, index.works.length);
      const ready = await resetAndPrepare();
      if (!ready.ok) return ready;
      const replayed = await replayThroughWork(context, index, work, retained, signal);
      if (!replayed.ok) return replayed;
      return withWork(
        await readOutput(context, { resourceId, ...(subresource ? { subresource } : {}) }),
        work.workIndex,
      );
    },
    async readAtWorks(requests, signal) {
      if (disposed) return positionError(-1, index.works.length);
      return readAtWorks(host, requests, signal);
    },
    async timePasses(signal) {
      if (disposed) return positionError(-1, index.works.length);
      return timeReplayPasses(host, signal);
    },
    async benchmarkPasses(options, signal) {
      if (disposed) return positionError(-1, index.works.length);
      return benchmarkReplayPasses(host, options, signal);
    },
    async compareWith(candidate, options, signal) {
      if (disposed) return positionError(-1, index.works.length);
      return compareReplays(session, candidate, options, signal);
    },
    async dispose() {
      if (disposed) return ok(undefined);
      if (steady !== undefined) destroySteadySnapshot(backend.device, steady);
      steady = undefined;
      const result = table.dispose();
      disposed = true;
      prepared = false;
      return result;
    },
  };

  registerTimingHost(session, host);
  return ok(session);
}

function checkCapabilities(tape: Tape, device: RhiDevice): RhiDebugError | undefined {
  const rayQuery = device.caps.rayQuery;
  if (!rayQuery.supported && usesAccelerationStructures(tape)) {
    return createRhiDebugError('replay-capability-mismatch', {
      stage: 'replay',
      cause: `tape builds acceleration structures; replay device caps.rayQuery is unsupported (${rayQuery.reason})`,
    });
  }
  const missingFeatures = [...requiredReplayDescriptorFeatures(tape)].filter(
    (feature) => !device.features.has(feature),
  );
  if (missingFeatures.length > 0) {
    return createRhiDebugError('replay-capability-mismatch', {
      stage: 'replay',
      cause: `missing device features: ${missingFeatures.join(', ')}`,
    });
  }
  const recorded = tape.header.rhiCaps;
  const required = requiredReplayCapabilities(tape);
  const missing = Object.entries(recorded).filter(([key, value]) => {
    // A recorder snapshots the device's available capabilities, but replay
    // only needs to require a capability when the captured workload can use
    // it. Otherwise a device-wide optional feature (for example ASTC support)
    // makes an unrelated RGBA tape non-portable.
    if (value !== true || (!required.has(key) && RECORDED_CAPABILITY_KEYS.has(key))) return false;
    const target = device.caps[key as keyof typeof device.caps];
    return target !== true;
  });
  if (missing.length === 0) return undefined;
  return createRhiDebugError('replay-capability-mismatch', {
    stage: 'replay',
    cause: `missing capabilities: ${missing.map(([key]) => key).join(', ')}`,
  });
}

const TEXTURE_USAGE_CAPABILITIES: readonly (readonly [string, number, string])[] = [
  ['rgba16float', 0x10, 'rgba16floatRenderable'],
  ['rgba32float', 0x10, 'rgba32floatRenderable'],
  ['rgba16float', 0x08, 'rgba16floatStorage'],
  ['rgba32float', 0x08, 'rgba32floatStorage'],
  ['rg11b10ufloat', 0x10, 'rg11b10ufloatRenderable'],
];

function requiredReplayCapabilities(tape: Tape): ReadonlySet<string> {
  const required = new Set<string>();
  const events = [
    ...tape.bootstrap.map((resource) => resource.create as unknown as RhiCallEvent),
    ...tape.events,
  ];
  if (usesFilterableFloat32Textures(tape)) required.add('float32Filterable');
  for (const event of events) {
    switch (event.kind) {
      case 'createTexture':
        for (const format of [event.desc.format, ...(event.desc.viewFormats ?? [])]) {
          const compression = textureCompressionFeature(format);
          const capability = RECORDED_CAPABILITY_FEATURES.find(
            ([, feature]) => feature === compression,
          )?.[0];
          if (capability !== undefined) required.add(capability);
          for (const [fmt, flag, cap] of TEXTURE_USAGE_CAPABILITIES) {
            if (format === fmt && (event.desc.usage & flag) !== 0) required.add(cap);
          }
        }
        break;
      case 'createBindGroupLayout':
        if (
          Array.from(event.desc.entries).some(
            (entry) =>
              entry.buffer?.type === 'storage' || entry.buffer?.type === 'read-only-storage',
          )
        ) {
          required.add('storageBuffer');
        }
        break;
      case 'createBuffer':
        if ((event.desc.usage & 0x80) !== 0) required.add('storageBuffer');
        break;
      case 'drawIndirect':
      case 'drawIndexedIndirect':
        required.add('firstInstanceIndirect');
        break;
      default:
        break;
    }
  }
  return required;
}

async function executeBootstrapResource(
  context: ReplayExecutionContext,
  resource: BootstrapResource,
  bootstrapIndex: number,
  steadyUsage = false,
): Promise<Result<void, RhiDebugError>> {
  const recorded = resource.create as unknown as RhiCallEvent;
  const event = steadyUsage ? withSteadyCopyUsage(recorded) : recorded;
  // Captured GPU-written buffers need not allow COPY_DST. Restore their
  // initial bytes through creation mapping, which is legal for every usage
  // (including MAP_WRITE, where adding COPY_DST would itself be invalid).
  const replayEvent =
    event.kind === 'createBuffer' && resource.initialData.length > 0
      ? { ...event, desc: { ...event.desc, mappedAtCreation: true } }
      : event;
  const result = await executeEvent(context, replayEvent, -bootstrapIndex - 1);
  return result;
}

async function seedBootstrapResource(
  context: ReplayExecutionContext,
  resource: BootstrapResource,
  bootstrapIndex: number,
): Promise<Result<void, RhiDebugError>> {
  const create = resource.create as unknown as RhiCallEvent;
  if (
    (create.kind === 'createBlas' || create.kind === 'createTlas') &&
    create.build !== undefined &&
    create.build !== null
  ) {
    const rebuilt = rebuildBootstrapAccelerationStructure(context, create, bootstrapIndex);
    if (!rebuilt.ok) return rebuilt;
    await context.queue.onSubmittedWorkDone();
    return rebuilt;
  }
  if (resource.initialData.length === 0) return ok(undefined);
  const entry = context.table.get(resource.handleId);
  const event = resource.create as unknown as RhiCallEvent;
  if (entry?.resource.kind === 'texture' && event.kind === 'createTexture') {
    return seedTextureInitialData(context, entry.resource.value, event, resource, bootstrapIndex);
  }
  if (entry?.resource.kind !== 'buffer') {
    return eventFailure(
      -bootstrapIndex - 1,
      event,
      'lookup',
      'bootstrap initialData requires a buffer or supported texture resource',
    );
  }
  // executeBootstrapResource created this buffer mapped specifically for
  // restoration. It must be unmapped before any recorded work can consume it.
  const mapped = entry.resource.value as MappedBuffer;
  // RhiNull deliberately exposes opaque structural handles rather than a
  // CPU-visible mapping implementation. Its replay bytes have no observable
  // storage, so there is nothing to seed; real backends always provide the
  // MappedBuffer methods below and still take the strict mapping path.
  if (
    typeof (mapped as Partial<MappedBuffer>).getMappedRange !== 'function' ||
    typeof (mapped as Partial<MappedBuffer>).unmap !== 'function'
  ) {
    if (context.device.caps.backendKind === 'null') return ok(undefined);
    return eventFailure(
      -bootstrapIndex - 1,
      event,
      'write',
      'bootstrap buffer mapping is unavailable on the replay backend',
    );
  }
  try {
    const range = mapped.getMappedRange();
    if (!range.ok) return eventFailure(-bootstrapIndex - 1, event, 'write', range.error);
    const target = new Uint8Array(range.value);
    for (const slice of resource.initialData) {
      const bytes = bootstrapBlob(context.tape, slice, event, -bootstrapIndex - 1);
      if (!bytes.ok) return bytes;
      if (slice.byteLength > target.byteLength) {
        return eventFailure(-bootstrapIndex - 1, event, 'write', 'initialData exceeds buffer size');
      }
      target.set(bytes.value);
    }
  } finally {
    mapped.unmap();
  }
  return ok(undefined);
}

/**
 * Restore an acceleration structure's capture-start build. Topological
 * bootstrap order has already created and seeded its geometry buffers and BLAS.
 */
function rebuildBootstrapAccelerationStructure(
  context: ReplayExecutionContext,
  event: Extract<RhiCallEvent, { kind: 'createBlas' | 'createTlas' }>,
  bootstrapIndex: number,
): Result<void, RhiDebugError> {
  const eventIndex = -bootstrapIndex - 1;
  const encoder = context.device.createCommandEncoder({ label: 'rhi-debug:bootstrap-as-build' });
  if (!encoder.ok) return eventFailure(eventIndex, event, 'encode', encoder.error);
  const encoded =
    event.kind === 'createBlas'
      ? encodeAccelerationStructureBuild(
          context,
          encoder.value,
          event.build === undefined ? [] : [{ blasHandleId: event.handleId, ...event.build }],
          [],
          event,
          eventIndex,
        )
      : encodeAccelerationStructureBuild(
          context,
          encoder.value,
          [],
          event.build === undefined ? [] : [{ tlasHandleId: event.handleId, ...event.build }],
          event,
          eventIndex,
        );
  if (!encoded.ok) return encoded;
  const finished = encoder.value.finish();
  if (!finished.ok) return eventFailure(eventIndex, event, 'finish', finished.error);
  const submitted = context.queue.submit([finished.value]);
  return submitted.ok ? ok(undefined) : eventFailure(eventIndex, event, 'submit', submitted.error);
}

async function seedTextureInitialData(
  context: ReplayExecutionContext,
  texture: import('@forgeax/engine-rhi').Texture,
  event: Extract<RhiCallEvent, { kind: 'createTexture' }>,
  resource: BootstrapResource,
  bootstrapIndex: number,
): Promise<Result<void, RhiDebugError>> {
  const extent = projectTextureExtent(event.desc.size);
  if (extent === undefined)
    return eventFailure(
      -bootstrapIndex - 1,
      event,
      'lookup',
      'the texture descriptor has invalid dimensions',
    );
  const layout = computeTextureLayout(
    event.desc.format,
    extent.width,
    extent.height,
    extent.layerCount,
    event.desc.mipLevelCount ?? 1,
  );
  if (layout === undefined) {
    return eventFailure(
      -bootstrapIndex - 1,
      event,
      'lookup',
      `texture format '${event.desc.format}' has no known bootstrap byte layout`,
    );
  }
  for (const slice of resource.initialData) {
    const initial = bootstrapBlob(context.tape, slice, event, -bootstrapIndex - 1);
    if (!initial.ok) return initial;
    const bytes = initial.value;
    if (bytes.byteLength !== layout.totalBytes) {
      return eventFailure(
        -bootstrapIndex - 1,
        event,
        'lookup',
        `texture initialData has ${bytes.byteLength} bytes; expected ${layout.totalBytes}`,
      );
    }
    if (event.desc.format === 'depth32float') {
      const restored = await seedDepthInitialData(
        context,
        texture,
        event,
        extent,
        bytes,
        layout,
        bootstrapIndex,
      );
      if (!restored.ok) return restored;
      continue;
    }
    for (const subresource of layout.slices) {
      const rowBytes = Math.ceil(subresource.width / layout.blockWidth) * layout.bytesPerBlock;
      const rowCount = Math.ceil(subresource.height / layout.blockHeight);
      const subresourceBytes = bytes.subarray(
        subresource.byteOffset,
        subresource.byteOffset + subresource.byteLength,
      );
      const written = context.queue.writeTexture(
        {
          texture,
          mipLevel: subresource.mip,
          origin: { x: 0, y: 0, z: subresource.layer },
          aspect: 'all',
        } as never,
        subresourceBytes,
        { offset: 0, bytesPerRow: rowBytes, rowsPerImage: rowCount },
        {
          width: Math.ceil(subresource.width / layout.blockWidth) * layout.blockWidth,
          height: Math.ceil(subresource.height / layout.blockHeight) * layout.blockHeight,
          depthOrArrayLayers: 1,
        },
      );
      if (!written.ok) {
        return eventFailure(-bootstrapIndex - 1, event, 'write', written.error);
      }
    }
  }
  return ok(undefined);
}

const SEED_DEPTH_WGSL = `
@group(0) @binding(0) var savedDepth: texture_2d<f32>;
@vertex fn vs(@builtin(vertex_index) index: u32) -> @builtin(position) vec4<f32> {
  let p = array<vec2<f32>, 3>(vec2<f32>(-1,-1), vec2<f32>(3,-1), vec2<f32>(-1,3));
  return vec4<f32>(p[index],0,1);
}
@fragment fn fs(@builtin(position) p: vec4<f32>) -> @builtin(frag_depth) f32 {
  return textureLoad(savedDepth, vec2<i32>(p.xy), 0).r;
}`;

async function seedDepthInitialData(
  context: ReplayExecutionContext,
  texture: Texture,
  event: Extract<RhiCallEvent, { kind: 'createTexture' }>,
  extent: { readonly width: number; readonly height: number; readonly layerCount: number },
  bytes: Uint8Array,
  layout: TextureLayout,
  bootstrapIndex: number,
): Promise<Result<void, RhiDebugError>> {
  const { device } = context;
  let upload: Texture | undefined;
  try {
    upload = device
      .createTexture({
        size: { width: extent.width, height: extent.height, depthOrArrayLayers: extent.layerCount },
        format: 'r32float',
        mipLevelCount: event.desc.mipLevelCount ?? 1,
        usage: 0x06,
      })
      .unwrap();
    const groupLayout = device
      .createBindGroupLayout({
        entries: [
          {
            binding: 0,
            visibility: 2,
            texture: { sampleType: 'unfilterable-float', viewDimension: '2d', multisampled: false },
          },
        ],
      })
      .unwrap();
    const pipelineLayout = device
      .createPipelineLayout({ bindGroupLayouts: [groupLayout] })
      .unwrap();
    const shader = (
      await context.createShaderModule(device, {
        code: SEED_DEPTH_WGSL,
        label: 'rhi-debug-seed-depth',
      })
    ).unwrap();
    const pipeline = device
      .createRenderPipeline({
        layout: pipelineLayout,
        vertex: { module: shader, entryPoint: 'vs', buffers: [] },
        fragment: { module: shader, entryPoint: 'fs', targets: [] },
        depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'always' },
      })
      .unwrap();
    const encoder = device.createCommandEncoder({ label: 'rhi-debug-seed-depth' }).unwrap();
    for (const slice of layout.slices) {
      device.queue
        .writeTexture(
          { texture: upload, mipLevel: slice.mip, origin: { x: 0, y: 0, z: slice.layer } },
          bytes.subarray(slice.byteOffset, slice.byteOffset + slice.byteLength),
          { bytesPerRow: slice.width * 4, rowsPerImage: slice.height },
          { width: slice.width, height: slice.height, depthOrArrayLayers: 1 },
        )
        .unwrap();
      const view = {
        dimension: '2d' as const,
        baseMipLevel: slice.mip,
        mipLevelCount: 1,
        baseArrayLayer: slice.layer,
        arrayLayerCount: 1,
      };
      const source = device.createTextureView(upload, view).unwrap();
      const destination = device
        .createTextureView(texture, { ...view, aspect: 'depth-only' })
        .unwrap();
      const group = device
        .createBindGroup({
          layout: groupLayout,
          entries: [{ binding: 0, resource: { kind: 'textureView', value: source } }],
        })
        .unwrap();
      const pass = encoder.beginRenderPass({
        colorAttachments: [],
        depthStencilAttachment: {
          view: destination,
          depthLoadOp: 'clear',
          depthStoreOp: 'store',
          depthClearValue: 0,
        },
      });
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, group);
      pass.draw(3);
      pass.end();
    }
    device.queue.submit([encoder.finish().unwrap()]).unwrap();
    await device.queue.onSubmittedWorkDone();
    return ok(undefined);
  } catch (cause) {
    return eventFailure(-bootstrapIndex - 1, event, 'write', cause);
  } finally {
    if (upload !== undefined) device.destroyTexture(upload);
  }
}

function positionError(requested: number, available: number): Result<never, RhiDebugError> {
  return debugFailure('replay-position-invalid', {
    requested,
    available,
  });
}

async function readWorkAttachment(
  context: ReplayExecutionContext,
  outputs: readonly WorkOutput[],
): Promise<Result<ReplayReadbackResult, RhiDebugError>> {
  const selected =
    outputs.find((output) => output.role === 'color') ??
    outputs.find((output) => output.role === 'depth') ??
    outputs.find((output) => output.role === 'storage-texture');
  if (selected === undefined) {
    return debugFailure('readback-unsupported', {
      stage: 'readback',
      reason: 'work has no color, depth or storage texture output',
    });
  }
  return readOutput(context, selected.request);
}

function readOutput(
  context: ReplayExecutionContext,
  request: WorkOutput['request'],
): Promise<Result<ReplayReadbackResult, RhiDebugError>> {
  return readReplayResource(
    context.device,
    context.table,
    request.resourceId,
    request.subresource,
    context.createShaderModule,
  );
}

function withWork(
  read: Result<ReplayReadbackResult, RhiDebugError>,
  workIndex: number,
): Result<ReplayReadbackResult, RhiDebugError> {
  if (!read.ok) return read;
  return ok({
    ...read.value,
    provenance: { ...read.value.provenance, selectedWorkIndex: workIndex },
  });
}

export interface WorkOutput {
  readonly name: string;
  readonly role: 'color' | 'depth' | 'storage-buffer' | 'storage-texture';
  readonly request: BatchReadRequest;
}

/** Every resource the work can write, as reads of its post-work state. */
export function workOutputs(work: WorkEntry): readonly WorkOutput[] {
  const outputs: WorkOutput[] = [];
  const attachments = work.attachments;
  for (const [slot, viewId] of attachments?.colorViewHandleIds.entries() ?? []) {
    const resolve = attachments?.colorResolveViewHandleIds[slot] ?? null;
    const depthSlice = resolve === null ? (attachments?.colorDepthSlices[slot] ?? null) : null;
    outputs.push({
      name: `color${slot}`,
      role: 'color',
      request: {
        resourceId: resolve ?? viewId,
        workIndex: work.workIndex,
        ...(depthSlice === null ? {} : { subresource: { mipLevel: 0, arrayLayer: depthSlice } }),
      },
    });
  }
  const depth = attachments?.depthStencilViewHandleId ?? null;
  if (depth !== null)
    outputs.push({
      name: 'depth',
      role: 'depth',
      request: {
        resourceId: depth,
        workIndex: work.workIndex,
        subresource: { mipLevel: 0, arrayLayer: 0, aspect: 'depth-only' },
      },
    });
  for (const binding of work.bindings) {
    if (binding.access !== 'write' && binding.access !== 'read-write') continue;
    const request = bindingReadRequest(work, binding.groupIndex, binding.binding);
    if (!request.ok) continue;
    outputs.push({
      name: `@group(${binding.groupIndex})@binding(${binding.binding})`,
      role: binding.resourceKind === 'buffer' ? 'storage-buffer' : 'storage-texture',
      request: request.value,
    });
  }
  return outputs;
}

const IMMUTABLE_CREATE_KINDS = new Set<RhiCallEvent['kind']>([
  'createShaderModule',
  'createRenderPipeline',
  'createComputePipeline',
  'createBindGroupLayout',
  'createPipelineLayout',
  'getBindGroupLayout',
  'createSampler',
]);
const MUTATING_KINDS = new Set<RhiCallEvent['kind']>([
  'writeBuffer',
  'writeTexture',
  'copyExternalImageToTexture',
  'copyBufferToBuffer',
  'copyBufferToTexture',
  'copyTextureToBuffer',
  'copyTextureToTexture',
  'clearBuffer',
  'resolveQuerySet',
  'destroyBuffer',
  'destroyTexture',
  'destroyQuerySet',
]);

function collectStrings(value: unknown, into: Set<string>): void {
  if (typeof value === 'string') into.add(value);
  else if (Array.isArray(value)) for (const item of value) collectStrings(item, into);
  else if (value !== null && typeof value === 'object')
    for (const item of Object.values(value)) collectStrings(item, into);
}

function collectRetainedBootstrap(tape: Tape, touched: ReadonlySet<string>): Set<string> {
  const retained = new Set<string>();
  const textures = new Set<string>();
  for (const resource of tape.bootstrap) {
    if (touched.has(resource.handleId)) continue;
    const desc = (resource.create as { desc?: { usage?: number; format?: string } }).desc;
    const usage = desc?.usage ?? 0;
    if (resource.kind === 'buffer') {
      if ((usage & (0x1 | 0x2 | 0x80 | 0x200)) === 0) retained.add(resource.handleId);
    } else if (resource.kind === 'texture') {
      if (
        (usage & (0x8 | 0x10)) === 0 &&
        !desc?.format?.startsWith('depth') &&
        !desc?.format?.startsWith('stencil')
      ) {
        retained.add(resource.handleId);
        textures.add(resource.handleId);
      }
    } else if (IMMUTABLE_CREATE_KINDS.has(resource.create.kind as RhiCallEvent['kind'])) {
      retained.add(resource.handleId);
    }
  }
  for (const resource of tape.bootstrap) {
    if (resource.kind !== 'texture-view') continue;
    const source = (resource.create as { sourceHandleId?: unknown }).sourceHandleId;
    if (typeof source === 'string' && textures.has(source)) retained.add(resource.handleId);
  }
  return retained;
}

/** Replay objects whose content no recorded event can change; survive replay resets. */
export function retainedReplayHandles(tape: Tape): ReadonlySet<string> {
  const touched = new Set<string>();
  for (const event of tape.events) {
    if (MUTATING_KINDS.has(event.kind)) collectStrings(event, touched);
  }
  const retained = collectRetainedBootstrap(tape, touched);
  for (const event of tape.events) {
    if (!IMMUTABLE_CREATE_KINDS.has(event.kind)) continue;
    const handleId = (event as { handleId?: unknown }).handleId;
    if (typeof handleId === 'string') retained.add(handleId);
  }
  for (const event of [
    ...tape.bootstrap.map((resource) => resource.create as unknown as RhiCallEvent),
    ...tape.events,
  ]) {
    if (event.kind !== 'createBindGroup' || touched.has(event.handleId)) continue;
    if (!retained.has(event.layoutHandleId)) continue;
    if (event.resourceHandleIds.every((id) => id !== undefined && retained.has(id)))
      retained.add(event.handleId);
  }
  return retained;
}

export { type BatchReadRequest, type BatchReadResults, bindingReadRequest } from './batch';
export type {
  BufferReadbackRange,
  ReadbackSubresource,
  ReplayReadbackResult,
  TextureSubresource,
} from './readback';
export type { FrameTiming, MissingTimestampReason, PassTiming } from './timing';
export type {
  BenchmarkConvergence,
  FrameBenchmark,
  MissingPassTimestamps,
  PassBenchmark,
  ReplayAblation,
  ReplayBenchmark,
  ReplayBenchmarkOptions,
  ReplayRestore,
  ReplayRestoreMode,
  ReplayVariantBenchmark,
  TimestampCoverage,
} from './timing-bench';
export type {
  ComparedPass,
  ComparedReplay,
  ReplayComparison,
  ReplayComparisonOptions,
} from './timing-compare';
export * from './timing-confidence';
export type { ReplaySkip } from './timing-plan';
export type { FrameTimes, TimingStats } from './timing-stats';
export type { SteadyRestoreSummary } from './timing-steady';
