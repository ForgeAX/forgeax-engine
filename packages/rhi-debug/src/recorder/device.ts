// @forgeax/engine-rhi-debug/src/recorder/device -- device proxy owner.

/// <reference types="@webgpu/types" />

import type {
  BindGroupDescriptor,
  BindGroupLayoutDescriptor,
  Blas,
  BlasDescriptor,
  Buffer,
  BufferDescriptor,
  CommandBuffer,
  CommandEncoderDescriptor,
  ComputePipeline,
  ComputePipelineDescriptor,
  ExternalTexture,
  ExternalTextureDescriptor,
  ExternalTextureSource,
  PipelineLayoutDescriptor,
  PipelineLibrary,
  QuerySet,
  QuerySetDescriptor,
  RenderPipeline,
  RenderPipelineDescriptor,
  RhiCommandEncoder,
  RhiDevice,
  RhiQueue,
  RhiRenderPipelineOps,
  SamplerDescriptor,
  Texture,
  TextureDescriptor,
  TextureViewDescriptor,
  Tlas,
  TlasDescriptor,
} from '@forgeax/engine-rhi';
import { bufferWriteRange, RhiError, textureCopyOrigin } from '@forgeax/engine-rhi';
import { err as makeErr, ok as makeOk, type Result } from '@forgeax/engine-types';
import { projectTextureExtent, textureBlockLayout } from '../texel-layout';
import type {
  HandleId,
  RhiBindResourceKind,
  RhiCallEvent,
  RhiCallEventWriteTexture,
} from '../types';

import type { RecorderDevice, RecorderInternal } from './core';
import {
  allocHandleId,
  ensureTextureCreateEvent,
  getHandleId,
  invalidateTinyTextureShadow,
  isDepthOrStencilFormat,
  promoteBufferUsage,
  pushEvent,
  registerHandle,
  shouldRecord,
  storeOwnedBlob,
  TEXTURE_USAGE_BINDING,
  TEXTURE_USAGE_COPY_DST,
  TEXTURE_USAGE_COPY_SRC,
} from './core';
import { createCommandEncoderProxy, observeIdleResourceMutations } from './encoder';
import { createRenderBundleProxy } from './pass';

const UNKNOWN_EXTERNAL = 'externalTexture:unknown' as HandleId;
const RGBA8_BYTES = 4;

async function recordImportTexture(
  s: RecorderInternal,
  realDevice: RhiDevice,
  texture: GPUTexture,
): Promise<Result<Texture, RhiError>> {
  const res = await realDevice.importTexture(texture);
  if (!res.ok) return res;
  const size = {
    width: texture.width,
    height: texture.height,
    depthOrArrayLayers: texture.depthOrArrayLayers,
  };
  const event: RhiCallEvent = {
    kind: 'createTexture',
    handleId: '' as HandleId,
    desc: {
      ...(texture.label === '' ? {} : { label: texture.label }),
      size,
      mipLevelCount: texture.mipLevelCount,
      sampleCount: texture.sampleCount,
      dimension: texture.dimension,
      format: texture.format,
      usage: texture.usage | TEXTURE_USAGE_COPY_SRC | TEXTURE_USAGE_COPY_DST,
    },
  };
  const resource = res.value as object;
  const handleId = registerHandle(s, resource, 'texture', event);
  if ((texture.usage & TEXTURE_USAGE_COPY_SRC) !== 0) {
    s.descriptorTable.set(handleId, {
      kind: 'texture',
      size,
      format: texture.format,
      mipLevelCount: texture.mipLevelCount,
      usage: texture.usage,
      resource,
    });
  }
  pushEvent(s, event);
  return res;
}

function readExternalPixels(
  source: ExternalTextureSource,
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

function recordImportExternalTexture(
  s: RecorderInternal,
  realDevice: RhiDevice,
  proxy: RhiDevice,
  queue: RhiQueue,
  desc: ExternalTextureDescriptor,
): Result<ExternalTexture, RhiError> {
  const res = realDevice.importExternalTexture(desc);
  if (!res.ok || !shouldRecord(s)) return res;
  const frame = readExternalPixels(desc.source);
  if (frame === undefined) return res;
  const { width, height, pixels } = frame;
  const tex = proxy.createTexture({
    label: `rhi-debug:external-snapshot:${desc.label ?? 'video'}`,
    size: { width, height },
    format: 'rgba8unorm',
    usage: 0x04,
  });
  if (!tex.ok) return res;
  queue.writeTexture(
    { texture: tex.value },
    pixels,
    { bytesPerRow: width * RGBA8_BYTES, rowsPerImage: height },
    { width, height },
  );
  const view = proxy.createTextureView(tex.value, {});
  if (!view.ok) {
    proxy.destroyTexture(tex.value);
    return res;
  }
  const viewId = s.textureViewHandleMap.get(view.value);
  if (viewId !== undefined) {
    s.handleMap.set(res.value as object, { handleId: viewId });
    const pending = s.pendingExternalBindings.get(res.value as object);
    s.pendingExternalBindings.delete(res.value as object);
    for (const { event, index } of pending ?? []) {
      if (event.kind !== 'createBindGroup') continue;
      (event.resourceHandleIds as HandleId[])[index] = viewId;
      const entry = event.entries[index];
      if (entry !== undefined) (entry as { resourceKind: string }).resourceKind = 'textureView';
      if (s.bootstrapCreates.get(event.handleId) === event)
        s.bootstrapCreates.set(event.handleId, event);
      if (!s.events.includes(event)) pushEvent(s, event);
    }
  }
  s.frameEndReleases.push(() => {
    proxy.destroyTexture(tex.value);
  });
  return res;
}

function wrapPipeline<T extends RenderPipeline | ComputePipeline>(
  state: RecorderInternal,
  pipeline: T,
  pipelineHandleId: HandleId,
): T {
  // Preserve native pipeline identity: renderer-owned command paths may pass
  // the opaque handle directly to WebGPU, which rejects a JavaScript Proxy.
  const operation = (pipeline as T & Partial<RhiRenderPipelineOps>).getBindGroupLayout;
  if (operation === undefined) return pipeline;
  const getLayout = operation.bind(pipeline);
  Object.defineProperty(pipeline, 'getBindGroupLayout', {
    configurable: true,
    value: (index: number) => {
      const layout = getLayout(index);
      const event = {
        kind: 'getBindGroupLayout' as const,
        handleId: '' as HandleId,
        pipelineHandleId,
        index,
      };
      registerHandle(state, layout, 'bindGroupLayout', event);
      pushEvent(state, event);
      return layout;
    },
  });
  return pipeline;
}

function stripStageModule<T extends { module: unknown; constants?: unknown }>(stage: T) {
  const { module: _module, constants, ...fields } = stage;
  return constants === undefined ? fields : { ...fields, constants };
}

export function createDeviceProxy(s: RecorderInternal, realDevice: RhiDevice): RhiDevice {
  const proxiedQueue = createQueueProxy(s, realDevice.queue);
  const pipelineLibrary = realDevice.pipelineLibrary;
  const findRenderState = pipelineLibrary?.findRenderState?.bind(pipelineLibrary);
  const collect = pipelineLibrary?.collect?.bind(pipelineLibrary);
  const selectRender = pipelineLibrary?.selectRender?.bind(pipelineLibrary);
  const selectCompute = pipelineLibrary?.selectCompute?.bind(pipelineLibrary);

  const layoutHandleId = (layout: RenderPipelineDescriptor['layout']): HandleId =>
    typeof layout === 'string' ? 'layout:auto' : getHandleId(s, layout as object, 'pipelineLayout');

  const recordCreated = <T extends object>(
    res: Result<T, RhiError>,
    prefix: Parameters<typeof registerHandle>[2],
    event: RhiCallEvent,
  ): Result<T, RhiError> => {
    if (!res.ok) return res;
    registerHandle(s, res.value, prefix, event);
    pushEvent(s, event);
    return res;
  };

  const recordDestroyed = <T extends object>(
    resource: T,
    destroy: () => Result<void, RhiError>,
    kind: 'destroyBuffer' | 'destroyTexture' | 'destroyQuerySet' | 'destroyBlas' | 'destroyTlas',
    onRetire?: (hId: HandleId) => void,
  ): Result<void, RhiError> => {
    const hId = s.handleMap.get(resource)?.handleId;
    const res = destroy();
    if (res.ok && hId !== undefined) {
      onRetire?.(hId);
      pushEvent(s, { kind, handleId: hId });
      s.bootstrapCreates.retire(hId);
    }
    return res;
  };

  const captureRenderPipeline = (
    desc: RenderPipelineDescriptor,
  ): Extract<RhiCallEvent, { kind: 'createRenderPipeline' }> => {
    const event: Extract<RhiCallEvent, { kind: 'createRenderPipeline' }> = {
      kind: 'createRenderPipeline',
      handleId: '' as HandleId,
      desc: {
        ...(desc.label === undefined ? {} : { label: desc.label }),
        vertex: stripStageModule(desc.vertex),
        primitive: desc.primitive,
        depthStencil: desc.depthStencil,
        multisample: desc.multisample,
        ...(desc.fragment === undefined ? {} : { fragment: stripStageModule(desc.fragment) }),
      },
      layoutHandleId: layoutHandleId(desc.layout),
      vertexShaderModuleHandleId:
        desc.vertex === undefined
          ? undefined
          : getHandleId(s, desc.vertex.module as object, 'shaderModule'),
      fragmentShaderModuleHandleId:
        desc.fragment === undefined
          ? undefined
          : getHandleId(s, desc.fragment.module as object, 'shaderModule'),
    };
    return { ...event, desc: structuredClone(event.desc) };
  };
  const captureComputePipeline = (
    desc: ComputePipelineDescriptor,
  ): Extract<RhiCallEvent, { kind: 'createComputePipeline' }> => {
    const event: Extract<RhiCallEvent, { kind: 'createComputePipeline' }> = {
      kind: 'createComputePipeline',
      handleId: '' as HandleId,
      desc: {
        ...(desc.label === undefined ? {} : { label: desc.label }),
        compute: JSON.parse(JSON.stringify(desc.compute)),
      },
      layoutHandleId: layoutHandleId(desc.layout),
      computeShaderModuleHandleId: getHandleId(s, desc.compute.module as object, 'shaderModule'),
    };
    return { ...event, desc: structuredClone(event.desc) };
  };
  const recordComputePipeline = (
    pipeline: ComputePipeline,
    event: Extract<RhiCallEvent, { kind: 'createComputePipeline' }>,
  ): Result<ComputePipeline, RhiError> => {
    const pipelineId = registerHandle(s, pipeline as object, 'computePipeline', event);
    pushEvent(s, event);
    return makeOk(wrapPipeline(s, pipeline, pipelineId));
  };
  const recordRenderPipeline = (
    pipeline: RenderPipeline,
    event: Extract<RhiCallEvent, { kind: 'createRenderPipeline' }>,
  ): Result<RenderPipeline, RhiError> => {
    const pipelineId = registerHandle(s, pipeline as object, 'renderPipeline', event, realDevice);
    pushEvent(s, event);
    return makeOk(wrapPipeline(s, pipeline, pipelineId));
  };

  const wrapSelectResult = <T extends RenderPipeline | ComputePipeline>(
    result: Result<T | undefined, RhiError> | Promise<Result<T | undefined, RhiError>>,
    recordFn: (pipeline: T) => Result<T, RhiError>,
  ) => {
    const record = (value: Result<T | undefined, RhiError>) =>
      !value.ok || value.value === undefined || s.handleMap.has(value.value as object)
        ? value
        : recordFn(value.value);
    // forgeax-async-whitelist: dom-native - preserve selected native completion through capture.
    return 'ok' in result ? record(result) : result.then(record);
  };

  const wrapAsyncPipeline =
    <D, T extends RenderPipeline | ComputePipeline>(
      create: (desc: D) => Result<T, RhiError> | Promise<Result<T, RhiError>>,
      capture: (desc: D) => RhiCallEvent,
      recordFn: (pipeline: T, event: never) => Result<T, RhiError>,
    ) =>
    (desc: D): Result<T, RhiError> | Promise<Result<T, RhiError>> => {
      try {
        const completion = create.call(realDevice, desc);
        const event = capture(desc);
        // forgeax-async-whitelist: dom-native - preserve backend pipeline completion through capture.
        const record = (result: Result<T, RhiError>) =>
          result.ok ? recordFn(result.value, event as never) : result;
        return 'ok' in completion ? record(completion) : completion.then(record);
      } catch (cause) {
        return Promise.reject(cause);
      }
    };

  // Debug records the recipe selected by the fast path as well as native misses.
  // Materializing diagnostic events is confined to this opt-in recorder.
  const recordedLibrary: PipelineLibrary | undefined =
    pipelineLibrary === undefined
      ? undefined
      : selectRender === undefined && selectCompute === undefined
        ? pipelineLibrary
        : {
            ...(pipelineLibrary.pendingRuntimeCompilation === undefined
              ? {}
              : {
                  pendingRuntimeCompilation: () => pipelineLibrary.pendingRuntimeCompilation?.(),
                }),
            ...(findRenderState === undefined
              ? {}
              : {
                  findRenderState: (dependencies, matches) =>
                    findRenderState(dependencies, matches),
                }),
            ...(collect === undefined ? {} : { collect: () => collect() }),
            inspect: (options) => pipelineLibrary.inspect(options),
            export: (limits, options) => pipelineLibrary.export(limits, options),
            prepare: (manifest, options) => pipelineLibrary.prepare(manifest, options),
            ...(selectRender === undefined
              ? {}
              : {
                  selectRender: (state, dependencies, completed) =>
                    wrapSelectResult(selectRender(state, dependencies, completed), (pipeline) =>
                      recordRenderPipeline(
                        pipeline,
                        captureRenderPipeline({
                          ...state.value,
                          layout: dependencies.layout,
                          vertex: {
                            ...(state.value.vertex as object),
                            module: dependencies.vertex,
                          },
                          ...(dependencies.fragment === undefined
                            ? {}
                            : {
                                fragment: {
                                  ...(state.value.fragment as object),
                                  module: dependencies.fragment,
                                },
                              }),
                        } as RenderPipelineDescriptor),
                      ),
                    ),
                }),
            ...(selectCompute === undefined
              ? {}
              : {
                  selectCompute: (state, dependencies, completed) =>
                    wrapSelectResult(selectCompute(state, dependencies, completed), (pipeline) =>
                      recordComputePipeline(
                        pipeline,
                        captureComputePipeline({
                          ...state.value,
                          layout: dependencies.layout,
                          compute: {
                            ...(state.value.compute as object),
                            module: dependencies.compute,
                          },
                        } as ComputePipelineDescriptor),
                      ),
                    ),
                }),
          };

  // Expose the real RhiDevice for standalone createShaderModule calls.
  // engine-rhi-webgpu's createShaderModule uses RAW_DEVICE_MAP (WeakMap)
  // to reverse-lookup the GPUDevice. The proxy is a different JS object
  // from the RhiDevice that makeRhiDevice registered, so WeakMap.get(proxy)
  // returns undefined and createShaderModule returns shader-compile-failed.
  // The _realDevice property lets callers pass the real RhiDevice directly.
  const d: RecorderDevice = {
    ...(recordedLibrary === undefined ? {} : { pipelineLibrary: recordedLibrary }),
    _realDevice: realDevice,

    get adapterInfo() {
      return realDevice.adapterInfo;
    },
    get caps() {
      return realDevice.caps;
    },
    get features() {
      return realDevice.features;
    },
    get limits() {
      return realDevice.limits;
    },
    probeTextureFormatCapability() {
      return realDevice.probeTextureFormatCapability();
    },
    get queue() {
      return proxiedQueue;
    },
    get lost() {
      return realDevice.lost;
    },

    createBuffer(desc: BufferDescriptor) {
      // COPY_SRC promotion (D-5): every recorded resource must be readable
      // back via copyBufferToBuffer so snapshotResource can capture its GPU
      // bytes at frame-header time. Promote the live resource's usage too,
      // not just the recorded event — a buffer created without COPY_SRC is
      // an invalid copy source on the real device. Mappable buffers are
      // skipped (MAP_READ|COPY_SRC is invalid) — they are staging buffers,
      // never snapshot targets.
      const promotedUsage = promoteBufferUsage(desc.usage ?? 0);
      const res = realDevice.createBuffer({ ...desc, usage: promotedUsage });
      if (!res.ok) return res;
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
      const bufResource = res.value as object;
      const bufHandleId = registerHandle(s, bufResource, 'buffer', event);
      s.descriptorTable.set(bufHandleId, {
        kind: 'buffer',
        size: desc.size ?? 0,
        usage: promotedUsage,
        resource: bufResource,
      });
      if (realDevice.caps.backendKind === 'wgpu-webgl2' && (promotedUsage & 0x10) !== 0) {
        // wgpu's GLES copy path returns zero bytes for INDEX buffers even
        // while the same buffers draw correctly. Keep only this debug-owned
        // seed shadow; unknown mapped or GPU-written contents stay unseeded.
        let shadow: Uint8Array | null = null;
        if (!desc.mappedAtCreation) {
          try {
            shadow = new Uint8Array(desc.size ?? 0);
          } catch {
            // A very large buffer may have no available CPU shadow memory.
          }
        }
        s.indexBufferShadow.set(bufHandleId, shadow);
      }
      pushEvent(s, event);
      return res;
    },

    createTexture(desc: TextureDescriptor) {
      // Snapshot promotion (D-5): a texture needs COPY_SRC for GPU readback
      // and COPY_DST for queue.writeTexture bootstrap seeding. Promote the
      // live resource's usage as well as the recorded event's so replay can
      // restore the captured color bytes on a fresh device.
      // MSAA textures are never snapshotted, and on WebGL2 any usage beyond
      // RENDER_ATTACHMENT moves them off the multisampled renderbuffer path
      // onto a glow texStorage2DMultisample panic.
      const webgl2Multisampled =
        realDevice.caps.backendKind === 'wgpu-webgl2' && (desc.sampleCount ?? 1) > 1;
      const promotedUsage = webgl2Multisampled
        ? (desc.usage ?? 0)
        : (desc.usage ?? 0) |
          TEXTURE_USAGE_COPY_SRC |
          TEXTURE_USAGE_COPY_DST |
          (isDepthOrStencilFormat(desc.format) ? TEXTURE_USAGE_BINDING : 0) |
          (desc.format === 'depth32float' ? 0x10 : 0);
      const res = realDevice.createTexture({ ...desc, usage: promotedUsage });
      if (!res.ok) return res;
      const event: RhiCallEvent = {
        kind: 'createTexture',
        handleId: '' as HandleId,
        desc: {
          ...(desc.label === undefined ? {} : { label: desc.label }),
          size: desc.size ?? { width: 1, height: 1 },
          mipLevelCount: desc.mipLevelCount,
          sampleCount: desc.sampleCount,
          dimension: desc.dimension,
          format: desc.format ?? ('bgra8unorm' as GPUTextureFormat),
          usage: promotedUsage,
          viewFormats: desc.viewFormats,
          textureBindingViewDimension: desc.textureBindingViewDimension,
        },
      };
      const texResource = res.value as object;
      const texHandleId = registerHandle(s, texResource, 'texture', event);
      s.descriptorTable.set(texHandleId, {
        kind: 'texture',
        size: desc.size ?? { width: 1, height: 1 },
        format: desc.format ?? ('bgra8unorm' as GPUTextureFormat),
        ...(desc.sampleCount !== undefined ? { sampleCount: desc.sampleCount } : {}),
        ...(desc.mipLevelCount !== undefined ? { mipLevelCount: desc.mipLevelCount } : {}),
        usage: promotedUsage,
        ...(desc.textureBindingViewDimension === undefined
          ? {}
          : { textureBindingViewDimension: desc.textureBindingViewDimension }),
        resource: texResource,
      });
      pushEvent(s, event);
      return res;
    },

    nativeDevice() {
      return realDevice.nativeDevice();
    },

    importTexture(texture: GPUTexture) {
      return recordImportTexture(s, realDevice, texture);
    },

    importExternalTexture(desc) {
      return recordImportExternalTexture(s, realDevice, d, proxiedQueue, desc);
    },

    createTextureView(texture: Texture, desc: TextureViewDescriptor) {
      const res = realDevice.createTextureView(texture, desc);
      if (!res.ok) return res;
      const srcId = getHandleId(s, texture as object, 'texture');
      const textureError = ensureTextureCreateEvent(s, texture as object, srcId, desc.format);
      if (textureError !== undefined) {
        return makeErr(
          RhiError.runtimeFailure(
            'texture-view creation to remain representable in the capture graph',
            textureError.hint,
            {
              error: {
                code: textureError.code,
                message:
                  'cause' in textureError.detail ? textureError.detail.cause : textureError.hint,
                name: 'RhiDebugError',
              },
            },
          ),
        );
      }
      const viewId = registerHandle(s, res.value as object, 'textureView');
      s.textureViewHandleMap.set(res.value, viewId);

      const event: RhiCallEvent = {
        kind: 'createTextureView',
        sourceHandleId: srcId,
        resultHandleId: viewId,
        desc: {
          format: desc.format,
          dimension: desc.dimension,
          usage: desc.usage,
          aspect: desc.aspect,
          baseMipLevel: desc.baseMipLevel,
          mipLevelCount: desc.mipLevelCount,
          baseArrayLayer: desc.baseArrayLayer,
          arrayLayerCount: desc.arrayLayerCount,
        },
      };
      s.bootstrapCreates.set(viewId, event);
      pushEvent(s, event);
      return res;
    },

    createSampler(desc?: SamplerDescriptor | undefined) {
      return recordCreated(realDevice.createSampler(desc), 'sampler', {
        kind: 'createSampler',
        handleId: '' as HandleId,
        desc: desc as Partial<GPUSamplerDescriptor> | undefined,
      });
    },

    createBindGroupLayout(desc: BindGroupLayoutDescriptor) {
      return recordCreated(realDevice.createBindGroupLayout(desc), 'bindGroupLayout', {
        kind: 'createBindGroupLayout',
        handleId: '' as HandleId,
        desc: { label: desc.label, entries: desc.entries ?? [] },
      });
    },

    createBindGroup(desc: BindGroupDescriptor) {
      const res = realDevice.createBindGroup(desc);
      if (!res.ok) return res;
      const layoutId = getHandleId(s, desc.layout as object, 'bindGroupLayout');
      const resourceHandleIds: HandleId[] = [];
      const unresolvedExternal: { key: object; index: number }[] = [];
      const entries = Array.from(desc.entries).map((e, index) => {
        const r = e.resource;
        const entry: {
          binding: number;
          resourceKind: RhiBindResourceKind;
          bufferOffset?: number;
          bufferSize?: number;
        } = { binding: e.binding, resourceKind: r.kind };
        if (r.kind === 'buffer') {
          resourceHandleIds.push(getHandleId(s, r.value.buffer as object, 'buffer'));
          if (r.value.offset !== undefined) entry.bufferOffset = r.value.offset;
          if (r.value.size !== undefined) entry.bufferSize = r.value.size;
        } else if (r.kind === 'externalTexture') {
          const viewId = s.handleMap.get(r.value as object)?.handleId;
          if (viewId === undefined) {
            resourceHandleIds.push(UNKNOWN_EXTERNAL);
            unresolvedExternal.push({ key: r.value as object, index });
          } else {
            entry.resourceKind = 'textureView';
            resourceHandleIds.push(viewId);
          }
        } else {
          const prefix = r.kind === 'accelerationStructure' ? 'tlas' : r.kind;
          resourceHandleIds.push(getHandleId(s, r.value as object, prefix));
        }
        return entry;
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
      registerHandle(s, res.value as object, 'bindGroup', event);
      pushEvent(s, event);
      return res;
    },

    createPipelineLayout(desc: PipelineLayoutDescriptor) {
      const res = realDevice.createPipelineLayout(desc);
      if (!res.ok) return res;
      return recordCreated(res, 'pipelineLayout', {
        kind: 'createPipelineLayout',
        handleId: '' as HandleId,
        bglHandleIds: Array.from(desc.bindGroupLayouts).map((bgl) =>
          getHandleId(s, bgl as object, 'bindGroupLayout'),
        ),
      });
    },

    createRenderPipeline(desc: RenderPipelineDescriptor) {
      const res = realDevice.createRenderPipeline(desc);
      return res.ok ? recordRenderPipeline(res.value, captureRenderPipeline(desc)) : res;
    },
    ...(realDevice.createRenderPipelineAsync === undefined
      ? {}
      : {
          createRenderPipelineAsync: wrapAsyncPipeline(
            realDevice.createRenderPipelineAsync,
            captureRenderPipeline,
            recordRenderPipeline,
          ),
        }),

    createComputePipeline(desc: ComputePipelineDescriptor) {
      const result = realDevice.createComputePipeline(desc);
      return result.ok ? recordComputePipeline(result.value, captureComputePipeline(desc)) : result;
    },
    ...(realDevice.createComputePipelineAsync === undefined
      ? {}
      : {
          createComputePipelineAsync: wrapAsyncPipeline(
            realDevice.createComputePipelineAsync,
            captureComputePipeline,
            recordComputePipeline,
          ),
        }),

    createQuerySet(desc: QuerySetDescriptor) {
      return recordCreated(realDevice.createQuerySet(desc), 'querySet', {
        kind: 'createQuerySet',
        handleId: '' as HandleId,
        desc: {
          ...(desc.label === undefined ? {} : { label: desc.label }),
          type: desc.type ?? 'occlusion',
          count: desc.count ?? 0,
        },
      });
    },

    createBlas(desc: BlasDescriptor) {
      return recordCreated(realDevice.createBlas(desc), 'blas', {
        kind: 'createBlas',
        handleId: '' as HandleId,
        desc: JSON.parse(JSON.stringify(desc)),
      });
    },
    createTlas(desc: TlasDescriptor) {
      return recordCreated(realDevice.createTlas(desc), 'tlas', {
        kind: 'createTlas',
        handleId: '' as HandleId,
        desc: JSON.parse(JSON.stringify(desc)),
      });
    },
    destroyBlas(blas: Blas) {
      return recordDestroyed(blas as object, () => realDevice.destroyBlas(blas), 'destroyBlas');
    },
    destroyTlas(tlas: Tlas) {
      return recordDestroyed(tlas as object, () => realDevice.destroyTlas(tlas), 'destroyTlas');
    },

    destroyBuffer(buf: Buffer) {
      return recordDestroyed(
        buf as object,
        () => realDevice.destroyBuffer(buf),
        'destroyBuffer',
        (hId) => {
          s.descriptorTable.delete(hId);
          s.indexBufferShadow.delete(hId);
        },
      );
    },

    destroyQuerySet(querySet: QuerySet) {
      return recordDestroyed(
        querySet as object,
        () => realDevice.destroyQuerySet(querySet),
        'destroyQuerySet',
      );
    },

    destroyTexture(tex: Texture) {
      return recordDestroyed(
        tex as object,
        () => realDevice.destroyTexture(tex),
        'destroyTexture',
        (hId) => {
          s.descriptorTable.delete(hId);
          s.tinyTextureShadow.delete(hId);
        },
      );
    },

    createRenderBundleEncoder(desc) {
      const result = realDevice.createRenderBundleEncoder(desc);
      return result.ok ? makeOk(createRenderBundleProxy(s, result.value)) : result;
    },

    createCommandEncoder(desc?: CommandEncoderDescriptor | undefined) {
      const res = realDevice.createCommandEncoder(desc);
      if (!res.ok) return res;
      // Idle fast-path: return the real (un-proxied) encoder when not
      // recording. One gate here elides the proxy wrapper AND every
      // beginRenderPass/draw/setBindGroup/copy* call that would otherwise
      // route through proxyCmdEncoder + proxyRenderPass only to be dropped
      // by the pushEvent gate. Safe because a frame body runs synchronously
      // in one rAF callback: createCommandEncoder -> passes -> queue.submit
      // all observe the same recorder state (arm() only fires between frames),
      // so an idle-created encoder's whole frame is consistently un-recorded,
      // matching the now-gated queue.submit which skips its handle lookup.
      if (!shouldRecord(s)) {
        // Ray Query builds and WebGL2 INDEX writes change a later capture's
        // starting state; other idle encoders keep the direct fast path.
        return realDevice.caps.rayQuery.supported || s.indexBufferShadow.size > 0
          ? makeOk(observeIdleResourceMutations(s, res.value))
          : res;
      }
      const cmdId = allocHandleId('commandEncoder');
      pushEvent(s, {
        kind: 'createCommandEncoder',
        cmdHandleId: cmdId,
        desc: desc as Partial<GPUCommandEncoderDescriptor> | undefined,
      });
      const proxyEnc = createCommandEncoderProxy(s, res.value, cmdId);
      return makeOk(proxyEnc as RhiCommandEncoder) as Result<
        RhiCommandEncoder,
        import('@forgeax/engine-rhi').RhiError
      >;
    },
  };
  return d;
}

function rawBytes(data: ArrayBufferView | ArrayBuffer): Uint8Array {
  return ArrayBuffer.isView(data)
    ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
    : new Uint8Array(data);
}

function isTinyTextureLayoutEligible(
  entry: ReturnType<RecorderInternal['descriptorTable']['get']>,
  extent: ReturnType<typeof projectTextureExtent>,
  copy: ReturnType<typeof projectTextureExtent>,
  block: ReturnType<typeof textureBlockLayout>,
  destination: Parameters<RhiQueue['writeTexture']>[0],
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
  destination: Parameters<RhiQueue['writeTexture']>[0],
  data: Parameters<RhiQueue['writeTexture']>[1],
  dataLayout: Parameters<RhiQueue['writeTexture']>[2],
  copySize: Parameters<RhiQueue['writeTexture']>[3],
): void {
  const handleId = s.handleMap.get(destination.texture as object)?.handleId;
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
  s.tinyTextureShadow.set(handleId, tight);
}

function createQueueProxy(s: RecorderInternal, realQueue: RhiQueue): RhiQueue {
  return {
    writeBuffer(
      buffer: Buffer,
      bufferOffset: number,
      data: ArrayBufferView | ArrayBuffer,
      dataOffset?: number,
      size?: number,
    ) {
      const recording = shouldRecord(s);
      const shadowId = s.handleMap.get(buffer as object)?.handleId;
      const shadow = shadowId === undefined ? undefined : s.indexBufferShadow.get(shadowId);
      if (!recording && shadow === undefined)
        return realQueue.writeBuffer(buffer, bufferOffset, data, dataOffset, size);
      const raw = rawBytes(data);
      const range = bufferWriteRange(data, dataOffset, size);
      if (!range.ok) return range;
      const sz = range.value.byteLength;
      const slice = raw.slice(range.value.byteOffset, range.value.byteOffset + sz);
      const result = realQueue.writeBuffer(buffer, bufferOffset, data, dataOffset, size);
      if (!result.ok) return result;
      if (shadowId !== undefined && s.indexBufferShadow.has(shadowId)) {
        if (shadow !== null && shadow !== undefined && bufferOffset + sz <= shadow.byteLength)
          shadow.set(slice, bufferOffset);
        else if (bufferOffset === 0 && sz === s.descriptorTable.get(shadowId)?.size)
          s.indexBufferShadow.set(shadowId, slice);
        else s.indexBufferShadow.set(shadowId, null);
      }
      if (recording) {
        const hId = getHandleId(s, buffer as object, 'buffer');
        const dataHash = storeOwnedBlob(s, slice.buffer as ArrayBuffer);
        pushEvent(s, { kind: 'writeBuffer', handleId: hId, bufferOffset, dataHash, size: sz });
      }
      return result;
    },
    writeTexture(destination, data, dataLayout, copySize) {
      if (shouldRecord(s)) {
        const hId = getHandleId(s, destination.texture as object, 'texture');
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
      const result = realQueue.writeTexture(destination, data, dataLayout, copySize);
      if (result.ok) rememberTinyTextureUpload(s, destination, data, dataLayout, copySize);
      return result;
    },
    copyExternalImageToTexture(source, destination, copySize) {
      if (shouldRecord(s)) {
        const hId = getHandleId(s, destination.texture as object, 'texture');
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
      const result = realQueue.copyExternalImageToTexture(source, destination, copySize);
      if (result.ok) invalidateTinyTextureShadow(s, destination.texture as object);
      return result;
    },
    submit(commandBuffers: readonly CommandBuffer[]) {
      if (shouldRecord(s)) {
        pushEvent(s, {
          kind: 'submit',
          cmdHandleIds: commandBuffers.map((cb) => getHandleId(s, cb as object, 'commandBuffer')),
        });
      }
      return realQueue.submit(commandBuffers);
    },
    onSubmittedWorkDone: () => realQueue.onSubmittedWorkDone(),
    ...(realQueue.holdCompletions === undefined
      ? {}
      : { holdCompletions: () => realQueue.holdCompletions?.() ?? (() => {}) }),
    ...(realQueue.onSubmittedWorkDoneUnheld === undefined
      ? {}
      : {
          onSubmittedWorkDoneUnheld: () =>
            realQueue.onSubmittedWorkDoneUnheld?.() ?? realQueue.onSubmittedWorkDone(),
        }),
  };
}
