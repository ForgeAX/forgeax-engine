// @forgeax/engine-rhi-debug/src/recorder/device -- direct GPUDevice instrumentation owner.

/// <reference types="@webgpu/types" />

import {
  deriveGpuDeviceCapabilitiesSync,
  type RecordedDeviceCapabilities,
  recordReplayCapabilities,
} from '../capabilities';
import { bufferWriteRange } from '../internal/buffer-write-range';
import { textureCopyOrigin } from '../internal/texture-copy-layout';
import type {
  BlasDescriptor,
  GPUBlas,
  GPUTlas,
  RecordableGPUCommandEncoder,
  RecordableGPUDevice,
  TlasDescriptor,
} from '../ray-query';
import { projectTextureExtent, textureBlockLayout } from '../texel-layout';
import type {
  HandleId,
  RhiBindResourceKind,
  RhiCallEvent,
  RhiCallEventWriteTexture,
} from '../types';
import { RecorderBootstrap } from './bootstrap';
import {
  allocHandleId,
  type DebugGpuRecorder,
  ensureTextureCreateEvent,
  getHandleId,
  invalidateTinyTextureShadow,
  isDepthOrStencilFormat,
  promoteBufferUsage,
  pushEvent,
  type RecorderInternal,
  RecorderState,
  registerHandle,
  shouldRecord,
  storeOwnedBlob,
  TEXTURE_USAGE_BINDING,
  TEXTURE_USAGE_COPY_DST,
  TEXTURE_USAGE_COPY_SRC,
} from './core';
import { createCommandEncoderProxy, observeIdleResourceMutations } from './encoder';
import { createRecorderLifecycle } from './lifecycle';
import { createRenderBundleProxy } from './pass';

const UNKNOWN_EXTERNAL = 'externalTexture:unknown' as HandleId;
const RGBA8_BYTES = 4;
const MAX_TINY_TEXTURE_SHADOWS = 4096;

type AnyFn = (...args: unknown[]) => unknown;

function runInside<T>(s: RecorderInternal, fn: () => T): T {
  s._insideRecorder += 1;
  try {
    return fn();
  } finally {
    s._insideRecorder -= 1;
  }
}

function readExternalPixels(
  source: HTMLVideoElement | VideoFrame,
): { width: number; height: number; pixels: Uint8ClampedArray } | undefined {
  const { width, height } =
    typeof VideoFrame !== 'undefined' && source instanceof VideoFrame
      ? { width: source.displayWidth, height: source.displayHeight }
      : {
          width: (source as HTMLVideoElement).videoWidth,
          height: (source as HTMLVideoElement).videoHeight,
        };
  if (typeof OffscreenCanvas === 'undefined' || width === 0 || height === 0) return undefined;
  const ctx = new OffscreenCanvas(width, height).getContext('2d');
  if (ctx === null) return undefined;
  ctx.drawImage(source as CanvasImageSource, 0, 0, width, height);
  return { width, height, pixels: ctx.getImageData(0, 0, width, height).data };
}

function wrapPipeline<T extends GPURenderPipeline | GPUComputePipeline>(
  s: RecorderInternal,
  pipeline: T,
  pipelineHandleId: HandleId,
): T {
  const operation = (pipeline as Partial<GPUPipelineBase>).getBindGroupLayout;
  if (typeof operation !== 'function') return pipeline;
  const getLayout = operation.bind(pipeline);
  Object.defineProperty(pipeline, 'getBindGroupLayout', {
    configurable: true,
    writable: true,
    value: (index: number) => {
      const layout = runInside(s, () => getLayout(index));
      const event: RhiCallEvent = {
        kind: 'getBindGroupLayout',
        handleId: '' as HandleId,
        pipelineHandleId,
        index,
      };
      registerHandle(s, layout, 'bindGroupLayout', event);
      pushEvent(s, event);
      return layout;
    },
  });
  return pipeline;
}

function stripStageModule<T extends { module: unknown; constants?: unknown }>(stage: T) {
  const { module: _module, constants, ...fields } = stage;
  return constants === undefined ? fields : { ...fields, constants };
}

function layoutHandleId(
  s: RecorderInternal,
  layout: GPUPipelineLayout | GPUAutoLayoutMode,
): HandleId {
  return typeof layout === 'string' ? 'layout:auto' : getHandleId(s, layout, 'pipelineLayout');
}

function captureRenderPipeline(
  s: RecorderInternal,
  desc: GPURenderPipelineDescriptor,
): Extract<RhiCallEvent, { kind: 'createRenderPipeline' }> {
  const event: Extract<RhiCallEvent, { kind: 'createRenderPipeline' }> = {
    kind: 'createRenderPipeline',
    handleId: '' as HandleId,
    desc: {
      ...(desc.label === undefined ? {} : { label: desc.label }),
      vertex: {
        ...stripStageModule(desc.vertex),
        buffers: Array.from(desc.vertex.buffers ?? []),
      },
      primitive: desc.primitive,
      depthStencil: desc.depthStencil,
      multisample: desc.multisample,
      ...(desc.fragment === undefined
        ? {}
        : {
            fragment: {
              ...stripStageModule(desc.fragment),
              targets: Array.from(desc.fragment.targets),
            },
          }),
    },
    layoutHandleId: layoutHandleId(s, desc.layout),
    vertexShaderModuleHandleId:
      desc.vertex === undefined ? undefined : getHandleId(s, desc.vertex.module, 'shaderModule'),
    fragmentShaderModuleHandleId:
      desc.fragment === undefined
        ? undefined
        : getHandleId(s, desc.fragment.module, 'shaderModule'),
  };
  return { ...event, desc: structuredClone(event.desc) };
}

function captureComputePipeline(
  s: RecorderInternal,
  desc: GPUComputePipelineDescriptor,
): Extract<RhiCallEvent, { kind: 'createComputePipeline' }> {
  const { module: _module, ...computeFields } = desc.compute;
  const event: Extract<RhiCallEvent, { kind: 'createComputePipeline' }> = {
    kind: 'createComputePipeline',
    handleId: '' as HandleId,
    desc: {
      ...(desc.label === undefined ? {} : { label: desc.label }),
      compute: computeFields as unknown as GPUProgrammableStage,
    },
    layoutHandleId: layoutHandleId(s, desc.layout),
    computeShaderModuleHandleId: getHandleId(s, desc.compute.module, 'shaderModule'),
  };
  return { ...event, desc: structuredClone(event.desc) };
}

function rawBytes(data: BufferSource | SharedArrayBuffer): Uint8Array {
  return ArrayBuffer.isView(data)
    ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
    : new Uint8Array(data);
}

function isTinyTextureLayoutEligible(
  entry: ReturnType<RecorderInternal['descriptorTable']['get']>,
  extent: ReturnType<typeof projectTextureExtent>,
  copy: ReturnType<typeof projectTextureExtent>,
  block: ReturnType<typeof textureBlockLayout>,
  destination: GPUTexelCopyTextureInfo,
): boolean {
  const origin = textureCopyOrigin(destination.origin);
  return (
    entry?.kind === 'texture' &&
    extent !== undefined &&
    copy !== undefined &&
    block !== undefined &&
    (entry.usage & (0x08 | 0x10)) === 0 &&
    extent.width === 1 &&
    extent.height === 1 &&
    copy.width === 1 &&
    copy.height === 1 &&
    copy.layerCount === extent.layerCount &&
    (entry.mipLevelCount ?? 1) === 1 &&
    (destination.mipLevel ?? 0) === 0 &&
    origin.x === 0 &&
    origin.y === 0 &&
    origin.z === 0 &&
    block.blockWidth === 1 &&
    block.blockHeight === 1 &&
    block.bytesPerBlock <= 16
  );
}

function rememberTinyTextureUpload(
  s: RecorderInternal,
  destination: GPUTexelCopyTextureInfo,
  data: BufferSource | SharedArrayBuffer,
  dataLayout: GPUTexelCopyBufferLayout,
  copySize: GPUExtent3DStrict,
): void {
  const handleId = s.handleMap.get(destination.texture)?.handleId;
  if (handleId === undefined) return;
  const entry = s.descriptorTable.get(handleId);
  const extent = projectTextureExtent(entry?.size);
  const copy = projectTextureExtent(copySize);
  const block = textureBlockLayout(entry?.format);
  if (!isTinyTextureLayoutEligible(entry, extent, copy, block, destination) || !extent || !block) {
    s.tinyTextureShadow.delete(handleId);
    return;
  }
  const raw = rawBytes(data);
  const rowBytes = dataLayout.bytesPerRow ?? block.bytesPerBlock;
  const imageStride = rowBytes * (dataLayout.rowsPerImage ?? 1);
  const offset = dataLayout.offset ?? 0;
  const lastByte = offset + (extent.layerCount - 1) * imageStride + block.bytesPerBlock;
  if (rowBytes < block.bytesPerBlock || imageStride < rowBytes || lastByte > raw.byteLength) {
    s.tinyTextureShadow.delete(handleId);
    return;
  }
  const tight = new Uint8Array(extent.layerCount * block.bytesPerBlock);
  for (let layer = 0; layer < extent.layerCount; layer += 1) {
    const start = offset + layer * imageStride;
    tight.set(raw.subarray(start, start + block.bytesPerBlock), layer * block.bytesPerBlock);
  }
  if (!s.tinyTextureShadow.has(handleId) && s.tinyTextureShadow.size >= MAX_TINY_TEXTURE_SHADOWS) {
    return;
  }
  s.tinyTextureShadow.set(handleId, tight);
}

function hookDestroy(
  s: RecorderInternal,
  resource: { destroy?: () => void },
  kind: 'destroyBuffer' | 'destroyTexture' | 'destroyQuerySet' | 'destroyBlas' | 'destroyTlas',
  onRetire?: (hId: HandleId) => void,
): void {
  if (typeof resource.destroy !== 'function') return;
  const originalDestroy = resource.destroy.bind(resource);
  let destroyed = false;
  Object.defineProperty(resource, 'destroy', {
    configurable: true,
    writable: true,
    value: () => {
      if (s._insideRecorder > 0) {
        originalDestroy();
        return;
      }
      const hId = s.handleMap.get(resource)?.handleId;
      runInside(s, () => originalDestroy());
      if (!destroyed && hId !== undefined) {
        destroyed = true;
        onRetire?.(hId);
        if (!s._skipRecord) pushEvent(s, { kind, handleId: hId });
        s.bootstrapCreates.retire(hId);
      }
    },
  });
}

function recordTextureView(
  s: RecorderInternal,
  texture: GPUTexture,
  view: GPUTextureView,
  desc?: GPUTextureViewDescriptor,
): HandleId {
  const srcId = getHandleId(s, texture, 'texture');
  const textureError = ensureTextureCreateEvent(s, texture, srcId, desc?.format);
  if (textureError !== undefined) {
    throw new Error(textureError.hint);
  }
  const viewId = registerHandle(s, view, 'textureView');
  s.textureViewHandleMap.set(view, viewId);
  const event: RhiCallEvent = {
    kind: 'createTextureView',
    sourceHandleId: srcId,
    resultHandleId: viewId,
    desc: {
      format: desc?.format,
      dimension: desc?.dimension,
      usage: (desc as { usage?: number } | undefined)?.usage,
      aspect: desc?.aspect,
      baseMipLevel: desc?.baseMipLevel,
      mipLevelCount: desc?.mipLevelCount,
      baseArrayLayer: desc?.baseArrayLayer,
      arrayLayerCount: desc?.arrayLayerCount,
    },
  };
  s.bootstrapCreates.set(viewId, event);
  pushEvent(s, event);
  return viewId;
}

function hookTextureMethods(s: RecorderInternal, texture: GPUTexture): void {
  if (typeof texture.createView === 'function') {
    const originalCreateView = texture.createView.bind(texture);
    Object.defineProperty(texture, 'createView', {
      configurable: true,
      writable: true,
      value: (desc?: GPUTextureViewDescriptor) => {
        if (s._skipRecord || s._insideRecorder > 0) return originalCreateView(desc);
        if (!shouldRecord(s) && s.swapchainTextures.has(texture)) {
          const view = runInside(s, () => originalCreateView(desc));
          s.deferredSwapchainViews.set(view, { texture, desc });
          return view;
        }
        const view = runInside(s, () => originalCreateView(desc));
        recordTextureView(s, texture, view, desc);
        return view;
      },
    });
  }
  hookDestroy(s, texture, 'destroyTexture', (hId) => {
    s.descriptorTable.delete(hId);
    s.tinyTextureShadow.delete(hId);
  });
}

function classifyBindGroupEntry(
  s: RecorderInternal,
  binding: number,
  resource: GPUBindingResource,
  index: number,
  unresolvedExternal: { key: object; index: number }[],
): {
  readonly entry: {
    binding: number;
    resourceKind: RhiBindResourceKind;
    bufferOffset?: number;
    bufferSize?: number;
  };
  readonly handleId: HandleId;
} {
  if (
    typeof resource === 'object' &&
    resource !== null &&
    'buffer' in resource &&
    typeof (resource as GPUBufferBinding).buffer === 'object' &&
    (resource as GPUBufferBinding).buffer !== null
  ) {
    const bufBinding = resource as GPUBufferBinding;
    return {
      entry: {
        binding,
        resourceKind: 'buffer',
        ...(bufBinding.offset === undefined ? {} : { bufferOffset: bufBinding.offset }),
        ...(bufBinding.size === undefined ? {} : { bufferSize: bufBinding.size }),
      },
      handleId: getHandleId(s, bufBinding.buffer, 'buffer'),
    };
  }
  const obj = resource as object;
  if (s.externalTextures.has(obj)) {
    const viewId = s.handleMap.get(obj)?.handleId;
    if (viewId === undefined) {
      unresolvedExternal.push({ key: obj, index });
      return { entry: { binding, resourceKind: 'externalTexture' }, handleId: UNKNOWN_EXTERNAL };
    }
    return { entry: { binding, resourceKind: 'textureView' }, handleId: viewId };
  }
  const known = s.handleMap.get(obj);
  if (known === undefined && shouldRecord(s)) {
    const promoted = s.ensureSwapchainViewHandle(obj);
    if (promoted !== undefined) {
      return { entry: { binding, resourceKind: 'textureView' }, handleId: promoted };
    }
  }
  if (known !== undefined) {
    if (known.kind === 'buffer') {
      return { entry: { binding, resourceKind: 'buffer' }, handleId: known.handleId };
    }
    if (known.kind === 'sampler') {
      return { entry: { binding, resourceKind: 'sampler' }, handleId: known.handleId };
    }
    if (known.kind === 'tlas') {
      return {
        entry: { binding, resourceKind: 'accelerationStructure' },
        handleId: known.handleId,
      };
    }
    if (known.kind === 'texture' && typeof (obj as GPUTexture).createView === 'function') {
      const view = (obj as GPUTexture).createView();
      return {
        entry: { binding, resourceKind: 'textureView' },
        handleId: getHandleId(s, view, 'textureView'),
      };
    }
    return { entry: { binding, resourceKind: 'textureView' }, handleId: known.handleId };
  }
  return {
    entry: { binding, resourceKind: 'textureView' },
    handleId: getHandleId(s, obj, 'textureView'),
  };
}

function recordExternalTextureSnapshot(
  s: RecorderInternal,
  device: RecordableGPUDevice,
  external: GPUExternalTexture,
  desc: GPUExternalTextureDescriptor,
): void {
  if (!shouldRecord(s)) return;
  const frame = readExternalPixels(desc.source);
  if (frame === undefined) return;
  const { width, height, pixels } = frame;
  const tex = device.createTexture({
    label: `rhi-debug:external-snapshot:${desc.label ?? 'video'}`,
    size: { width, height },
    format: 'rgba8unorm',
    usage: 0x04,
  });
  device.queue.writeTexture(
    { texture: tex },
    pixels,
    { bytesPerRow: width * RGBA8_BYTES, rowsPerImage: height },
    { width, height },
  );
  const view = tex.createView({});
  const viewId = s.textureViewHandleMap.get(view);
  if (viewId !== undefined) {
    s.handleMap.set(external, { handleId: viewId, kind: 'textureView' });
    const pending = s.pendingExternalBindings.get(external);
    s.pendingExternalBindings.delete(external);
    for (const { event, index } of pending ?? []) {
      if (event.kind !== 'createBindGroup') continue;
      (event.resourceHandleIds as HandleId[])[index] = viewId;
      const entry = event.entries[index];
      if (entry !== undefined) (entry as { resourceKind: string }).resourceKind = 'textureView';
      if (s.bootstrapCreates.get(event.handleId) === event) {
        s.bootstrapCreates.set(event.handleId, event);
      }
      if (!s.events.includes(event)) pushEvent(s, event);
    }
  }
  s.frameEndReleases.push(() => {
    tex.destroy();
  });
}

export interface InstrumentGpuDeviceOptions {
  readonly surface?: GPUCanvasContext | undefined;
  readonly recordedCaps?: RecordedDeviceCapabilities | undefined;
}

export function instrumentGpuDevice(
  device: RecordableGPUDevice,
  options: InstrumentGpuDeviceOptions = {},
): DebugGpuRecorder {
  const deviceCapabilities = options.recordedCaps ?? deriveGpuDeviceCapabilitiesSync(device);
  const s: RecorderInternal = {
    state: RecorderState.Idle,
    requestedFrames: 0,
    recordedFrames: 0,
    events: [],
    blobPool: new Map(),
    handleMap: new WeakMap(),
    textureViewHandleMap: new WeakMap(),
    swapchainTextures: new WeakSet(),
    deferredSwapchainViews: new WeakMap(),
    ensureSwapchainViewHandle(view: object): HandleId | undefined {
      const existing = s.handleMap.get(view)?.handleId;
      if (existing !== undefined) return existing;
      const deferred = s.deferredSwapchainViews.get(view);
      if (deferred === undefined) return undefined;
      s.deferredSwapchainViews.delete(view);
      return recordTextureView(s, deferred.texture, view as GPUTextureView, deferred.desc);
    },
    externalTextures: new WeakSet(),
    pendingExternalBindings: new WeakMap(),
    bootstrapCreates: new RecorderBootstrap(),
    snapshotSeededHandles: new Set(),
    omittedSeeds: new Set(),
    snapshotGeneration: 0,
    snapshotProgress: undefined,
    descriptorTable: new Map(),
    tinyTextureShadow: new Map(),
    _skipRecord: false,
    _insideRecorder: 0,
    frameIdx: 0,
    bootstrap: true,
    recordedCaps: {
      canvasFormat: 'bgra8unorm',
      canvasColorSpace: 'srgb',
      ...recordReplayCapabilities(deviceCapabilities),
    },
    deviceCapabilities,
    canvasConfiguration: undefined,
    valid: true,
    capturedDevice: device,
    frameEndReleases: [],
    deferredAccelerationStructureBuilds: [],
  };

  const restores: (() => void)[] = [];
  const install = (
    target: object,
    key: string,
    record: (direct: AnyFn, ...args: unknown[]) => unknown,
  ): void => {
    const original = (target as Record<string, unknown>)[key];
    if (typeof original !== 'function') return;
    const hasOwn = Object.hasOwn(target, key);
    const ownDesc = hasOwn ? Object.getOwnPropertyDescriptor(target, key) : undefined;
    const direct: AnyFn = (original as AnyFn).bind(target);
    Object.defineProperty(target, key, {
      configurable: true,
      writable: true,
      value: (...args: unknown[]) =>
        s._skipRecord || s._insideRecorder > 0 ? direct(...args) : record(direct, ...args),
    });
    restores.push(() => {
      if (hasOwn && ownDesc !== undefined) Object.defineProperty(target, key, ownDesc);
      else delete (target as Record<string, unknown>)[key];
    });
  };

  install(device, 'createBuffer', (direct, rawDesc) => {
    const desc = rawDesc as GPUBufferDescriptor;
    const promotedUsage = promoteBufferUsage(desc.usage ?? 0);
    const buffer = runInside(s, () => direct({ ...desc, usage: promotedUsage })) as GPUBuffer;
    const event: RhiCallEvent = {
      kind: 'createBuffer',
      handleId: '' as HandleId,
      desc: {
        ...(desc.label === undefined ? {} : { label: desc.label }),
        size: desc.size ?? 0,
        usage: promotedUsage,
        mappedAtCreation: desc.mappedAtCreation,
      },
    };
    const handleId = registerHandle(s, buffer, 'buffer', event);
    s.descriptorTable.set(handleId, {
      kind: 'buffer',
      size: desc.size ?? 0,
      usage: promotedUsage,
      resource: buffer,
    });
    hookDestroy(s, buffer, 'destroyBuffer', (hId) => {
      s.descriptorTable.delete(hId);
    });
    pushEvent(s, event);
    return buffer;
  });

  install(device, 'createTexture', (direct, rawDesc) => {
    const desc = rawDesc as GPUTextureDescriptor & {
      readonly textureBindingViewDimension?: GPUTextureViewDimension;
    };
    const promotedUsage =
      (desc.usage ?? 0) |
      TEXTURE_USAGE_COPY_SRC |
      TEXTURE_USAGE_COPY_DST |
      (isDepthOrStencilFormat(desc.format) ? TEXTURE_USAGE_BINDING : 0) |
      (desc.format === 'depth32float' ? 0x10 : 0);
    const texture = runInside(s, () => direct({ ...desc, usage: promotedUsage })) as GPUTexture;
    const event: RhiCallEvent = {
      kind: 'createTexture',
      handleId: '' as HandleId,
      desc: {
        ...(desc.label === undefined ? {} : { label: desc.label }),
        size: desc.size ?? { width: 1, height: 1 },
        mipLevelCount: desc.mipLevelCount,
        sampleCount: desc.sampleCount,
        dimension: desc.dimension,
        format: desc.format ?? 'bgra8unorm',
        usage: promotedUsage,
        viewFormats: desc.viewFormats === undefined ? undefined : Array.from(desc.viewFormats),
        textureBindingViewDimension: desc.textureBindingViewDimension,
      },
    };
    const texHandleId = registerHandle(s, texture, 'texture', event);
    s.descriptorTable.set(texHandleId, {
      kind: 'texture',
      size: desc.size ?? { width: 1, height: 1 },
      format: desc.format ?? 'bgra8unorm',
      ...(desc.sampleCount !== undefined ? { sampleCount: desc.sampleCount } : {}),
      ...(desc.mipLevelCount !== undefined ? { mipLevelCount: desc.mipLevelCount } : {}),
      usage: promotedUsage,
      ...(desc.textureBindingViewDimension === undefined
        ? {}
        : { textureBindingViewDimension: desc.textureBindingViewDimension }),
      resource: texture,
    });
    hookTextureMethods(s, texture);
    pushEvent(s, event);
    return texture;
  });

  install(device, 'createSampler', (direct, rawDesc) => {
    const desc = rawDesc as GPUSamplerDescriptor | undefined;
    const sampler = runInside(s, () => direct(desc)) as GPUSampler;
    const event: RhiCallEvent = {
      kind: 'createSampler',
      handleId: '' as HandleId,
      desc,
    };
    registerHandle(s, sampler, 'sampler', event);
    pushEvent(s, event);
    return sampler;
  });

  install(device, 'createShaderModule', (direct, rawDesc) => {
    const desc = rawDesc as GPUShaderModuleDescriptor;
    const module = runInside(s, () => direct(desc)) as GPUShaderModule;
    const event: RhiCallEvent = {
      kind: 'createShaderModule',
      handleId: '' as HandleId,
      wgslCode: desc.code,
    };
    registerHandle(s, module, 'shaderModule', event);
    pushEvent(s, event);
    return module;
  });

  install(device, 'createBindGroupLayout', (direct, rawDesc) => {
    const desc = rawDesc as GPUBindGroupLayoutDescriptor;
    const layout = runInside(s, () => direct(desc)) as GPUBindGroupLayout;
    const event: RhiCallEvent = {
      kind: 'createBindGroupLayout',
      handleId: '' as HandleId,
      desc: { label: desc.label, entries: Array.from(desc.entries ?? []) },
    };
    registerHandle(s, layout, 'bindGroupLayout', event);
    pushEvent(s, event);
    return layout;
  });

  install(device, 'createPipelineLayout', (direct, rawDesc) => {
    const desc = rawDesc as GPUPipelineLayoutDescriptor;
    const layout = runInside(s, () => direct(desc)) as GPUPipelineLayout;
    const event: RhiCallEvent = {
      kind: 'createPipelineLayout',
      handleId: '' as HandleId,
      bglHandleIds: Array.from(desc.bindGroupLayouts, (bgl) =>
        bgl === null || bgl === undefined
          ? ('bindGroupLayout:null' as HandleId)
          : getHandleId(s, bgl, 'bindGroupLayout'),
      ),
    };
    registerHandle(s, layout, 'pipelineLayout', event);
    pushEvent(s, event);
    return layout;
  });

  install(device, 'createBindGroup', (direct, rawDesc) => {
    const desc = rawDesc as GPUBindGroupDescriptor;
    const bindGroup = runInside(s, () => direct(desc)) as GPUBindGroup;
    const layoutId = getHandleId(s, desc.layout, 'bindGroupLayout');
    const resourceHandleIds: HandleId[] = [];
    const unresolvedExternal: { key: object; index: number }[] = [];
    const entries = Array.from(desc.entries).map((e, index) => {
      const classified = classifyBindGroupEntry(
        s,
        e.binding,
        e.resource,
        index,
        unresolvedExternal,
      );
      resourceHandleIds.push(classified.handleId);
      return classified.entry;
    });
    const event: RhiCallEvent = {
      kind: 'createBindGroup',
      handleId: '' as HandleId,
      layoutHandleId: layoutId,
      entries,
      resourceHandleIds,
    };
    for (const { key, index } of unresolvedExternal) {
      const pending = s.pendingExternalBindings.get(key) ?? [];
      pending.push({ event, index });
      s.pendingExternalBindings.set(key, pending);
    }
    registerHandle(s, bindGroup, 'bindGroup', event);
    pushEvent(s, event);
    return bindGroup;
  });

  const recordRenderPipeline = (
    pipeline: GPURenderPipeline,
    event: Extract<RhiCallEvent, { kind: 'createRenderPipeline' }>,
  ): GPURenderPipeline => {
    const pipelineId = registerHandle(s, pipeline, 'renderPipeline', event, device);
    pushEvent(s, event);
    return wrapPipeline(s, pipeline, pipelineId);
  };

  const recordComputePipeline = (
    pipeline: GPUComputePipeline,
    event: Extract<RhiCallEvent, { kind: 'createComputePipeline' }>,
  ): GPUComputePipeline => {
    const pipelineId = registerHandle(s, pipeline, 'computePipeline', event, device);
    pushEvent(s, event);
    return wrapPipeline(s, pipeline, pipelineId);
  };

  install(device, 'createRenderPipeline', (direct, rawDesc) => {
    const desc = rawDesc as GPURenderPipelineDescriptor;
    const event = captureRenderPipeline(s, desc);
    const pipeline = runInside(s, () => direct(desc)) as GPURenderPipeline;
    return recordRenderPipeline(pipeline, event);
  });

  install(device, 'createRenderPipelineAsync', (direct, rawDesc) => {
    const desc = rawDesc as GPURenderPipelineDescriptor;
    try {
      const event = captureRenderPipeline(s, desc);
      const completion = runInside(s, () => direct(desc)) as Promise<GPURenderPipeline>;
      return completion.then((pipeline) => recordRenderPipeline(pipeline, event));
    } catch (cause) {
      return Promise.reject(cause);
    }
  });

  install(device, 'createComputePipeline', (direct, rawDesc) => {
    const desc = rawDesc as GPUComputePipelineDescriptor;
    const event = captureComputePipeline(s, desc);
    const pipeline = runInside(s, () => direct(desc)) as GPUComputePipeline;
    return recordComputePipeline(pipeline, event);
  });

  install(device, 'createComputePipelineAsync', (direct, rawDesc) => {
    const desc = rawDesc as GPUComputePipelineDescriptor;
    try {
      const event = captureComputePipeline(s, desc);
      const completion = runInside(s, () => direct(desc)) as Promise<GPUComputePipeline>;
      return completion.then((pipeline) => recordComputePipeline(pipeline, event));
    } catch (cause) {
      return Promise.reject(cause);
    }
  });

  install(device, 'createQuerySet', (direct, rawDesc) => {
    const desc = rawDesc as GPUQuerySetDescriptor;
    const querySet = runInside(s, () => direct(desc)) as GPUQuerySet;
    const event: RhiCallEvent = {
      kind: 'createQuerySet',
      handleId: '' as HandleId,
      desc: {
        ...(desc.label === undefined ? {} : { label: desc.label }),
        type: desc.type ?? 'occlusion',
        count: desc.count ?? 0,
      },
    };
    registerHandle(s, querySet, 'querySet', event);
    hookDestroy(s, querySet, 'destroyQuerySet');
    pushEvent(s, event);
    return querySet;
  });

  install(device, 'importExternalTexture', (direct, rawDesc) => {
    const desc = rawDesc as GPUExternalTextureDescriptor;
    const external = runInside(s, () => direct(desc)) as GPUExternalTexture;
    s.externalTextures.add(external);
    recordExternalTextureSnapshot(s, device, external, desc);
    return external;
  });

  install(device, 'createBlas', (direct, rawDesc) => {
    const desc = rawDesc as BlasDescriptor;
    const blas = runInside(s, () => direct(desc)) as GPUBlas;
    const event: RhiCallEvent = {
      kind: 'createBlas',
      handleId: '' as HandleId,
      desc: structuredClone(desc),
    };
    registerHandle(s, blas, 'blas', event);
    hookDestroy(s, blas, 'destroyBlas');
    pushEvent(s, event);
    return blas;
  });

  install(device, 'createTlas', (direct, rawDesc) => {
    const desc = rawDesc as TlasDescriptor;
    const tlas = runInside(s, () => direct(desc)) as GPUTlas;
    const event: RhiCallEvent = {
      kind: 'createTlas',
      handleId: '' as HandleId,
      desc: structuredClone(desc),
    };
    registerHandle(s, tlas, 'tlas', event);
    hookDestroy(s, tlas, 'destroyTlas');
    pushEvent(s, event);
    return tlas;
  });

  install(device, 'createRenderBundleEncoder', (direct, rawDesc) => {
    const desc = rawDesc as GPURenderBundleEncoderDescriptor;
    const real = runInside(s, () => direct(desc)) as GPURenderBundleEncoder;
    return createRenderBundleProxy(s, real);
  });

  install(device, 'createCommandEncoder', (direct, rawDesc) => {
    const desc = rawDesc as GPUCommandEncoderDescriptor | undefined;
    const realEnc = runInside(s, () => direct(desc)) as RecordableGPUCommandEncoder;
    if (!shouldRecord(s)) {
      return typeof realEnc.buildAccelerationStructures === 'function'
        ? observeIdleResourceMutations(s, realEnc)
        : realEnc;
    }
    const cmdId = allocHandleId('commandEncoder');
    pushEvent(s, {
      kind: 'createCommandEncoder',
      cmdHandleId: cmdId,
      desc,
    });
    return createCommandEncoderProxy(s, realEnc, cmdId);
  });

  const queue = device.queue;
  if (queue !== undefined && queue !== null) {
    install(
      queue,
      'writeBuffer',
      (direct, rawBuf, rawBufOffset, rawData, rawDataOffset, rawSize) => {
        const buffer = rawBuf as GPUBuffer;
        const bufferOffset = rawBufOffset as number;
        const data = rawData as BufferSource | SharedArrayBuffer;
        const dataOffset = rawDataOffset as number | undefined;
        const size = rawSize as number | undefined;
        if (!shouldRecord(s)) {
          return runInside(s, () =>
            size !== undefined
              ? direct(buffer, bufferOffset, data, dataOffset, size)
              : dataOffset !== undefined
                ? direct(buffer, bufferOffset, data, dataOffset)
                : direct(buffer, bufferOffset, data),
          );
        }
        const range = bufferWriteRange(data, dataOffset, size);
        if (!range.ok) throw range.error;
        const slice = rawBytes(data).slice(
          range.value.byteOffset,
          range.value.byteOffset + range.value.byteLength,
        );
        const res = runInside(s, () =>
          size !== undefined
            ? direct(buffer, bufferOffset, data, dataOffset, size)
            : dataOffset !== undefined
              ? direct(buffer, bufferOffset, data, dataOffset)
              : direct(buffer, bufferOffset, data),
        );
        const hId = getHandleId(s, buffer, 'buffer');
        const dataHash = storeOwnedBlob(s, slice.buffer as ArrayBuffer);
        pushEvent(s, {
          kind: 'writeBuffer',
          handleId: hId,
          bufferOffset,
          dataHash,
          size: range.value.byteLength,
        });
        return res;
      },
    );

    install(queue, 'writeTexture', (direct, rawDst, rawData, rawLayout, rawSize) => {
      const destination = rawDst as GPUTexelCopyTextureInfo;
      const data = rawData as BufferSource | SharedArrayBuffer;
      const dataLayout = rawLayout as GPUTexelCopyBufferLayout;
      const copySize = rawSize as GPUExtent3DStrict;
      if (shouldRecord(s)) {
        const hId = getHandleId(s, destination.texture, 'texture');
        const dataHash = storeOwnedBlob(s, rawBytes(data).slice().buffer as ArrayBuffer);
        pushEvent(s, {
          kind: 'writeTexture',
          destination: {
            textureHandleId: hId,
            mipLevel: destination.mipLevel,
            origin: destination.origin,
            aspect: destination.aspect,
          },
          dataHash,
          dataLayout: {
            offset: dataLayout.offset,
            bytesPerRow: dataLayout.bytesPerRow,
            rowsPerImage: dataLayout.rowsPerImage,
          },
          size: copySize,
        } as RhiCallEventWriteTexture);
      }
      const res = runInside(s, () => direct(destination, data, dataLayout, copySize));
      rememberTinyTextureUpload(s, destination, data, dataLayout, copySize);
      return res;
    });

    install(queue, 'copyExternalImageToTexture', (direct, rawSrc, rawDst, rawSize) => {
      const source = rawSrc as GPUCopyExternalImageSourceInfo;
      const destination = rawDst as GPUCopyExternalImageDestInfo;
      const copySize = rawSize as GPUExtent3DStrict;
      if (shouldRecord(s)) {
        const hId = getHandleId(s, destination.texture, 'texture');
        pushEvent(s, {
          kind: 'copyExternalImageToTexture',
          source: { origin: source.origin, flipY: source.flipY },
          destination: {
            textureHandleId: hId,
            mipLevel: destination.mipLevel,
            origin: destination.origin,
            aspect: destination.aspect,
            colorSpace: destination.colorSpace,
            premultipliedAlpha: destination.premultipliedAlpha,
          },
          copySize,
        });
      }
      const res = runInside(s, () => direct(source, destination, copySize));
      invalidateTinyTextureShadow(s, destination.texture);
      return res;
    });

    install(queue, 'submit', (direct, rawCommandBuffers) => {
      if (!shouldRecord(s)) {
        return runInside(s, () => direct(rawCommandBuffers));
      }
      const commandBuffers = Array.from(rawCommandBuffers as Iterable<GPUCommandBuffer>);
      const cmdHandleIds = commandBuffers.map((cb) => getHandleId(s, cb, 'commandEncoder'));
      pushEvent(s, { kind: 'submit', cmdHandleIds });
      return runInside(s, () => direct(commandBuffers));
    });
  }

  const surface = options.surface;
  if (surface !== undefined) {
    const readSurfaceConfig = () =>
      (
        surface as GPUCanvasContext & {
          getConfiguration?: () => GPUCanvasConfigurationOut | GPUCanvasConfiguration | null;
        }
      ).getConfiguration?.() ?? undefined;
    const recordSurfaceConfig = (requested?: GPUCanvasConfiguration) => {
      const reported = readSurfaceConfig();
      const format = requested?.format ?? reported?.format;
      if (format === undefined) return;
      const colorSpace = reported?.colorSpace ?? requested?.colorSpace;
      s.canvasConfiguration = {
        canvasFormat: format,
        canvasColorSpace: colorSpace === 'display-p3' ? 'display-p3' : 'srgb',
      };
    };
    recordSurfaceConfig();
    install(surface, 'configure', (direct, rawConfig) => {
      const config = rawConfig as GPUCanvasConfiguration;
      const res = runInside(s, () => direct(config));
      recordSurfaceConfig(config);
      return res;
    });
    const seenSurfaceTextures = new WeakSet<object>();
    install(surface, 'getCurrentTexture', (direct) => {
      const texture = runInside(s, () => direct()) as GPUTexture;
      if (texture !== null && typeof texture === 'object') {
        s.swapchainTextures.add(texture);
        if (!seenSurfaceTextures.has(texture)) {
          seenSurfaceTextures.add(texture);
          hookTextureMethods(s, texture);
        }
      }
      return texture;
    });
  }

  let unhooked = false;
  return {
    device,
    ...createRecorderLifecycle(s),
    lookupPipeline(ownerDevice, pipeline) {
      const entry = s.handleMap.get(pipeline);
      if (entry === undefined || entry.device !== ownerDevice) return undefined;
      return s.bootstrapCreates.get(entry.handleId)?.kind === 'createRenderPipeline'
        ? entry.handleId
        : undefined;
    },
    recordCanvasConfiguration(configuration) {
      s.canvasConfiguration = { ...configuration };
    },
    resetForDeviceLoss() {
      s.state = RecorderState.Idle;
      s.requestedFrames = 0;
      s.recordedFrames = 0;
      s.events = [];
      s.blobPool = new Map();
      s.handleMap = new WeakMap();
      s.textureViewHandleMap = new WeakMap();
      s.swapchainTextures = new WeakSet();
      s.deferredSwapchainViews = new WeakMap();
      s.externalTextures = new WeakSet();
      s.pendingExternalBindings = new WeakMap();
      s.bootstrapCreates = new RecorderBootstrap();
      s.descriptorTable = new Map();
      s.tinyTextureShadow = new Map();
      s.snapshotSeededHandles = new Set();
      s.omittedSeeds = new Set();
      s.snapshotGeneration += 1;
      s.snapshotProgress = undefined;
      s.frameIdx = 0;
      s.bootstrap = true;
      s.valid = true;
      s.frameEndReleases = [];
      s.deferredAccelerationStructureBuilds = [];
    },
    valid() {
      return s.valid;
    },
    bootstrapCreatesSize() {
      return s.bootstrapCreates.size;
    },
    bootstrapEvents() {
      return Array.from(s.bootstrapCreates.values());
    },
    descriptorTable() {
      return s.descriptorTable;
    },
    pushExternalEvent(event: RhiCallEvent) {
      pushEvent(s, event);
    },
    pushExternalCreateEvent(resource: object, prefix: string, event: RhiCallEvent): HandleId {
      const cloned = structuredClone(event);
      const id = registerHandle(s, resource, prefix, cloned);
      pushEvent(s, cloned);
      return id;
    },
    unhook() {
      if (unhooked) return;
      unhooked = true;
      for (let i = restores.length - 1; i >= 0; i -= 1) {
        restores[i]?.();
      }
      restores.length = 0;
    },
  };
}
