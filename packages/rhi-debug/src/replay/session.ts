/// <reference types="@webgpu/types" />

import { err, ok, type Result, textureCompressionFeature } from '@forgeax/engine-types';
import {
  deriveGpuDeviceCapabilitiesSync,
  probeGpuTextureUsage,
  RECORDED_CAPABILITY_KEYS,
  type RecordedDeviceCapabilities,
} from '../capabilities';
import { createRhiDebugError, debugFailure, type RhiDebugError } from '../errors';
import { buildFrameModel, type WorkEntry, type WorkPipeline } from '../frame-model';
import { handleAccess } from '../protocol/event-semantics';
import { buildTapeIndex } from '../protocol/tape-index';
import type { BootstrapResource, RhiCallEvent, Tape } from '../protocol/types';
import {
  type RecordableGPUCommandEncoder,
  type RecordableGPUDevice,
  webgpuRayQueryCaps,
} from '../ray-query';
import { computeTextureLayout, projectTextureExtent, type TextureLayout } from '../texel-layout';
import {
  type BatchHost,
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
import {
  bootstrapBlob,
  compileReplayShaderModule,
  type ReplayShaderCompiler,
} from './execute-support';
import { isCommandClosureEvent, replayThroughWork } from './prefix';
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

export type { ReplayShaderCompiler, ReplayShaderCompilerError } from './execute-support';

export interface ReplayBackend {
  readonly device: GPUDevice;
  readonly createShaderModule?: ReplayShaderCompiler | undefined;
}

export type InspectField = 'bindings' | 'pipeline' | 'pixels' | 'outputs';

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
  readResourceAtWork(
    resourceId: string,
    workIndex: number,
    subresource?: ReadbackSubresource,
    signal?: AbortSignal,
  ): Promise<Result<ReplayReadbackResult, RhiDebugError>>;
  readAtWorks(
    requests: readonly BatchReadRequest[],
    signal?: AbortSignal,
  ): Promise<Result<BatchReadResults, RhiDebugError>>;
  timePasses(signal?: AbortSignal): Promise<Result<FrameTiming, RhiDebugError>>;
  benchmarkPasses(
    options?: ReplayBenchmarkOptions,
    signal?: AbortSignal,
  ): Promise<Result<ReplayBenchmark, RhiDebugError>>;
  compareWith(
    candidate: ReplaySession,
    options?: ReplayComparisonOptions,
    signal?: AbortSignal,
  ): Promise<Result<ReplayComparison, RhiDebugError>>;
  dispose(): Promise<Result<void, RhiDebugError>>;
}

function unwrapGpuDevice(device: unknown): RecordableGPUDevice {
  if (typeof device === 'object' && device !== null && '_nativeGpuDevice' in device) {
    return (device as { readonly _nativeGpuDevice: RecordableGPUDevice })._nativeGpuDevice;
  }
  return device as RecordableGPUDevice;
}

function resolveReplayBackend(input: ReplayBackend | GPUDevice): {
  readonly device: RecordableGPUDevice;
  readonly createShaderModule: ReplayShaderCompiler;
} {
  if ('device' in input && typeof input.device === 'object' && input.device !== null) {
    const compiler = input.createShaderModule;
    return {
      device: unwrapGpuDevice(input.device),
      createShaderModule:
        compiler === undefined
          ? compileReplayShaderModule
          : (dev, desc) => compiler(unwrapGpuDevice(dev), desc),
    };
  }
  return {
    device: unwrapGpuDevice(input),
    createShaderModule: compileReplayShaderModule,
  };
}

interface BootstrapDependencyGraph {
  readonly inDegree: Int32Array;
  readonly dependents: number[][];
  readonly ready: number[];
}

function buildBootstrapDependencyGraph(
  bootstrap: readonly BootstrapResource[],
): BootstrapDependencyGraph {
  const byHandle = new Map<string, number>();
  for (let idx = 0; idx < bootstrap.length; idx++) {
    const resource = bootstrap[idx];
    if (resource !== undefined && !byHandle.has(resource.handleId)) {
      byHandle.set(resource.handleId, idx);
    }
  }
  const inDegree = new Int32Array(bootstrap.length);
  const dependents: number[][] = Array.from({ length: bootstrap.length }, () => []);
  const ready: number[] = [];
  for (let idx = 0; idx < bootstrap.length; idx++) {
    const resource = bootstrap[idx];
    if (resource === undefined) continue;
    const deps = new Set<number>();
    for (const depHandle of handleAccess(resource.create as unknown as RhiCallEvent).read) {
      const depIdx = byHandle.get(depHandle);
      if (depIdx !== undefined && depIdx !== idx) deps.add(depIdx);
    }
    inDegree[idx] = deps.size;
    if (deps.size === 0) ready.push(idx);
    else for (const depIdx of deps) dependents[depIdx]?.push(idx);
  }
  return { inDegree, dependents, ready };
}

function orderBootstrapResources(
  bootstrap: readonly BootstrapResource[],
): readonly { readonly resource: BootstrapResource; readonly bootstrapIndex: number }[] {
  if (bootstrap.length <= 1) {
    return bootstrap.map((resource, bootstrapIndex) => ({ resource, bootstrapIndex }));
  }
  const { inDegree, dependents, ready } = buildBootstrapDependencyGraph(bootstrap);
  const ordered: { readonly resource: BootstrapResource; readonly bootstrapIndex: number }[] = [];
  const emitted = new Uint8Array(bootstrap.length);
  for (let cursor = 0; cursor < ready.length; cursor++) {
    const idx = ready[cursor];
    if (idx === undefined || emitted[idx] === 1) continue;
    emitted[idx] = 1;
    const resource = bootstrap[idx];
    if (resource !== undefined) ordered.push({ resource, bootstrapIndex: idx });
    for (const readerIdx of dependents[idx] ?? []) {
      const next = (inDegree[readerIdx] ?? 1) - 1;
      inDegree[readerIdx] = next;
      if (next === 0) ready.push(readerIdx);
    }
  }
  for (let idx = 0; idx < bootstrap.length; idx++) {
    if (emitted[idx] === 1) continue;
    const resource = bootstrap[idx];
    if (resource !== undefined) ordered.push({ resource, bootstrapIndex: idx });
  }
  return ordered;
}

export async function openReplay(
  tape: Tape,
  backendOrDevice: ReplayBackend | GPUDevice,
): Promise<Result<ReplaySession, RhiDebugError>> {
  const backend = resolveReplayBackend(backendOrDevice);
  const capabilityFailure = await checkCapabilities(tape, backend.device);
  if (capabilityFailure !== undefined) return err(capabilityFailure);

  const index = buildTapeIndex(tape);
  const model = buildFrameModel(tape);
  const retained = retainedReplayHandles(tape);
  const orderedBootstrap = orderBootstrapResources(tape.bootstrap);
  const table = new ResourceTable(0);
  let disposed = false;
  let prepared = false;
  let kept: Set<string> | undefined;
  let steady: SteadySnapshot | undefined;
  let operationQueue: Promise<unknown> = Promise.resolve();

  const serialize = <T>(run: () => Promise<T>): Promise<T> => {
    const next = operationQueue.then(run, run);
    operationQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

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
    if (steady !== undefined) destroySteadySnapshot(steady);
    steady = undefined;
    kept = undefined;
    prepared = false;
    return table.reset(retained);
  };

  const prepare = async (): Promise<Result<void, RhiDebugError>> => {
    if (prepared) return ok(undefined);
    const activeRetained = kept ?? retained;
    for (const { resource, bootstrapIndex } of orderedBootstrap) {
      if (activeRetained.has(resource.handleId) && table.get(resource.handleId) !== undefined) {
        continue;
      }
      const created = await executeBootstrapResource(
        context,
        resource,
        bootstrapIndex,
        kept !== undefined,
      );
      if (!created.ok) return created;
      const seeded = await seedBootstrapResource(context, resource, bootstrapIndex);
      if (!seeded.ok) return seeded;
    }
    prepared = true;
    return ok(undefined);
  };

  const host: TimingHost & BatchHost = {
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
    inspectWork(workIndex, fields, signal) {
      if (disposed || signal?.aborted)
        return Promise.resolve(positionError(workIndex, index.works.length));
      return serialize(async () => {
        if (disposed || signal?.aborted) return positionError(workIndex, index.works.length);
        const work = index.works[workIndex];
        const modelWork = model.works[workIndex];
        if (work === undefined || modelWork === undefined) {
          return positionError(workIndex, index.works.length);
        }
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
        if (fields?.includes('outputs')) {
          for (const { request, ...output } of outputs) {
            outputReads.push({
              ...output,
              result: withWork(await readOutput(context, request), work.workIndex),
            });
          }
        }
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
      });
    },
    readResource(resourceId, subresource, signal) {
      if (disposed) return Promise.resolve(positionError(-1, 0));
      if (signal?.aborted) {
        return Promise.resolve(
          debugFailure('readback-failed', {
            stage: 'readback',
            cause: 'readback was aborted',
          }),
        );
      }
      return serialize(async () => {
        if (disposed) return positionError(-1, 0);
        if (signal?.aborted) {
          return debugFailure('readback-failed', {
            stage: 'readback',
            cause: 'readback was aborted',
          });
        }
        const ready = await resetAndPrepare();
        if (!ready.ok) return ready;
        return readOutput(context, { resourceId, ...(subresource ? { subresource } : {}) });
      });
    },
    readResourceAtWork(resourceId, workIndex, subresource, signal) {
      if (disposed) return Promise.resolve(positionError(workIndex, index.works.length));
      if (signal?.aborted) {
        return Promise.resolve(
          debugFailure('readback-failed', {
            stage: 'readback',
            cause: 'readback was aborted',
          }),
        );
      }
      return serialize(async () => {
        if (disposed) return positionError(workIndex, index.works.length);
        if (signal?.aborted) {
          return debugFailure('readback-failed', {
            stage: 'readback',
            cause: 'readback was aborted',
          });
        }
        const work = index.works[workIndex];
        if (work === undefined || model.works[workIndex] === undefined) {
          return positionError(workIndex, index.works.length);
        }
        const ready = await resetAndPrepare();
        if (!ready.ok) return ready;
        const replayed = await replayThroughWork(context, index, work, retained, signal);
        if (!replayed.ok) return replayed;
        return withWork(
          await readOutput(context, { resourceId, ...(subresource ? { subresource } : {}) }),
          work.workIndex,
        );
      });
    },
    readAtWorks(requests, signal) {
      if (disposed) return Promise.resolve(positionError(-1, index.works.length));
      return serialize(async () => {
        if (disposed) return positionError(-1, index.works.length);
        return readAtWorks(host, requests, signal);
      });
    },
    timePasses(signal) {
      if (disposed) return Promise.resolve(positionError(-1, index.works.length));
      return serialize(async () => {
        if (disposed) return positionError(-1, index.works.length);
        return timeReplayPasses(host, signal);
      });
    },
    benchmarkPasses(options, signal) {
      if (disposed) return Promise.resolve(positionError(-1, index.works.length));
      return serialize(async () => {
        if (disposed) return positionError(-1, index.works.length);
        return benchmarkReplayPasses(host, options, signal);
      });
    },
    compareWith(candidate, options, signal) {
      if (disposed) return Promise.resolve(positionError(-1, index.works.length));
      return serialize(async () => {
        if (disposed) return positionError(-1, index.works.length);
        return compareReplays(session, candidate, options, signal);
      });
    },
    dispose() {
      if (disposed) return Promise.resolve(ok(undefined));
      return serialize(async () => {
        if (disposed) return ok(undefined);
        if (steady !== undefined) destroySteadySnapshot(steady);
        steady = undefined;
        const result = table.dispose();
        disposed = true;
        prepared = false;
        return result;
      });
    },
  };

  registerTimingHost(session, host);
  return ok(session);
}

const FLOAT_PROBE_SPECS = {
  rgba16floatRenderable: ['rgba16float', 0x14],
  rgba32floatRenderable: ['rgba32float', 0x14],
  rgba16floatStorage: ['rgba16float', 0x0c],
  rgba32floatStorage: ['rgba32float', 0x0c],
} as const;

async function checkCapabilities(
  tape: Tape,
  device: RecordableGPUDevice,
): Promise<RhiDebugError | undefined> {
  const rayQuery = webgpuRayQueryCaps(device);
  if (!rayQuery.supported && usesAccelerationStructures(tape)) {
    return createRhiDebugError('replay-capability-mismatch', {
      stage: 'replay',
      cause: `tape builds acceleration structures; replay device caps.rayQuery is unsupported (${rayQuery.reason})`,
    });
  }
  const features = (device.features ?? new Set<string>()) as ReadonlySet<string>;
  const missingFeatures = [...requiredReplayDescriptorFeatures(tape)].filter(
    (feature) => !features.has(feature),
  );
  if (missingFeatures.length > 0) {
    return createRhiDebugError('replay-capability-mismatch', {
      stage: 'replay',
      cause: `missing device features: ${missingFeatures.join(', ')}`,
    });
  }
  const recorded = tape.header.rhiCaps;
  const required = requiredReplayCapabilities(tape);
  const derived: Record<string, unknown> = {
    ...deriveGpuDeviceCapabilitiesSync(device),
    ...((device as { readonly __replayCapabilities?: Partial<RecordedDeviceCapabilities> })
      .__replayCapabilities ?? {}),
  };
  const overrides = (
    device as { readonly __replayCapabilities?: Partial<RecordedDeviceCapabilities> }
  ).__replayCapabilities;
  for (const [key, [format, usage]] of Object.entries(FLOAT_PROBE_SPECS)) {
    if (
      required.has(key) &&
      (recorded as Record<string, unknown>)[key] === true &&
      overrides?.[key as keyof RecordedDeviceCapabilities] === undefined
    ) {
      derived[key] = await probeGpuTextureUsage(device, format, usage);
    }
  }
  const missing = Object.entries(recorded).filter(([key, value]) => {
    if (value !== true || (!required.has(key) && RECORDED_CAPABILITY_KEYS.has(key))) return false;
    return derived[key] !== true;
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
  const replayEvent =
    event.kind === 'createBuffer'
      ? { ...event, desc: { ...event.desc, mappedAtCreation: resource.initialData.length > 0 } }
      : event;
  return executeEvent(context, replayEvent, -bootstrapIndex - 1);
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
  const buffer = entry.resource.value;
  if (typeof buffer.getMappedRange !== 'function' || typeof buffer.unmap !== 'function') {
    return eventFailure(
      -bootstrapIndex - 1,
      event,
      'write',
      'bootstrap buffer mapping is unavailable on the replay backend',
    );
  }
  try {
    const range = buffer.getMappedRange();
    const target = new Uint8Array(range);
    for (const slice of resource.initialData) {
      const bytes = bootstrapBlob(context.tape, slice, event, -bootstrapIndex - 1);
      if (!bytes.ok) return bytes;
      if (slice.byteLength > target.byteLength) {
        return eventFailure(-bootstrapIndex - 1, event, 'write', 'initialData exceeds buffer size');
      }
      target.set(bytes.value);
    }
  } catch (cause) {
    return eventFailure(-bootstrapIndex - 1, event, 'write', cause);
  } finally {
    try {
      buffer.unmap();
    } catch {
      // Ignore unmap errors on lost/destroyed buffers.
    }
  }
  return ok(undefined);
}

function rebuildBootstrapAccelerationStructure(
  context: ReplayExecutionContext,
  event: Extract<RhiCallEvent, { kind: 'createBlas' | 'createTlas' }>,
  bootstrapIndex: number,
): Result<void, RhiDebugError> {
  const eventIndex = -bootstrapIndex - 1;
  let encoder: RecordableGPUCommandEncoder;
  try {
    encoder = context.device.createCommandEncoder({
      label: 'rhi-debug:bootstrap-as-build',
    }) as RecordableGPUCommandEncoder;
  } catch (cause) {
    return eventFailure(eventIndex, event, 'encode', cause);
  }
  const encoded =
    event.kind === 'createBlas'
      ? encodeAccelerationStructureBuild(
          context,
          encoder,
          event.build === undefined ? [] : [{ blasHandleId: event.handleId, ...event.build }],
          [],
          event,
          eventIndex,
        )
      : encodeAccelerationStructureBuild(
          context,
          encoder,
          [],
          event.build === undefined ? [] : [{ tlasHandleId: event.handleId, ...event.build }],
          event,
          eventIndex,
        );
  if (!encoded.ok) return encoded;
  try {
    const finished = encoder.finish();
    context.queue.submit([finished]);
    return ok(undefined);
  } catch (cause) {
    return eventFailure(eventIndex, event, 'submit', cause);
  }
}

async function seedTextureInitialData(
  context: ReplayExecutionContext,
  texture: GPUTexture,
  event: Extract<RhiCallEvent, { kind: 'createTexture' }>,
  resource: BootstrapResource,
  bootstrapIndex: number,
): Promise<Result<void, RhiDebugError>> {
  const extent = projectTextureExtent(event.desc.size);
  if (extent === undefined) {
    return eventFailure(
      -bootstrapIndex - 1,
      event,
      'lookup',
      'the texture descriptor has invalid dimensions',
    );
  }
  const layout = computeTextureLayout(
    event.desc.format,
    extent.width,
    extent.height,
    extent.layerCount,
    event.desc.mipLevelCount ?? 1,
    event.desc.dimension,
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
      try {
        context.queue.writeTexture(
          {
            texture,
            mipLevel: subresource.mip,
            origin: { x: 0, y: 0, z: subresource.layer },
            aspect: 'all',
          },
          subresourceBytes as Uint8Array<ArrayBuffer>,
          { offset: 0, bytesPerRow: rowBytes, rowsPerImage: rowCount },
          {
            width: Math.ceil(subresource.width / layout.blockWidth) * layout.blockWidth,
            height: Math.ceil(subresource.height / layout.blockHeight) * layout.blockHeight,
            depthOrArrayLayers: 1,
          },
        );
      } catch (cause) {
        return eventFailure(-bootstrapIndex - 1, event, 'write', cause);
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
  texture: GPUTexture,
  event: Extract<RhiCallEvent, { kind: 'createTexture' }>,
  extent: { readonly width: number; readonly height: number; readonly layerCount: number },
  bytes: Uint8Array,
  layout: TextureLayout,
  bootstrapIndex: number,
): Promise<Result<void, RhiDebugError>> {
  const { device } = context;
  let upload: GPUTexture | undefined;
  try {
    upload = device.createTexture({
      size: { width: extent.width, height: extent.height, depthOrArrayLayers: extent.layerCount },
      format: 'r32float',
      mipLevelCount: event.desc.mipLevelCount ?? 1,
      usage: 0x06,
    });
    const groupLayout = device.createBindGroupLayout({
      entries: [
        {
          binding: 0,
          visibility: 2,
          texture: { sampleType: 'unfilterable-float', viewDimension: '2d', multisampled: false },
        },
      ],
    });
    const pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [groupLayout] });
    const compiled = await context.createShaderModule(device, {
      code: SEED_DEPTH_WGSL,
      label: 'rhi-debug-seed-depth',
    });
    if (!compiled.ok) {
      return eventFailure(-bootstrapIndex - 1, event, 'write', compiled.error);
    }
    const pipeline = device.createRenderPipeline({
      layout: pipelineLayout,
      vertex: { module: compiled.value, entryPoint: 'vs', buffers: [] },
      fragment: { module: compiled.value, entryPoint: 'fs', targets: [] },
      depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'always' },
    });
    const encoder = device.createCommandEncoder({ label: 'rhi-debug-seed-depth' });
    for (const slice of layout.slices) {
      device.queue.writeTexture(
        { texture: upload, mipLevel: slice.mip, origin: { x: 0, y: 0, z: slice.layer } },
        bytes.subarray(
          slice.byteOffset,
          slice.byteOffset + slice.byteLength,
        ) as Uint8Array<ArrayBuffer>,
        { bytesPerRow: slice.width * 4, rowsPerImage: slice.height },
        { width: slice.width, height: slice.height, depthOrArrayLayers: 1 },
      );
      const view: GPUTextureViewDescriptor = {
        dimension: '2d',
        baseMipLevel: slice.mip,
        mipLevelCount: 1,
        baseArrayLayer: slice.layer,
        arrayLayerCount: 1,
      };
      const source = upload.createView(view);
      const destination = texture.createView({ ...view, aspect: 'depth-only' });
      const group = device.createBindGroup({
        layout: groupLayout,
        entries: [{ binding: 0, resource: source }],
      });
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
    device.queue.submit([encoder.finish()]);
    await device.queue.onSubmittedWorkDone();
    return ok(undefined);
  } catch (cause) {
    return eventFailure(-bootstrapIndex - 1, event, 'write', cause);
  } finally {
    upload?.destroy();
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
  return readReplayResource(context.device, context.table, request.resourceId, request.subresource);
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
  if (depth !== null) {
    outputs.push({
      name: 'depth',
      role: 'depth',
      request: {
        resourceId: depth,
        workIndex: work.workIndex,
        subresource: { mipLevel: 0, arrayLayer: 0, aspect: 'depth-only' },
      },
    });
  }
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
  'destroyBuffer',
  'destroyTexture',
  'destroyQuerySet',
]);

function collectStrings(value: unknown, into: Set<string>): void {
  if (typeof value === 'string') into.add(value);
  else if (Array.isArray(value)) for (const item of value) collectStrings(item, into);
  else if (value !== null && typeof value === 'object') {
    for (const item of Object.values(value)) collectStrings(item, into);
  }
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

export function retainedReplayHandles(tape: Tape): ReadonlySet<string> {
  const touched = new Set<string>();
  for (const event of tape.events) {
    if (MUTATING_KINDS.has(event.kind) || isCommandClosureEvent(event)) {
      collectStrings(event, touched);
    }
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
    if (event.resourceHandleIds.every((id) => id !== undefined && retained.has(id))) {
      retained.add(event.handleId);
    }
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
