import {
  nativeBindGroupEntry,
  projectWebGpuDescriptor,
} from '@forgeax/engine-rhi/webgpu-dictionaries';
// @forgeax/engine-rhi-webgpu/src/device - WebGPU GPUDevice -> RhiDevice thin shim.
//
// Iron laws (README + AGENTS.md "## RHI / WebGPU"):
// - spec-aligned: 5 + 4 descriptor field names match GPUDevice.createX byte-for-byte.
// - `?: T | undefined` + `'x' in src` guard distinguishes "missing" vs
//   "explicit undefined" (research F-3 anti-pattern 2 / hard-constraint 10).
// - opaque handle: RhiDevice.createX returns Result.ok(handle); the handle
//   internally references the GPU resource but exposes only a brand-only
//   opaque shape (research R5).
// - capability-gated: caps / features / limits exposed independently as
//   readonly layers (charter proposition 5).
// - device.lost two-track: spec Promise passthrough + engine-layer
//   LostListenerRegistry (R2 mitigation / research F-4); this package only
//   exposes the spec Promise without a second cache.
//
// w3 / w5 / w6 (feat-20260508-rhi-surface-completion, co-commit):
// - createCommandEncoder + 12 RhiCommandEncoder spec methods plus the
//   ForgeAX encodeEmptyComputePass compound operation + 3 mixin (w3)
// - Shared draw/binding commands, pass state, queries and immutable bundles
// - Queue.submit / writeBuffer real implementation + bounds validation (w6)
//
// co-commit reason: w3, w5, w6 each modify both `@forgeax/engine-rhi/src/index.ts`
// and `@forgeax/engine-rhi-webgpu/src/device.ts`; the encoder lifecycle (D-S3
// templates 1 + 2) couples render-pass end() to command-encoder finish(),
// so independent commits would leave the interface and shim inconsistent
// between commits.

/// <reference types="@webgpu/types" />

import type {
  BindGroup,
  BindGroupDescriptor,
  BindGroupLayout,
  BindGroupLayoutDescriptor,
  Buffer,
  BufferDescriptor,
  CanvasConfiguration,
  CommandBuffer,
  CommandEncoderDescriptor,
  ComputePassDescriptor,
  ComputePipeline,
  ComputePipelineDescriptor,
  ExternalImageTextureDestination,
  PipelineLayout,
  PipelineLayoutDescriptor,
  QuerySet,
  QuerySetDescriptor,
  RenderBundle,
  RenderBundleDescriptor,
  RenderBundleEncoderDescriptor,
  RenderPassDescriptor,
  RenderPipeline,
  RenderPipelineDescriptor,
  Result,
  RhiAdapterInfo,
  RhiCanvasContext,
  RhiCaps,
  RhiCommandEncoder,
  RhiComputePassEncoder,
  RhiDevice,
  RhiError,
  RhiFeatures,
  RhiLimits,
  RhiQueue,
  RhiRenderBundleEncoder,
  RhiRenderCommands,
  RhiRenderPassEncoder,
  Sampler,
  SamplerDescriptor,
  TexelCopyBufferInfo,
  TexelCopyTextureInfo,
  Texture,
  TextureDescriptor,
  TextureView,
  TextureViewDescriptor,
} from '@forgeax/engine-rhi';
import {
  commandEncoderFinished,
  createQueueCompletionHold,
  err,
  ok,
  queueSubmitFailed,
  queueWriteBufferOutOfBounds,
  RhiError as RhiErrorClass,
  rayQueryUnsupported,
  readBufferWriteRange,
  renderPassNotEnded,
  validateRayQueryBindGroupLayout,
  validateRayQueryBufferUsage,
} from '@forgeax/engine-rhi';
import {
  probeOptionalFloatFormats,
  UNVERIFIED_FLOAT_TEXTURE_CAPABILITIES,
  type VerifiedFloatTextureCapabilities,
} from '@forgeax/engine-rhi/float-texture-capabilities';
import { WebGpuBuffer } from './buffer';
import { COMMAND_COUNTS } from './command-counts';
import { probeR32FloatCapability } from './internal/r32float-capability';
import {
  hasExternalTextureCapability,
  importExternalTexture,
  validateImportedTexture,
} from './internal/texture-import';
import { WebGpuPipelineLibrary } from './pipeline-library';
import { WebGpuAccelerationStructures, webgpuRayQueryCaps } from './ray-query';

const errorMessage = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);

function runtimeErr(expected: string, hint: string): Result<never, RhiError> {
  return err(RhiErrorClass.runtimeFailure(expected, hint));
}

function tryRuntime<T>(expected: string, op: string, fn: () => T): Result<T, RhiError> {
  try {
    return ok(fn());
  } catch (e) {
    return runtimeErr(expected, `${op} raised: ${errorMessage(e)}`);
  }
}

function createSyncPipeline<T>(kind: 'render' | 'compute', create: () => T): Result<T, RhiError> {
  try {
    return ok(create());
  } catch (e) {
    const message = errorMessage(e);
    if (/compile|shader|wgsl/i.test(message)) {
      return err(
        new RhiErrorClass({
          code: 'shader-compile-failed',
          expected:
            kind === 'render'
              ? 'render shader modules + entry points to be valid'
              : 'compute shader module + entry point to be valid',
          hint: `compile error: ${message}`,
        }),
      );
    }
    const op = kind === 'render' ? 'createRenderPipeline' : 'createComputePipeline';
    return runtimeErr(`underlying GPUDevice.${op} to succeed`, `${op} raised: ${message}`);
  }
}

function createAsyncPipeline<T>(
  pipelineLibrary: WebGpuPipelineLibrary,
  kind: 'render' | 'compute',
  create: () => unknown,
): Result<T, RhiError> | Promise<Result<T, RhiError>> {
  const failed = (cause: unknown): Result<T, RhiError> => {
    const reason =
      cause !== null && typeof cause === 'object' && 'reason' in cause ? cause.reason : undefined;
    return err(
      new RhiErrorClass({
        code: reason === 'validation' ? 'rhi-descriptor-invalid' : 'webgpu-runtime-error',
        expected: `WebGPU ${kind} pipeline compilation to complete successfully`,
        hint: errorMessage(cause),
      }),
    );
  };
  try {
    const completion = create();
    // forgeax-async-whitelist: dom-native - only a completed device recipe can return immediately.
    return completion instanceof Promise
      ? completion.then(
          (pipeline) => ok(pipeline as T),
          async (cause: unknown) => {
            const lost = await pipelineLibrary.lossAfterFailure();
            return lost === undefined ? failed(cause) : err(lost);
          },
        )
      : ok(completion as T);
  } catch (cause) {
    return failed(cause);
  }
}

/** Spec normative upper bound on QuerySet.count (research §1.3 device timeline step 1). */
const QUERY_SET_COUNT_LIMIT = 4096;

/**
 * RhiDevice -> raw GPUDevice reverse lookup table (fix-f3).
 *
 * After RhiDevice.createShaderModule was removed, the top-level async
 * `createShaderModule(device, desc)` entry point needs to reach the
 * underlying GPUDevice. The WeakMap keeps the public RhiDevice surface clean
 * (no internal field) and clears automatically when the device is GC'd
 * (charter proposition 5 consistent abstraction).
 *
 * Buffer metadata and command dependency WeakMaps
 * track information needed for validation and submission lifetime.
 */
const RAW_DEVICE_MAP: WeakMap<RhiDevice, GPUDevice> = new WeakMap();
const PIPELINE_LIBRARY_MAP = new WeakMap<RhiDevice, WebGpuPipelineLibrary>();

export function pipelineLibraryFor(device: RhiDevice): WebGpuPipelineLibrary | undefined {
  return PIPELINE_LIBRARY_MAP.get(device);
}
const DISPOSED_DEVICE_SET: WeakSet<RhiDevice> = new WeakSet();
const RAW_DEVICE_GENERATION_MAP: WeakMap<GPUDevice, number> = new WeakMap();
const R32FLOAT_PROBE_CACHE: WeakMap<
  RhiDevice,
  Promise<Result<import('@forgeax/engine-rhi').RhiTextureFormatCapabilityReceipt, RhiError>>
> = new WeakMap();
let NEXT_DEVICE_GENERATION = 1;
/**
 * Texture metadata tracked by the shim for createTextureView fast-path
 * cross-resource validation (research §1.1):
 *   - format / viewFormats: format must be in (format ∪ viewFormats).
 *   - usage: createTextureView usage must be a subset of source usage.
 *
 * The shim records these at createTexture time; createTextureView reads them
 * before forwarding to the raw GPU. spec rationale: GPUTexture exposes
 * `.format` / `.usage` etc. as readonly fields, but `.viewFormats` is not
 * surfaced as a runtime field on GPUTexture in @webgpu/types v0.1.69 — the
 * shim must remember it from the descriptor.
 */
interface TextureMeta {
  readonly format: GPUTextureFormat;
  readonly usage: GPUTextureUsageFlags;
  readonly viewFormats: readonly GPUTextureFormat[];
  /**
   * Per-handle lifecycle marker for `RhiDevice.destroyTexture` fail-fast
   * (feat-20260612 D-7). Mutated to `true` by the first successful
   * `destroyTexture(tex)` call; a second destroy on the same handle reads
   * the flag and surfaces `Result.err({ code: 'destroy-after-destroy' })`
   * rather than forwarding to the underlying spec idempotent void.
   */
  destroyed: boolean;
  /** Caller-owned texture from importTexture: destroy releases bookkeeping only. */
  readonly borrowed?: true;
}
const TEXTURE_META_MAP: WeakMap<Texture, TextureMeta> = new WeakMap();

// The public query handle is the native object. Only ownership and destruction need tracking.
const querySetDestroyed = new WeakMap<QuerySet, boolean>();

function nativeQuerySet(querySet: QuerySet): GPUQuerySet {
  return querySet as unknown as GPUQuerySet;
}

function queryCountLimit(querySet: QuerySet): number {
  const count = querySetDestroyed.has(querySet) ? nativeQuerySet(querySet).count : undefined;
  return typeof count === 'number' ? count : Number.MAX_SAFE_INTEGER;
}

/** GPUBufferUsage.QUERY_RESOLVE bit (W3C WebGPU §3.5.2 GPUBufferUsage). */
const BUFFER_USAGE_QUERY_RESOLVE = 0x200;
/** Spec normative resolve alignment (research §2.3 step 6 +
 *  kQueryResolveAlignment in dawn). */
const QUERY_RESOLVE_ALIGNMENT = 256;

/**
 * Get the underlying GPUDevice associated with a RhiDevice.
 *
 * @internal
 *
 * Single-point escape hatch (D-S1 / feat-20260508-rhi-surface-completion).
 * The `_internal_` prefix + `@internal` JSDoc tag mark this as engine-internal
 * plumbing; the only sanctioned consumer is
 * `apps/hello/triangle/src/main.ts:96` which threads the raw GPUDevice into
 * the host's internal canvas-device configuration slot so the canvas
 * `GPUCanvasContext.configure({device})` slot keeps working
 * (GPUCanvasContext is outside the RHI surface). Every other engine path
 * goes through the RHI interface.
 *
 * Future: deprecated once `feat-future-rhi-adapter-surface` lands a
 * `RhiCanvasContext` abstraction; this function will be removed at that
 * closure. AC-08 grep gate keeps further callers out via word-boundary
 * `\bgetRawDevice\b` allow-list (see apps/hello/triangle/scripts/ac-08-grep-gate.mjs).
 */
export function _internal_getRawDevice(device: RhiDevice): GPUDevice | undefined {
  return RAW_DEVICE_MAP.get(device);
}

/** Release a raw device acquired for one Renderer generation. */
export function disposeDevice(device: RhiDevice): void {
  const rawDevice = RAW_DEVICE_MAP.get(device);
  if (rawDevice === undefined || DISPOSED_DEVICE_SET.has(device)) return;
  PIPELINE_LIBRARY_MAP.get(device)?.dispose();
  rawDevice.destroy();
  DISPOSED_DEVICE_SET.add(device);
}

/** Derive feature, limit, and verified texture capability fields for one device. */
function timestampPeriodOf(rawDevice: GPUDevice): number {
  const period = (rawDevice as GPUDevice & { readonly timestampPeriod?: unknown }).timestampPeriod;
  return typeof period === 'number' && period > 0 ? period : 1;
}

function deriveCaps(
  rawDevice: GPUDevice,
  features: GPUSupportedFeatures,
  limits: GPUSupportedLimits,
  depthTextureLoad: boolean,
  floatTextureCapabilities: VerifiedFloatTextureCapabilities,
  vertexOnlyRenderBundles: boolean | undefined,
): RhiCaps {
  const has = (name: string): boolean => features.has(name as GPUFeatureName);
  // Texture-compression three-way caps (M4 w26): derived from adapter.features
  // per-compression-format, replacing the single rolled-up boolean.
  // D-8: no hand-assigned true/false literals; all derived via has(...) from
  // the features Set.
  const textureCompressionBc = has('texture-compression-bc');
  const textureCompressionEtc2 = has('texture-compression-etc2');
  const textureCompressionAstc = has('texture-compression-astc');
  // Float texture usages are verified asynchronously at adapter device
  // initialization. Optional usages are gated before their validation probes.
  return {
    backendKind: 'webgpu' as const,
    compute: true, // WebGPU spec mandates compute-pipeline support.
    timestampQuery: has('timestamp-query'),
    // W3C WebGPU resolves timestamps in nanoseconds; a native wgpu GPU resolves raw
    // ticks and publishes their period as `timestampPeriod`.
    timestampPeriodNanoseconds: has('timestamp-query') ? timestampPeriodOf(rawDevice) : null,
    indirectDrawing: true, // WebGPU spec mandates drawIndirect / drawIndexedIndirect.
    ...(vertexOnlyRenderBundles === undefined
      ? {}
      : { nativeVertexOnlyRenderBundles: vertexOnlyRenderBundles }),
    textureCompressionBc,
    textureCompressionEtc2,
    textureCompressionAstc,
    multiDrawIndirect: false, // wgpu native extension; unavailable on WebGPU browser path.
    pushConstants: false, // wgpu native extension; unavailable on WebGPU browser path.
    textureBindingArray: false, // wgpu native extension; unavailable on WebGPU browser path.
    // 4 new fields (D-P3 / R-03 §3.1):
    samplerAliasing: true, // spec mandatory on browser backends.
    firstInstanceIndirect: has('indirect-first-instance'),
    storageBuffer:
      (limits.maxStorageBuffersPerShaderStage ?? 0) > 0 &&
      (limits.maxStorageBuffersInVertexStage ?? limits.maxStorageBuffersPerShaderStage ?? 0) > 0 &&
      (limits.maxStorageBuffersInFragmentStage ?? limits.maxStorageBuffersPerShaderStage ?? 0) > 0,
    storageTexture: (limits.maxStorageTexturesPerShaderStage ?? 0) > 0,
    depthTextureLoad,
    // HDR / filterable caps (feat-20260608 M1):
    ...floatTextureCapabilities,
    ...probeOptionalFloatFormats(rawDevice, features),
    textureImport: true,
    externalTexture: hasExternalTextureCapability(rawDevice),
    maxColorAttachments: limits.maxColorAttachments ?? 4,
    // Browser WebGPU and Dawn expose no acceleration structures; the native
    // wgpu GPU adds the Ray Query extension (./ray-query.ts).
    rayQuery: webgpuRayQueryCaps(rawDevice),
  };
}

/** Command-count fields of one recording lane (see ./command-counts). */
interface RenderCommandLane {
  readonly draws: 'draws' | 'bundleDraws';
  readonly drawVertices: 'drawVertices' | 'bundleDrawVertices';
  readonly pipelineSets: 'pipelineSets' | 'bundlePipelineSets';
  readonly bindGroupSets: 'bindGroupSets' | 'bundleBindGroupSets';
  readonly vertexBufferSets: 'vertexBufferSets' | 'bundleVertexBufferSets';
}
const PASS_LANE: RenderCommandLane = {
  draws: 'draws',
  drawVertices: 'drawVertices',
  pipelineSets: 'pipelineSets',
  bindGroupSets: 'bindGroupSets',
  vertexBufferSets: 'vertexBufferSets',
};
const BUNDLE_LANE: RenderCommandLane = {
  draws: 'bundleDraws',
  drawVertices: 'bundleDrawVertices',
  pipelineSets: 'bundlePipelineSets',
  bindGroupSets: 'bundleBindGroupSets',
  vertexBufferSets: 'bundleVertexBufferSets',
};

// Bundles remain reusable. A finished command buffer hands its dependencies to
// the queue on its one accepted submission. Both retain pipeline recipe metadata.
const bundleDependencies = new WeakMap<GPURenderBundle, object>();
const commandDependencies = new WeakMap<CommandBuffer, object>();

class RecordingDependencies {
  private first: object | null | undefined;
  private many: Set<object> | undefined;

  add(resource: object): void {
    if (this.first === resource || this.first === null) return;
    if (this.first === undefined) this.first = resource;
    else {
      this.many ??= new Set<object>().add(this.first);
      this.many.add(resource);
    }
  }

  /** Detach even when a caller retains an ended pass or its finished encoder. */
  seal(): object | undefined {
    const resources = this.many ?? this.first ?? undefined;
    this.first = null;
    this.many = undefined;
    return resources;
  }
}

/**
 * Shared native draw, binding and debug commands for passes and bundles.
 * Encoders are class instances: one allocation per pass instead of a closure
 * per command, which every recorded pass and bundle paid on every frame.
 */
class WebGpuRenderCommands implements RhiRenderCommands {
  constructor(
    protected readonly rawPass: GPURenderPassEncoder | GPURenderBundleEncoder,
    private readonly lane: RenderCommandLane,
    protected readonly references = new RecordingDependencies(),
  ) {}

  setPipeline(pipeline: RenderPipeline): void {
    COMMAND_COUNTS[this.lane.pipelineSets]++;
    this.references.add(pipeline);
    this.rawPass.setPipeline(pipeline as unknown as GPURenderPipeline);
  }

  setVertexBuffer(
    slot: number,
    buffer: Buffer,
    offset?: number | undefined,
    size?: number | undefined,
  ): void {
    // M5 / w35: resolve forgeax Buffer wrapper to raw GPUBuffer.
    COMMAND_COUNTS[this.lane.vertexBufferSets]++;
    const rawBuf = WebGpuBuffer.native(buffer);
    this.rawPass.setVertexBuffer(slot, rawBuf, offset, size);
  }

  setIndexBuffer(
    buffer: Buffer,
    format: 'uint16' | 'uint32',
    offset?: number | undefined,
    size?: number | undefined,
  ): void {
    // M5 / w35: resolve forgeax Buffer wrapper to raw GPUBuffer.
    const rawBuf = WebGpuBuffer.native(buffer);
    this.rawPass.setIndexBuffer(rawBuf, format, offset, size);
  }

  setBindGroup(
    index: number,
    bindGroup: BindGroup,
    arg3?: readonly number[] | Uint32Array | undefined,
    arg4?: number | undefined,
    arg5?: number | undefined,
  ): void {
    // Two overload forms (D-S4 setBindGroup):
    //   (a) (index, bindGroup, dynamicOffsets?: readonly number[])
    //   (b) (index, bindGroup, dynamicOffsetsData: Uint32Array,
    //        dynamicOffsetsDataStart, dynamicOffsetsDataLength)
    COMMAND_COUNTS[this.lane.bindGroupSets]++;
    if (arg3 instanceof Uint32Array) {
      this.rawPass.setBindGroup(
        index,
        bindGroup as unknown as GPUBindGroup,
        arg3,
        arg4 ?? 0,
        arg5 ?? arg3.length,
      );
    } else if (arg3 === undefined) {
      this.rawPass.setBindGroup(index, bindGroup as unknown as GPUBindGroup);
    } else {
      this.rawPass.setBindGroup(index, bindGroup as unknown as GPUBindGroup, arg3);
    }
  }

  draw(
    vertexCount: number,
    instanceCount?: number | undefined,
    firstVertex?: number | undefined,
    firstInstance?: number | undefined,
  ): void {
    COMMAND_COUNTS[this.lane.draws]++;
    COMMAND_COUNTS[this.lane.drawVertices] += vertexCount * (instanceCount ?? 1);
    this.rawPass.draw(vertexCount, instanceCount, firstVertex, firstInstance);
  }

  drawIndexed(
    indexCount: number,
    instanceCount?: number | undefined,
    firstIndex?: number | undefined,
    baseVertex?: number | undefined,
    firstInstance?: number | undefined,
  ): void {
    COMMAND_COUNTS[this.lane.draws]++;
    COMMAND_COUNTS[this.lane.drawVertices] += indexCount * (instanceCount ?? 1);
    this.rawPass.drawIndexed(indexCount, instanceCount, firstIndex, baseVertex, firstInstance);
  }

  drawIndirect(indirectBuffer: Buffer, indirectOffset: number): void {
    const rawBuf = WebGpuBuffer.native(indirectBuffer);
    COMMAND_COUNTS[this.lane.draws]++;
    this.rawPass.drawIndirect(rawBuf, indirectOffset);
  }

  drawIndexedIndirect(indirectBuffer: Buffer, indirectOffset: number): void {
    const rawBuf = WebGpuBuffer.native(indirectBuffer);
    COMMAND_COUNTS[this.lane.draws]++;
    this.rawPass.drawIndexedIndirect(rawBuf, indirectOffset);
  }

  pushDebugGroup(groupLabel: string): void {
    this.rawPass.pushDebugGroup(groupLabel);
  }

  popDebugGroup(): void {
    this.rawPass.popDebugGroup();
  }

  insertDebugMarker(markerLabel: string): void {
    this.rawPass.insertDebugMarker(markerLabel);
  }
}

/** Render pass encoder; its own fields are the spec pass state. */
// One bounded vacant sequence; reentrant calls acquire independent storage.
const MAX_RETAINED_BUNDLE_HANDLES = 16;
let freeBundleHandles: (GPURenderBundle | undefined)[] | undefined;

class WebGpuRenderPassEncoder extends WebGpuRenderCommands implements RhiRenderPassEncoder {
  ended = false;
  // [[occlusion_query_active]] (research §2.1): true when a beginOcclusionQuery
  // has been issued without a matching endOcclusionQuery yet. Spec normative:
  // pairs cannot nest.
  private occlusionQueryActive = false;
  // Query indices written in this pass (spec §queries); allocated on first use.
  private occlusionQueryWritten: Set<number> | undefined;

  constructor(
    private readonly renderPass: GPURenderPassEncoder,
    private readonly encoder: WebGpuCommandEncoder,
    // [[occlusion_query_set]] (research §2.1): the QuerySet injected via
    // GPURenderPassDescriptor.occlusionQuerySet at beginRenderPass time.
    // null means occlusion queries are unavailable in this pass.
    private readonly occlusionQuerySet: QuerySet | null,
  ) {
    super(renderPass, PASS_LANE, encoder);
  }

  setViewport(
    x: number,
    y: number,
    w: number,
    h: number,
    minDepth: number,
    maxDepth: number,
  ): void {
    this.renderPass.setViewport(x, y, w, h, minDepth, maxDepth);
  }

  setScissorRect(x: number, y: number, w: number, h: number): void {
    this.renderPass.setScissorRect(x, y, w, h);
  }

  setBlendConstant(color: GPUColor): void {
    this.renderPass.setBlendConstant(color);
  }

  setStencilReference(reference: number): void {
    this.renderPass.setStencilReference(reference);
  }

  executeBundles(bundles: Iterable<RenderBundle>): Result<void, RhiError> {
    const handles = freeBundleHandles ?? [];
    freeBundleHandles = undefined;
    try {
      let count = 0;
      for (const bundle of bundles) handles[count++] = bundle as unknown as GPURenderBundle;
      handles.length = count;
      // Every element in the active sequence was assigned above. Native WebGPU
      // consumes it synchronously; no vacant slot crosses the API boundary.
      this.renderPass.executeBundles(handles as GPURenderBundle[]);
      for (let index = 0; index < count; index++)
        this.references.add(handles[index] as GPURenderBundle);
      COMMAND_COUNTS.bundlesExecuted += count;
      return ok(undefined);
    } catch (cause) {
      return err(
        RhiErrorClass.runtimeFailure(
          'compatible render bundles from this device in an open render pass',
          String(cause),
        ),
      );
    } finally {
      // Keep only bounded recording storage and release every native handle.
      // Larger sequences remain ordinary values instead of raising retained capacity.
      if (handles.length <= MAX_RETAINED_BUNDLE_HANDLES) {
        handles.fill(undefined);
        freeBundleHandles ??= handles;
      }
    }
  }

  beginOcclusionQuery(queryIndex: number): Result<void, RhiError> {
    if (this.occlusionQuerySet === null)
      return runtimeErr(
        'GPURenderPassDescriptor.occlusionQuerySet must be set',
        'pass occlusionQuerySet in RenderPassDescriptor before beginOcclusionQuery',
      );
    if (this.occlusionQueryActive)
      return runtimeErr(
        '[[occlusion_query_active]] == false; pair beginOcclusionQuery / endOcclusionQuery',
        'call endOcclusionQuery() before beginOcclusionQuery() again; occlusion queries cannot nest (spec §render-passes)',
      );
    const qsCount = queryCountLimit(this.occlusionQuerySet);
    if (queryIndex < 0 || queryIndex >= qsCount)
      return runtimeErr(
        'queryIndex < querySet.count',
        `got queryIndex=${queryIndex}; querySet.count=${qsCount}`,
      );
    if (this.occlusionQueryWritten?.has(queryIndex) === true)
      return runtimeErr(
        'queryIndex must not have been written in this pass',
        `queryIndex=${queryIndex} was already written; cross-pass reuse on the same querySet is legal but in-pass reuse is not (spec §queries)`,
      );
    return tryRuntime(
      'underlying GPURenderPassEncoder.beginOcclusionQuery to succeed',
      'beginOcclusionQuery',
      () => {
        this.renderPass.beginOcclusionQuery(queryIndex);
        this.occlusionQueryActive = true;
        this.occlusionQueryWritten ??= new Set<number>();
        this.occlusionQueryWritten.add(queryIndex);
      },
    );
  }

  endOcclusionQuery(): Result<void, RhiError> {
    if (!this.occlusionQueryActive) return err(renderPassNotEnded());
    return tryRuntime(
      'underlying GPURenderPassEncoder.endOcclusionQuery to succeed',
      'endOcclusionQuery',
      () => {
        this.renderPass.endOcclusionQuery();
        this.occlusionQueryActive = false;
      },
    );
  }

  end(): void {
    this.ended = true;
    this.renderPass.end();
    // Clear active-pass tracking on the owning encoder.
    this.encoder.endRenderPass(this);
  }
}

class WebGpuRenderBundleEncoder extends WebGpuRenderCommands implements RhiRenderBundleEncoder {
  private finished = false;

  constructor(private readonly bundle: GPURenderBundleEncoder) {
    super(bundle, BUNDLE_LANE);
  }

  finish(descriptor?: RenderBundleDescriptor | undefined): Result<RenderBundle, RhiError> {
    if (this.finished) return err(commandEncoderFinished('render bundle'));
    this.finished = true;
    const dependencies = this.references.seal();
    try {
      const bundle = this.bundle.finish(descriptor as GPURenderBundleDescriptor);
      if (dependencies !== undefined) bundleDependencies.set(bundle, dependencies);
      return ok(bundle as unknown as RenderBundle);
    } catch (cause) {
      return err(
        RhiErrorClass.runtimeFailure('a valid render bundle command sequence', String(cause)),
      );
    }
  }
}

class WebGpuComputePassEncoder implements RhiComputePassEncoder {
  constructor(
    private readonly rawPass: GPUComputePassEncoder,
    private readonly references: RecordingDependencies,
  ) {}

  setPipeline(pipeline: ComputePipeline): void {
    COMMAND_COUNTS.pipelineSets++;
    this.references.add(pipeline);
    this.rawPass.setPipeline(pipeline as unknown as GPUComputePipeline);
  }

  setBindGroup(
    index: number,
    bindGroup: BindGroup,
    dynamicOffsets?: readonly number[] | undefined,
  ): void {
    COMMAND_COUNTS.bindGroupSets++;
    if (dynamicOffsets === undefined) {
      this.rawPass.setBindGroup(index, bindGroup as unknown as GPUBindGroup);
    } else {
      this.rawPass.setBindGroup(index, bindGroup as unknown as GPUBindGroup, dynamicOffsets);
    }
  }

  dispatchWorkgroups(x: number, y?: number | undefined, z?: number | undefined): void {
    COMMAND_COUNTS.dispatches++;
    this.rawPass.dispatchWorkgroups(x, y, z);
  }

  dispatchWorkgroupsIndirect(indirectBuffer: Buffer, indirectOffset: number): void {
    COMMAND_COUNTS.dispatches++;
    const rawBuffer = WebGpuBuffer.native(indirectBuffer);
    this.rawPass.dispatchWorkgroupsIndirect(rawBuffer, indirectOffset);
  }

  end(): void {
    this.rawPass.end();
  }
}

function mirrorRenderPassDescriptor(desc: RenderPassDescriptor): GPURenderPassDescriptor {
  // Optional members are assigned rather than spread: this runs for every
  // render pass of every frame, and each spread allocates a temporary object.
  const colorAttachments: Array<GPURenderPassColorAttachment | null> = [];
  for (const attachment of desc.colorAttachments) {
    if (attachment === null || attachment === undefined) {
      colorAttachments.push(null);
      continue;
    }
    if (attachment.loadOp === undefined || attachment.storeOp === undefined) {
      throw new TypeError('RHI render-pass color attachments require loadOp and storeOp');
    }
    const color: GPURenderPassColorAttachment = {
      view: attachment.view as unknown as GPUTextureView,
      loadOp: attachment.loadOp,
      storeOp: attachment.storeOp,
    };
    if (attachment.depthSlice !== undefined) color.depthSlice = attachment.depthSlice;
    if (attachment.resolveTarget !== undefined)
      color.resolveTarget = attachment.resolveTarget as unknown as GPUTextureView;
    if (attachment.clearValue !== undefined) color.clearValue = attachment.clearValue;
    colorAttachments.push(color);
  }

  const out: GPURenderPassDescriptor = { colorAttachments };
  if (desc.label !== undefined) out.label = desc.label;
  const depth = desc.depthStencilAttachment;
  if (depth !== undefined) {
    const raw: GPURenderPassDepthStencilAttachment = {
      view: depth.view as unknown as GPUTextureView,
    };
    if (depth.depthClearValue !== undefined) raw.depthClearValue = depth.depthClearValue;
    if (depth.depthLoadOp !== undefined) raw.depthLoadOp = depth.depthLoadOp;
    if (depth.depthStoreOp !== undefined) raw.depthStoreOp = depth.depthStoreOp;
    if (depth.depthReadOnly !== undefined) raw.depthReadOnly = depth.depthReadOnly;
    if (depth.stencilClearValue !== undefined) raw.stencilClearValue = depth.stencilClearValue;
    if (depth.stencilLoadOp !== undefined) raw.stencilLoadOp = depth.stencilLoadOp;
    if (depth.stencilStoreOp !== undefined) raw.stencilStoreOp = depth.stencilStoreOp;
    if (depth.stencilReadOnly !== undefined) raw.stencilReadOnly = depth.stencilReadOnly;
    out.depthStencilAttachment = raw;
  }
  if (desc.occlusionQuerySet !== undefined)
    out.occlusionQuerySet = nativeQuerySet(desc.occlusionQuerySet);
  const writes = desc.timestampWrites;
  if (writes !== undefined) {
    const raw: GPURenderPassTimestampWrites = {
      querySet: nativeQuerySet(writes.querySet),
    };
    if (writes.beginningOfPassWriteIndex !== undefined)
      raw.beginningOfPassWriteIndex = writes.beginningOfPassWriteIndex;
    if (writes.endOfPassWriteIndex !== undefined)
      raw.endOfPassWriteIndex = writes.endOfPassWriteIndex;
    out.timestampWrites = raw;
  }
  if (desc.maxDrawCount !== undefined) out.maxDrawCount = desc.maxDrawCount;
  return out;
}

function mirrorRenderPipelineDescriptor(
  desc: RenderPipelineDescriptor,
): GPURenderPipelineDescriptor {
  const vertex: GPUVertexState = {
    module: desc.vertex.module as unknown as GPUShaderModule,
    ...(desc.vertex.buffers === undefined ? {} : { buffers: Array.from(desc.vertex.buffers) }),
    ...(desc.vertex.entryPoint === undefined ? {} : { entryPoint: desc.vertex.entryPoint }),
    ...(desc.vertex.constants === undefined ? {} : { constants: desc.vertex.constants }),
  };
  const fragment: GPUFragmentState | undefined =
    desc.fragment === undefined
      ? undefined
      : {
          module: desc.fragment.module as unknown as GPUShaderModule,
          targets: Array.from(desc.fragment.targets),
          ...(desc.fragment.entryPoint === undefined
            ? {}
            : { entryPoint: desc.fragment.entryPoint }),
          ...(desc.fragment.constants === undefined ? {} : { constants: desc.fragment.constants }),
        };
  return {
    ...(desc.label === undefined ? {} : { label: desc.label }),
    layout: desc.layout === 'auto' ? 'auto' : (desc.layout as unknown as GPUPipelineLayout),
    vertex,
    ...(desc.primitive === undefined ? {} : { primitive: desc.primitive }),
    ...(desc.depthStencil === undefined ? {} : { depthStencil: desc.depthStencil }),
    ...(desc.multisample === undefined ? {} : { multisample: desc.multisample }),
    ...(fragment === undefined ? {} : { fragment }),
  };
}

function mirrorComputePassDescriptor(
  desc: ComputePassDescriptor | undefined,
): GPUComputePassDescriptor | undefined {
  if (desc === undefined) return undefined;
  const out: Record<string, unknown> = {};
  if ('label' in desc) out.label = desc.label;
  if ('timestampWrites' in desc) {
    const writes = desc.timestampWrites;
    out.timestampWrites =
      writes === undefined
        ? undefined
        : {
            querySet: nativeQuerySet(writes.querySet),
            ...(writes.beginningOfPassWriteIndex === undefined
              ? {}
              : { beginningOfPassWriteIndex: writes.beginningOfPassWriteIndex }),
            ...(writes.endOfPassWriteIndex === undefined
              ? {}
              : { endOfPassWriteIndex: writes.endOfPassWriteIndex }),
          };
  }
  return out as unknown as GPUComputePassDescriptor;
}

/**
 * Build a RhiCommandEncoder around a raw GPUCommandEncoder (w3).
 *
 * Lifecycle:
 *   - finish() flips finished=true and returns CommandBuffer once.
 *   - subsequent recording calls (beginRenderPass / copyXxx / clearBuffer /
 *     finish itself) return Result.err({ code: 'command-encoder-finished' })
 *     for those methods that return Result; the void-returning methods throw
 *     the structured error so AI users observe the failure (charter
 *     proposition 4 explicit failure).
 *   - render-pass-not-ended is detected by tracking activePass; finish()
 *     while a pass has not been end()-ed returns the structured error.
 */
class WebGpuCommandEncoder extends RecordingDependencies implements RhiCommandEncoder {
  private finished = false;
  private activePass: WebGpuRenderPassEncoder | undefined;
  readonly #rawEncoder: GPUCommandEncoder;
  readonly #accelerationStructures: WebGpuAccelerationStructures;
  constructor(rawEncoder: GPUCommandEncoder, accelerationStructures: WebGpuAccelerationStructures) {
    super();
    this.#rawEncoder = rawEncoder;
    this.#accelerationStructures = accelerationStructures;
  }

  private requireRecording(): void {
    if (this.finished) throw commandEncoderFinished();
  }

  endRenderPass(pass: WebGpuRenderPassEncoder): void {
    if (this.activePass === pass) this.activePass = undefined;
  }
  buildAccelerationStructures(
    blas: Parameters<RhiCommandEncoder['buildAccelerationStructures']>[0],
    tlas: Parameters<RhiCommandEncoder['buildAccelerationStructures']>[1],
  ) {
    this.requireRecording();
    return this.#accelerationStructures.build(this.#rawEncoder, blas, tlas);
  }
  beginRenderPass(desc: RenderPassDescriptor): RhiRenderPassEncoder {
    this.requireRecording();
    const rawPass = this.#rawEncoder.beginRenderPass(mirrorRenderPassDescriptor(desc));
    COMMAND_COUNTS.renderPasses++;
    // Extract occlusionQuerySet from the descriptor (research §2.2:
    // RPDesc.occlusionQuerySet is the injection point; the render pass
    // PassState.[[occlusion_query_set]] mirrors it). The forgeax
    // RenderPassDescriptor declares occlusionQuerySet as `QuerySet |
    // undefined`; the raw GPU descriptor is structurally compatible.
    const occlusionQuerySet = desc.occlusionQuerySet ?? null;
    const pass = new WebGpuRenderPassEncoder(rawPass, this, occlusionQuerySet);
    this.activePass = pass;
    return pass;
  }
  beginComputePass(desc?: ComputePassDescriptor | undefined): RhiComputePassEncoder {
    this.requireRecording();
    const rawDescriptor = mirrorComputePassDescriptor(desc);
    const rawPass =
      rawDescriptor === undefined
        ? this.#rawEncoder.beginComputePass()
        : this.#rawEncoder.beginComputePass(rawDescriptor);
    COMMAND_COUNTS.computePasses++;
    return new WebGpuComputePassEncoder(rawPass, this);
  }
  encodeEmptyComputePass(desc: ComputePassDescriptor): void {
    this.requireRecording();
    const rawPass = this.#rawEncoder.beginComputePass(mirrorComputePassDescriptor(desc));
    rawPass.end();
  }
  copyBufferToBuffer(
    source: Buffer,
    arg2: number | Buffer,
    arg3?: Buffer | number | undefined,
    arg4?: number | undefined,
    arg5?: number | undefined,
  ): void {
    this.requireRecording();
    // M5 / w35: the forgeax Buffer is a wrapper (not the raw GPUBuffer);
    // resolve its native handle before delegating.
    const rawSource = WebGpuBuffer.native(source);
    // Two overloads (research F-1):
    //   (a) (src, dst, size?)                        - 3-arg shorthand
    //   (b) (src, srcOffset, dst, dstOffset, size)   - 5-arg full form
    if (typeof arg2 === 'number') {
      // 5-arg form
      const dst = arg3 as Buffer;
      const rawDst = WebGpuBuffer.native(dst);
      this.#rawEncoder.copyBufferToBuffer(rawSource, arg2, rawDst, arg4 ?? 0, arg5 ?? 0);
    } else {
      // Lower convenience syntax to the stable native signature.
      const dst = arg2 as Buffer;
      const rawDst = WebGpuBuffer.native(dst);
      this.#rawEncoder.copyBufferToBuffer(
        rawSource,
        0,
        rawDst,
        0,
        (arg3 as number | undefined) ?? rawSource.size,
      );
    }
  }
  copyBufferToTexture(
    source: TexelCopyBufferInfo,
    destination: TexelCopyTextureInfo,
    copySize: GPUExtent3DStrict,
  ): void {
    this.requireRecording();
    const rawSrc = {
      ...source,
      buffer: WebGpuBuffer.native(source.buffer),
    };
    this.#rawEncoder.copyBufferToTexture(rawSrc, rawTextureCopy(destination), copySize);
  }
  copyTextureToBuffer(
    source: TexelCopyTextureInfo,
    destination: TexelCopyBufferInfo,
    copySize: GPUExtent3DStrict,
  ): void {
    this.requireRecording();
    const rawSource = rawTextureCopy(source);
    const rawDst: GPUTexelCopyBufferInfo = {
      buffer: WebGpuBuffer.native(destination.buffer),
    };
    if (destination.offset !== undefined) rawDst.offset = destination.offset;
    if (destination.bytesPerRow !== undefined) rawDst.bytesPerRow = destination.bytesPerRow;
    if (destination.rowsPerImage !== undefined) rawDst.rowsPerImage = destination.rowsPerImage;
    this.#rawEncoder.copyTextureToBuffer(rawSource, rawDst, copySize);
  }
  copyTextureToTexture(
    source: TexelCopyTextureInfo,
    destination: TexelCopyTextureInfo,
    copySize: GPUExtent3DStrict,
  ): void {
    this.requireRecording();
    this.#rawEncoder.copyTextureToTexture(
      rawTextureCopy(source),
      rawTextureCopy(destination),
      copySize,
    );
  }
  clearBuffer(buffer: Buffer, offset?: number | undefined, size?: number | undefined): void {
    this.requireRecording();
    // M5 / w35: resolve forgeax Buffer wrapper to raw GPUBuffer.
    const rawBuf = WebGpuBuffer.native(buffer);
    this.#rawEncoder.clearBuffer(rawBuf, offset, size);
  }
  resolveQuerySet(
    querySet: QuerySet,
    firstQuery: number,
    queryCount: number,
    destination: Buffer,
    destinationOffset: number,
  ): Result<void, RhiError> {
    if (this.finished) return err(commandEncoderFinished());
    if (destinationOffset % QUERY_RESOLVE_ALIGNMENT !== 0)
      return runtimeErr(
        'destinationOffset % 256 == 0 (spec normative)',
        `got destinationOffset=${destinationOffset}; align to a multiple of 256 bytes (kQueryResolveAlignment)`,
      );
    const usage = WebGpuBuffer.usage(destination);
    if (usage !== undefined && (usage & BUFFER_USAGE_QUERY_RESOLVE) === 0)
      return runtimeErr(
        'destination.usage must contain QUERY_RESOLVE',
        `got destination.usage=0x${usage.toString(16)}; create the buffer with GPUBufferUsage.QUERY_RESOLVE (0x200)`,
      );
    const qsCount = queryCountLimit(querySet);
    if (firstQuery < 0 || firstQuery + queryCount > qsCount)
      return runtimeErr(
        'firstQuery + queryCount <= querySet.count',
        `got firstQuery=${firstQuery}, queryCount=${queryCount}; querySet.count=${qsCount}`,
      );
    const size = WebGpuBuffer.size(destination);
    if (size !== undefined && destinationOffset + 8 * queryCount > size)
      return runtimeErr(
        'destinationOffset + 8 * queryCount <= destination.size',
        `got destinationOffset=${destinationOffset}, queryCount=${queryCount} (8 * queryCount = ${8 * queryCount}); destination.size=${size}`,
      );
    return tryRuntime(
      'underlying GPUCommandEncoder.resolveQuerySet to succeed',
      'resolveQuerySet',
      () =>
        this.#rawEncoder.resolveQuerySet(
          nativeQuerySet(querySet),
          firstQuery,
          queryCount,
          WebGpuBuffer.native(destination),
          destinationOffset,
        ),
    );
  }
  pushDebugGroup(groupLabel: string): void {
    this.#rawEncoder.pushDebugGroup(groupLabel);
  }
  popDebugGroup(): void {
    this.#rawEncoder.popDebugGroup();
  }
  insertDebugMarker(markerLabel: string): void {
    this.#rawEncoder.insertDebugMarker(markerLabel);
  }
  finish(): Result<CommandBuffer, RhiError> {
    if (this.finished) {
      return err(commandEncoderFinished());
    }
    if (this.activePass !== undefined && !this.activePass.ended) {
      return err(renderPassNotEnded());
    }
    const rawCommandBuffer = this.#rawEncoder.finish();
    this.finished = true;
    const cb = rawCommandBuffer as unknown as CommandBuffer;
    const dependencies = this.seal();
    if (dependencies !== undefined) commandDependencies.set(cb, dependencies);
    return ok(cb);
  }
}

// ============================================================================
// M5 / w35 - Buffer wrapper (mapAsync / getMappedRange / unmap / mapState).
// ============================================================================
//
// research §4.1 mapState 3-state enum + §4.2 mapAsync 8-validation +
// §4.4 unmap detach. K-1 decision: mode is the raw GPUMapMode bitmask.
// K-2 decision: alignment / mode-usage / detach faults all ride
// 'webgpu-runtime-error' with structured .expected / .hint per F-3
// ai-user-review carry-over.

/**
 * Build a RhiQueue around a raw GPUQueue (w6).
 *
 * Real-path implementation:
 *   - submit forwards to rawQueue.submit; failures (validation / destroyed
 *     resource references) wrap to 'queue-submit-failed' (D-S3 #3).
 *   - writeBuffer validates offset alignment + bounds before forwarding;
 *     out-of-bounds writes return 'queue-write-buffer-out-of-bounds' (D-S3 #4).
 */
function makeQueue(rawQueue: GPUQueue): RhiQueue {
  const sourceRange = { byteOffset: 0, byteLength: 0 };
  const completions = createQueueCompletionHold();
  const inFlight = new Map<() => void, object>();
  let completion: Promise<undefined> | undefined;
  const nativeCompletion = () => (completion ??= rawQueue.onSubmittedWorkDone());
  return {
    writeBuffer(
      buffer: Buffer,
      bufferOffset: number,
      data: ArrayBufferView | ArrayBuffer,
      dataOffset?: number | undefined,
      size?: number | undefined,
    ): Result<void, RhiError> {
      completion = undefined;
      const rawBuffer = WebGpuBuffer.native(buffer);
      const capacity = rawBuffer.size;
      const bufferSize = typeof capacity === 'number' ? capacity : Number.MAX_SAFE_INTEGER;
      // 4-byte alignment validation (W3C WebGPU 23.2 writeBuffer).
      if (!Number.isSafeInteger(bufferOffset) || bufferOffset < 0 || bufferOffset % 4 !== 0) {
        return err(
          queueWriteBufferOutOfBounds({
            offset: bufferOffset,
            byteLength:
              data instanceof ArrayBuffer ? data.byteLength : (data as ArrayBufferView).byteLength,
            bufferSize,
          }),
        );
      }
      const range = readBufferWriteRange(sourceRange, data, dataOffset, size);
      if (!range.ok) return range;
      const writeStart = dataOffset ?? 0;
      const writeSize = sourceRange.byteLength;
      // Bounds validation: bufferOffset + writeSize <= bufferSize.
      if (bufferOffset + writeSize > bufferSize) {
        return err(
          queueWriteBufferOutOfBounds({
            offset: bufferOffset,
            byteLength: writeSize,
            bufferSize,
          }),
        );
      }
      try {
        if (size !== undefined) {
          rawQueue.writeBuffer(
            rawBuffer,
            bufferOffset,
            data as GPUAllowSharedBufferSource,
            writeStart,
            size,
          );
        } else if (dataOffset !== undefined) {
          rawQueue.writeBuffer(
            rawBuffer,
            bufferOffset,
            data as GPUAllowSharedBufferSource,
            writeStart,
          );
        } else {
          rawQueue.writeBuffer(rawBuffer, bufferOffset, data as GPUAllowSharedBufferSource);
        }
        COMMAND_COUNTS.bufferWrites++;
        COMMAND_COUNTS.bufferWriteBytes += writeSize;
        return ok(undefined);
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        // GPU validation may surface bounds errors; wrap as out-of-bounds for
        // AI-user routing parity (charter proposition 4 explicit failure).
        if (/out of (bounds|range)|exceed/i.test(message)) {
          return err(
            queueWriteBufferOutOfBounds({
              offset: bufferOffset,
              byteLength: writeSize,
              bufferSize,
            }),
          );
        }
        return err(queueSubmitFailed(message));
      }
    },
    submit(commandBuffers: readonly CommandBuffer[]): Result<void, RhiError> {
      try {
        completion = undefined;
        // Native submission and lifetime transfer must see the same handles when
        // the caller supplies a reentrant iterator or mutates the input array.
        const submitted = [...commandBuffers];
        rawQueue.submit(submitted as unknown as GPUCommandBuffer[]);
        if (typeof rawQueue.onSubmittedWorkDone === 'function') {
          let first: object | undefined;
          let more: object[] | undefined;
          let fence: Promise<undefined> | undefined;
          for (const cb of submitted) {
            const dependencies = commandDependencies.get(cb);
            if (dependencies === undefined) continue;
            fence ??= nativeCompletion();
            commandDependencies.delete(cb);
            if (first === undefined) first = dependencies;
            else {
              more ??= [first];
              more.push(dependencies);
            }
          }
          if (first !== undefined && fence !== undefined) {
            // Each fence delivery owns these dependencies without pinning spent
            // command buffers, even when submissions share the same pipeline.
            const release = () => {
              inFlight.delete(release);
            };
            inFlight.set(release, more ?? first);
            void fence.then(release, release);
          }
        }
        COMMAND_COUNTS.submits++;
        return ok(undefined);
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        return err(queueSubmitFailed(message));
      }
    },
    writeTexture(
      destination: TexelCopyTextureInfo,
      data: ArrayBufferView | ArrayBuffer,
      dataLayout: GPUTexelCopyBufferLayout,
      size: GPUExtent3DStrict,
    ): Result<void, RhiError> {
      // writeTexture calls validating texture buffer copy(..., aligned=false)
      // per WebGPU spec §19.2 GPUQueue.writeTexture, which explicitly notes
      // "unlike copyBufferToTexture, there is no alignment requirement on
      // either dataLayout.bytesPerRow or dataLayout.offset."
      // The 256-byte alignment lives in §11.2.2 validating GPUTexelCopyBufferInfo,
      // called only by copyBufferToTexture / copyTextureToBuffer where the source
      // is a GPUBuffer. The lower bound bytesPerRow >= widthInBlocks * blockSize
      // is enforced by dawn / WebGPU via §11.2.6 validating linear texture data
      // and surfaces as webgpu-runtime-error through the try/catch below.
      try {
        // The destination.texture is a forgeax Texture brand; the shim stored
        // the raw GPUTexture as the brand carrier in createTexture. Spec
        // structural compatibility lets us forward verbatim with a cast.
        // The data + size casts cover @webgpu/types polymorphism that the
        // forgeax form normalises to the strict spec subset.
        completion = undefined;
        rawQueue.writeTexture(
          rawTextureCopy(destination),
          data as unknown as GPUAllowSharedBufferSource,
          dataLayout,
          size as unknown as GPUExtent3D,
        );
        COMMAND_COUNTS.textureWrites++;
        COMMAND_COUNTS.textureWriteBytes += data.byteLength - (dataLayout.offset ?? 0);
        return ok(undefined);
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        return err(
          RhiErrorClass.runtimeFailure(
            'underlying GPUQueue.writeTexture to succeed',
            `writeTexture raised: ${message}`,
          ),
        );
      }
    },
    copyExternalImageToTexture(
      source: GPUCopyExternalImageSourceInfo,
      destination: ExternalImageTextureDestination,
      copySize: GPUExtent3DStrict,
    ): Result<void, RhiError> {
      try {
        completion = undefined;
        rawQueue.copyExternalImageToTexture(
          source,
          {
            texture: destination.texture as unknown as GPUTexture,
            ...(destination.mipLevel === undefined ? {} : { mipLevel: destination.mipLevel }),
            ...(destination.origin === undefined ? {} : { origin: destination.origin }),
            ...(destination.aspect === undefined ? {} : { aspect: destination.aspect }),
            ...(destination.colorSpace === undefined ? {} : { colorSpace: destination.colorSpace }),
            ...(destination.premultipliedAlpha === undefined
              ? {}
              : { premultipliedAlpha: destination.premultipliedAlpha }),
          },
          copySize,
        );
        return ok(undefined);
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        return err(
          RhiErrorClass.runtimeFailure(
            'underlying GPUQueue.copyExternalImageToTexture to succeed',
            `copyExternalImageToTexture raised: ${message}`,
          ),
        );
      }
    },
    // forgeax-async-whitelist: dom-native — spec `GPUQueue.onSubmittedWorkDone()` Promise passthrough
    onSubmittedWorkDone(): Promise<undefined> {
      // research §5.1 spec normative: no reject path; the forgeax
      // Promise<undefined> matches the spec shape (no Result wrapping;
      // device-lost flows through RhiDevice.lost). Delivery waits only while
      // a holdCompletions() hold is open; FIFO order is preserved.
      return completions.deliver(nativeCompletion());
    },
    holdCompletions(): () => void {
      return completions.hold();
    },
    // forgeax-async-whitelist: dom-native — spec `GPUQueue.onSubmittedWorkDone()` Promise passthrough
    onSubmittedWorkDoneUnheld(): Promise<undefined> {
      return nativeCompletion();
    },
  };
}

/**
 * Construct a RhiDevice shim wrapping GPUDevice.
 *
 * Does not cache or reclassify device.lost (single-source subscription +
 * dual-form fan-out is the engine layer's job; this package only exposes the
 * spec Promise). See plan-strategy 3 R2 mitigation.
 */
export function makeRhiDevice(
  rawDevice: GPUDevice,
  options: {
    readonly depthTextureLoad?: boolean;
    readonly vertexOnlyRenderBundles?: boolean;
    readonly adapterInfo?: RhiAdapterInfo | undefined;
  } = {},
  floatTextureCapabilities: VerifiedFloatTextureCapabilities = UNVERIFIED_FLOAT_TEXTURE_CAPABILITIES,
): {
  device: RhiDevice;
  /** Exposed for createShaderModule and other shim entry points that need to
   *  bypass the createX Result wrapper. */
  raw: GPUDevice;
} {
  const pipelineLibrary = new WebGpuPipelineLibrary(rawDevice, options.vertexOnlyRenderBundles);
  void rawDevice.lost?.then((info) => pipelineLibrary.deviceLost(info));
  const caps = deriveCaps(
    rawDevice,
    rawDevice.features,
    rawDevice.limits,
    options.depthTextureLoad ?? true,
    floatTextureCapabilities,
    options.vertexOnlyRenderBundles,
  );
  const accelerationStructures = new WebGpuAccelerationStructures(
    caps.rayQuery,
    rawDevice,
    (buffer) => WebGpuBuffer.usage(buffer) ?? 0,
    WebGpuBuffer.native,
  );
  const features = rawDevice.features as unknown as RhiFeatures;
  const limits = rawDevice.limits as RhiLimits;

  const queue: RhiQueue = makeQueue(rawDevice.queue);
  const deviceGeneration =
    RAW_DEVICE_GENERATION_MAP.get(rawDevice) ??
    (() => {
      const generation = NEXT_DEVICE_GENERATION++;
      RAW_DEVICE_GENERATION_MAP.set(rawDevice, generation);
      return generation;
    })();

  const device: RhiDevice = {
    ...(options.adapterInfo === undefined ? {} : { adapterInfo: options.adapterInfo }),
    pipelineLibrary,
    caps,
    features,
    limits,
    nativeDevice: () => ok(rawDevice),
    async importTexture(texture: GPUTexture): Promise<Result<Texture, RhiError>> {
      const handle = texture as unknown as Texture;
      const existing = TEXTURE_META_MAP.get(handle);
      if (existing !== undefined && !existing.destroyed) {
        return err(
          RhiErrorClass.invalidDescriptor(
            'a texture not already registered with this RHI device',
            'reuse the Texture handle from the earlier import, or destroyTexture it first',
          ),
        );
      }
      const validated = await validateImportedTexture(rawDevice, texture);
      if (!validated.ok) return validated;
      TEXTURE_META_MAP.set(handle, {
        format: validated.value.format,
        usage: validated.value.usage,
        viewFormats: [],
        destroyed: false,
        borrowed: true,
      });
      return ok(handle);
    },
    importExternalTexture: (desc) => importExternalTexture(rawDevice, desc),
    probeTextureFormatCapability(): Promise<
      Result<import('@forgeax/engine-rhi').RhiTextureFormatCapabilityReceipt, RhiError>
    > {
      const cached = R32FLOAT_PROBE_CACHE.get(device);
      if (cached !== undefined) return cached;
      const probe = probeR32FloatCapability(rawDevice, deviceGeneration);
      R32FLOAT_PROBE_CACHE.set(device, probe);
      return probe;
    },
    queue,
    // The raw backend owns the only real loss-injection seam. Keep this
    // Promise as a transparent observation boundary; a test provider must
    // operate on the backend before this shim and must never be added to the
    // public RHI surface.
    lost: rawDevice.lost as unknown as Promise<{
      readonly reason: 'destroyed' | 'unknown';
      readonly message: string;
    }>,
    createBuffer(desc: BufferDescriptor): Result<Buffer, RhiError> {
      const usageGate = validateRayQueryBufferUsage(
        caps.rayQuery,
        (desc.usage as number | undefined) ?? 0,
      );
      if (!usageGate.ok) return usageGate;
      const out = rawDevice.createBuffer(
        projectWebGpuDescriptor('buffer', desc) as unknown as GPUBufferDescriptor,
      );
      const size = typeof desc.size === 'number' ? desc.size : 0;
      const usage = (desc.usage as GPUBufferUsageFlags | undefined) ?? 0;
      COMMAND_COUNTS.bufferCreates++;
      return ok(new WebGpuBuffer(out, size, usage) as unknown as Buffer);
    },
    createTexture(desc: TextureDescriptor): Result<Texture, RhiError> {
      const descriptor = projectWebGpuDescriptor(
        'texture',
        desc,
      ) as unknown as GPUTextureDescriptor;
      // A WebIDL sequence may be a one-shot generator. Native creation and view validation share its snapshot.
      const viewFormats =
        descriptor.viewFormats === undefined ? [] : Array.from(descriptor.viewFormats);
      if (descriptor.viewFormats !== undefined) descriptor.viewFormats = viewFormats;
      const handle = rawDevice.createTexture(descriptor) as unknown as Texture;
      COMMAND_COUNTS.textureCreates++;
      TEXTURE_META_MAP.set(handle, {
        format: descriptor.format,
        usage: descriptor.usage,
        viewFormats,
        destroyed: false,
      });
      return ok(handle);
    },
    createBlas: (desc) => accelerationStructures.createBlas(desc),
    createTlas: (desc) => accelerationStructures.createTlas(desc),
    destroyBlas: (blas) => accelerationStructures.destroy(blas, 'destroyBlas'),
    destroyTlas: (tlas) => accelerationStructures.destroy(tlas, 'destroyTlas'),
    destroyBuffer: WebGpuBuffer.destroy,
    destroyTexture(tex: Texture): Result<void, RhiError> {
      // feat-20260612 M1 / w4 — fail-fast on second destroy (D-7); shape
      // mirrors destroyBuffer above. The shim tracks `destroyed: boolean`
      // on per-handle TextureMeta; the underlying GPUTexture.destroy()
      // is invoked exactly once per handle.
      const meta = TEXTURE_META_MAP.get(tex);
      if (meta?.destroyed) {
        return err(
          RhiErrorClass.alreadyDestroyed(
            'GPU texture handle has not been destroyed yet',
            'object already destroyed; track lifecycle in caller or check isDestroyed before re-destroy',
          ),
        );
      }
      const rawTex = tex as unknown as { destroy?: () => void };
      try {
        if (meta?.borrowed !== true && typeof rawTex.destroy === 'function') {
          rawTex.destroy();
        }
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        return err(
          RhiErrorClass.runtimeFailure(
            'underlying GPUTexture.destroy() to succeed',
            `destroy raised: ${message}`,
          ),
        );
      }
      if (meta !== undefined) meta.destroyed = true;
      return ok(undefined);
    },
    createTextureView(
      texture: Texture,
      desc: TextureViewDescriptor,
    ): Result<TextureView, RhiError> {
      // Cross-resource validation fast-path (research §1.1). When metadata is
      // available, validate format ∈ source.format ∪ source.viewFormats and
      // usage ⊆ source.usage; both violations map to 'webgpu-runtime-error'
      // (charter proposition 4 explicit failure).
      const meta = TEXTURE_META_MAP.get(texture);
      if (meta !== undefined) {
        const fmt = desc.format as GPUTextureFormat | undefined;
        if (fmt !== undefined && fmt !== meta.format && !meta.viewFormats.includes(fmt)) {
          return err(
            RhiErrorClass.runtimeFailure(
              'createTextureView format must be the source texture format or one of source.viewFormats',
              `got format='${fmt}'; source.format='${meta.format}'; source.viewFormats=[${meta.viewFormats.join(', ')}]`,
            ),
          );
        }
        const reqUsage = desc.usage as GPUTextureUsageFlags | undefined;
        if (reqUsage !== undefined && reqUsage !== 0 && (reqUsage & ~meta.usage) !== 0) {
          return err(
            RhiErrorClass.runtimeFailure(
              'createTextureView usage must be a subset of source.usage',
              `got usage=0x${reqUsage.toString(16)}; source.usage=0x${meta.usage.toString(16)}`,
            ),
          );
        }
      }
      const rawTexture = texture as unknown as GPUTexture;
      try {
        const rawView = rawTexture.createView(
          projectWebGpuDescriptor('textureView', desc) as unknown as GPUTextureViewDescriptor,
        );
        return ok(rawView as unknown as TextureView);
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        return err(
          RhiErrorClass.runtimeFailure(
            'underlying GPUTexture.createView to succeed',
            `createView raised: ${message}`,
          ),
        );
      }
    },
    createSampler(desc?: SamplerDescriptor | undefined): Result<Sampler, RhiError> {
      // Sampler descriptor is fully optional; if undefined call createSampler() with no arg.
      if (desc === undefined) {
        const out = rawDevice.createSampler();
        return ok(out as unknown as Sampler);
      }
      const out = rawDevice.createSampler(
        projectWebGpuDescriptor('sampler', desc) as unknown as GPUSamplerDescriptor,
      );
      return ok(out as unknown as Sampler);
    },
    createBindGroupLayout(desc: BindGroupLayoutDescriptor): Result<BindGroupLayout, RhiError> {
      const gate = validateRayQueryBindGroupLayout(caps.rayQuery, desc);
      if (!gate.ok) return gate;
      const out = pipelineLibrary.createBindGroupLayout(
        projectWebGpuDescriptor('bindGroupLayout', desc) as unknown as GPUBindGroupLayoutDescriptor,
      );
      return ok(out as unknown as BindGroupLayout);
    },
    createBindGroup(desc: BindGroupDescriptor): Result<BindGroup, RhiError> {
      const mirrored: {
        label?: string | undefined;
        layout: GPUBindGroupLayout;
        entries: GPUBindGroupEntry[];
      } = {
        layout: desc.layout as unknown as GPUBindGroupLayout,
        entries: [],
      };
      if ('label' in desc && desc.label !== undefined) mirrored.label = desc.label;
      for (const entry of desc.entries) {
        const native = nativeBindGroupEntry(entry, WebGpuBuffer.native);
        if (native !== undefined) {
          mirrored.entries.push(native);
          continue;
        }
        if (entry.resource.kind !== 'accelerationStructure')
          throw new Error('rhi-webgpu: unreachable RhiBindingResource kind in createBindGroup');
        if (!caps.rayQuery.supported)
          return rayQueryUnsupported(`bind group entry ${entry.binding}`, caps.rayQuery);
        if (!accelerationStructures.isBuiltTlas(entry.resource.value)) {
          return err(
            RhiErrorClass.invalidDescriptor(
              'a live TLAS built by encoder.buildAccelerationStructures',
              `bind group entry ${entry.binding} binds a TLAS that is destroyed or was never built`,
            ),
          );
        }
        mirrored.entries.push({
          binding: entry.binding,
          resource: entry.resource.value as unknown as GPUBindingResource,
        });
      }
      const out = rawDevice.createBindGroup(mirrored as unknown as GPUBindGroupDescriptor);
      COMMAND_COUNTS.bindGroupCreates++;
      return ok(out as unknown as BindGroup);
    },
    createPipelineLayout(desc: PipelineLayoutDescriptor): Result<PipelineLayout, RhiError> {
      try {
        const out = pipelineLibrary.createPipelineLayout(
          projectWebGpuDescriptor('pipelineLayout', desc) as unknown as GPUPipelineLayoutDescriptor,
        );
        return ok(out as unknown as PipelineLayout);
      } catch (cause) {
        return err(
          cause instanceof RhiErrorClass
            ? cause
            : RhiErrorClass.runtimeFailure(
                'underlying GPUDevice.createPipelineLayout to succeed',
                cause instanceof Error ? cause.message : String(cause),
              ),
        );
      }
    },
    createRenderPipeline(desc: RenderPipelineDescriptor): Result<RenderPipeline, RhiError> {
      return createSyncPipeline(
        'render',
        () =>
          pipelineLibrary.createRenderPipeline(
            mirrorRenderPipelineDescriptor(desc),
          ) as unknown as RenderPipeline,
      );
    },
    ...(typeof rawDevice.createRenderPipelineAsync !== 'function'
      ? {}
      : {
          createRenderPipelineAsync: (desc: RenderPipelineDescriptor) =>
            createAsyncPipeline<RenderPipeline>(pipelineLibrary, 'render', () =>
              pipelineLibrary.createRenderPipelineAsync(mirrorRenderPipelineDescriptor(desc)),
            ),
        }),
    ...(typeof rawDevice.createComputePipelineAsync !== 'function'
      ? {}
      : {
          createComputePipelineAsync(
            desc: ComputePipelineDescriptor,
          ): Result<ComputePipeline, RhiError> | Promise<Result<ComputePipeline, RhiError>> {
            if (caps.compute === false)
              return err(
                RhiErrorClass.featureNotEnabled(
                  'caps.compute === true',
                  'check compute capability before preparing a compute pipeline',
                ),
              );
            return createAsyncPipeline<ComputePipeline>(pipelineLibrary, 'compute', () =>
              pipelineLibrary.createComputePipelineAsync(
                projectWebGpuDescriptor(
                  'computePipeline',
                  desc,
                ) as unknown as GPUComputePipelineDescriptor,
              ),
            );
          },
        }),
    createComputePipeline(desc: ComputePipelineDescriptor): Result<ComputePipeline, RhiError> {
      if (caps.compute === false) {
        return err(
          RhiErrorClass.featureNotEnabled(
            'caps.compute === true',
            'check device.caps.compute before calling createComputePipeline',
          ),
        );
      }
      return createSyncPipeline(
        'compute',
        () =>
          pipelineLibrary.createComputePipeline(
            projectWebGpuDescriptor(
              'computePipeline',
              desc,
            ) as unknown as GPUComputePipelineDescriptor,
          ) as unknown as ComputePipeline,
      );
    },
    createQuerySet(desc: QuerySetDescriptor): Result<QuerySet, RhiError> {
      const count = desc.count as number | undefined;
      if (typeof count === 'number' && count > QUERY_SET_COUNT_LIMIT) {
        return err(
          new RhiErrorClass({
            code: 'limit-exceeded',
            expected: 'count <= 4096 (spec normative)',
            hint: 'create multiple QuerySet instances if more than 4096 queries needed',
          }),
        );
      }
      if (desc.type === 'timestamp' && caps.timestampQuery !== true) {
        return err(
          RhiErrorClass.featureNotEnabled(
            'caps.timestampQuery === true (timestamp-query feature)',
            'request the timestamp-query feature at requestDevice and check device.caps.timestampQuery before creating timestamp QuerySets',
          ),
        );
      }
      return tryRuntime('underlying GPUDevice.createQuerySet to succeed', 'createQuerySet', () => {
        const handle = rawDevice.createQuerySet(
          projectWebGpuDescriptor('querySet', desc) as unknown as GPUQuerySetDescriptor,
        ) as unknown as QuerySet;
        querySetDestroyed.set(handle, false);
        return handle;
      });
    },
    destroyQuerySet(querySet: QuerySet): Result<void, RhiError> {
      const destroyed = querySetDestroyed.get(querySet);
      if (destroyed === undefined) return ok(undefined);
      if (destroyed) {
        return err(
          RhiErrorClass.alreadyDestroyed(
            'GPU query-set handle has not been destroyed yet',
            'object already destroyed; release each timestamp QuerySet exactly once',
          ),
        );
      }
      const res = tryRuntime('underlying GPUQuerySet.destroy() to succeed', 'destroy', () => {
        const rawQuery = nativeQuerySet(querySet);
        if (typeof rawQuery.destroy === 'function') rawQuery.destroy();
      });
      if (res.ok) querySetDestroyed.set(querySet, true);
      return res;
    },
    createRenderBundleEncoder(
      desc: RenderBundleEncoderDescriptor,
    ): Result<RhiRenderBundleEncoder, RhiError> {
      try {
        const raw = rawDevice.createRenderBundleEncoder(desc as GPURenderBundleEncoderDescriptor);
        return ok(new WebGpuRenderBundleEncoder(raw));
      } catch (cause) {
        return err(RhiErrorClass.runtimeFailure('a valid render bundle descriptor', String(cause)));
      }
    },
    createCommandEncoder(
      desc?: CommandEncoderDescriptor | undefined,
    ): Result<RhiCommandEncoder, RhiError> {
      const rawEnc =
        desc === undefined
          ? rawDevice.createCommandEncoder()
          : rawDevice.createCommandEncoder(
              projectWebGpuDescriptor(
                'commandEncoder',
                desc,
              ) as unknown as GPUCommandEncoderDescriptor,
            );
      return ok(new WebGpuCommandEncoder(rawEnc, accelerationStructures));
    },
    // fix-f3: synchronous createShaderModule placeholder removed; the
    // shader-compile-failed path lives in the top-level async factory
    // (see ../index.ts).
  };
  RAW_DEVICE_MAP.set(device, rawDevice);
  PIPELINE_LIBRARY_MAP.set(device, pipelineLibrary);
  return { device, raw: rawDevice };
}

// ============================================================================
// RhiCanvasContext shim (M3 / K-4 / w21)
// ============================================================================
//
// Spec anchor: W3C WebGPU §3.3 GPUCanvasContext / GPUCanvasConfiguration.
// 4 methods (research §3.1) + 7 fields (§3.2) + 4 method algorithms (§3.3).

/** Spec normative supported context formats (research §3.2 normative). */
const SUPPORTED_CONTEXT_FORMATS: ReadonlySet<string> = new Set([
  'bgra8unorm',
  'rgba8unorm',
  'rgba16float',
]);

/** Stripped-down GPUCanvasContext shape the shim consumes. Real
 *  GPUCanvasContext satisfies this; the unit-test mock fixture only
 *  implements what is needed (charter proposition 1: progressive disclosure). */
export interface GpuCanvasContextLike {
  readonly supportedTextureUsages?: number | undefined;
  readonly supportedAlphaModes?: readonly GPUCanvasAlphaMode[] | undefined;
  configure(configuration: GPUCanvasConfiguration): void;
  unconfigure(): void;
  getConfiguration(): GPUCanvasConfiguration | null;
  getCurrentTexture(): GPUTexture;
}

/**
 * Build a RhiCanvasContext shim around a raw GPUCanvasContext (M3 / K-4 /
 * w21).
 *
 * Pre-configure validation (research §3.3 mapping):
 *   - format gate: format must be in SUPPORTED_CONTEXT_FORMATS; otherwise
 *     fast-path returns `'webgpu-runtime-error'` with the spec-aligned
 *     `.expected` literal `'one of bgra8unorm/rgba8unorm/rgba16float'`.
 *
 * Post-configure semantics:
 *   - getCurrentTexture forwards each call to the raw context (NO cross-frame
 *     caching, research §3.3 [[Expire the current texture]]); spec
 *     InvalidStateError catches map to `'webgpu-runtime-error'`.
 *   - getConfiguration projects the spec record verbatim; missing fields
 *     remain missing (feature-detection idiom, research §3.2 toneMapping
 *     NOTE).
 */
export function makeCanvasContext(rawContext: GpuCanvasContextLike): RhiCanvasContext {
  return {
    get supportedTextureUsages() {
      return rawContext.supportedTextureUsages;
    },
    get supportedAlphaModes() {
      return rawContext.supportedAlphaModes;
    },
    configure(desc: CanvasConfiguration): Result<void, RhiError> {
      const fmt = desc.format as GPUTextureFormat | undefined;
      if (typeof fmt === 'string' && !SUPPORTED_CONTEXT_FORMATS.has(fmt)) {
        return err(
          RhiErrorClass.runtimeFailure(
            'one of bgra8unorm/rgba8unorm/rgba16float',
            `got format='${fmt}'; canvas configuration cannot use srgb formats — use the non-srgb form (e.g. 'bgra8unorm') and put the srgb format in viewFormats, then createView with the srgb format`,
          ),
        );
      }
      try {
        const mirrored = projectWebGpuDescriptor('canvas', desc) as unknown as Record<
          string,
          unknown
        >;
        // CanvasConfiguration.device is a forgeax RhiDevice brand (D-S5);
        // the spec GPUCanvasContext.configure({ device }) slot needs the raw
        // GPUDevice. Translate via RAW_DEVICE_MAP so AI-user-facing code only
        // sees the forgeax abstraction while the underlying spec call still
        // receives a valid raw device (charter proposition 5 consistent
        // abstraction red line + feat-20260510-rhi-resource-creation M4
        // escape hatch tear-down: the translation is fully internal to
        // packages/rhi-webgpu/src and does not surface a reverse-lookup
        // entry across the package boundary).
        if ('device' in mirrored) {
          const forgeaxDevice = desc.device as RhiDevice;
          const rawDev = RAW_DEVICE_MAP.get(forgeaxDevice);
          if (rawDev === undefined) {
            return err(
              RhiErrorClass.unavailable(
                'CanvasConfiguration.device must be a RhiDevice produced by rhi.requestAdapter().requestDevice() (or the deprecated rhi.requestDevice factory)',
                'pass the device returned by the forgeax rhi.requestAdapter() / rhi.requestDevice() entries; passing a foreign RhiDevice or a raw GPUDevice is rejected because the canvas-context spec requires the same raw GPUDevice that the forgeax shim wraps',
              ),
            );
          }
          mirrored.device = rawDev;
        }
        rawContext.configure(mirrored as unknown as GPUCanvasConfiguration);
        return ok(undefined);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        // Spec maps invalid / lost device to InvalidStateError; we map the
        // catch-all to webgpu-runtime-error so AI users get a structured
        // failure (charter proposition 4 explicit failure).
        if (e instanceof Error && (e.name === 'InvalidStateError' || /lost|destroyed/i.test(msg))) {
          return err(
            RhiErrorClass.unavailable(
              'CanvasConfiguration.device must be valid (not lost / destroyed)',
              `configure raised: ${msg}`,
            ),
          );
        }
        return err(
          RhiErrorClass.runtimeFailure(
            'underlying GPUCanvasContext.configure to succeed',
            `configure raised: ${msg}`,
          ),
        );
      }
    },
    unconfigure(): void {
      rawContext.unconfigure();
    },
    getConfiguration(): CanvasConfiguration | undefined {
      // Offscreen hosts may provide a context without the query; absence of
      // the record is data, never a configured-state guess.
      if (typeof rawContext.getConfiguration !== 'function') return undefined;
      const conf = rawContext.getConfiguration();
      if (conf === null || conf === undefined) return undefined;
      // Project spec fields onto the forgeax record verbatim; missing fields
      // remain missing (feature-detection idiom).
      return projectWebGpuDescriptor('canvas', conf) as unknown as CanvasConfiguration;
    },
    getCurrentTexture(): Result<Texture, RhiError> {
      try {
        const rawTex = rawContext.getCurrentTexture();
        return ok(rawTex as unknown as Texture);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        // Spec InvalidStateError on unconfigured context maps to
        // 'webgpu-runtime-error' (charter proposition 4).
        return err(
          RhiErrorClass.runtimeFailure(
            'GPUCanvasContext.getCurrentTexture to succeed (context configured)',
            `getCurrentTexture raised: ${msg}`,
          ),
        );
      }
    },
  };
}

function rawTextureCopy(info: TexelCopyTextureInfo): GPUTexelCopyTextureInfo {
  const raw: GPUTexelCopyTextureInfo = { texture: info.texture as unknown as GPUTexture };
  if (info.mipLevel !== undefined) raw.mipLevel = info.mipLevel;
  if (info.origin !== undefined) raw.origin = info.origin;
  if (info.aspect !== undefined) raw.aspect = info.aspect;
  return raw;
}
