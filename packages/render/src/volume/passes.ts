import type {
  GraphBuffer,
  GraphTextureView,
  RenderGraphBuilder,
} from '@forgeax/engine-render-graph';
import { RenderGraphError } from '@forgeax/engine-render-graph';
import type {
  BindGroup,
  BindGroupEntry,
  BindGroupLayout,
  RenderPipeline,
  Sampler,
  Texture,
  TextureView,
} from '@forgeax/engine-rhi';
import { RhiError } from '@forgeax/engine-rhi';
import { err, ok, type Result } from '@forgeax/engine-types';
import { bgBuf, bgSamp, bgView } from '../assembly/bgl-helpers';
import { stockUtilityShaderFactory } from '../assembly/utility-shader-prewarm';
import { tryResult } from '../gpu-resource';
import { GPU_TEXTURE_USAGE_TEXTURE_BINDING } from '../gpu-texture-usage';
import { GPU_BUFFER_USAGE_COPY_DST, GPU_BUFFER_USAGE_UNIFORM } from '../gpu-usage';
import type { StandardClusterGraphBuffers } from '../pipeline/standard-lighting/graph';
import { resolveVolumetricFogProfile } from '../pipeline/standard-profile';
import { SkyPass } from '../record/gpu-pass-timing/sky-pass-names';
import type { _InternalRenderPipelineContext } from '../record/render-context';
import { VIEW_UNIFORM_BYTES } from '../record/view-ubo';
import type { VolumetricFogFrameContext, VolumetricFogShaderSources } from '../render-contract';
import type {
  RenderPipelineFrame,
  RenderPipelineTarget,
  RenderPipelineTopology,
} from '../render-pipeline';
import { recordContext } from '../world/view-record-context';
import { MAX_VOLUMETRIC_FOG_OWNERS } from './component';
import { volumeCompositeScissor } from './composite-scissor';
import {
  additionalVolumeDensityBinding,
  type ComputeState,
  type VolumeProgramContext,
  volumeCompositeState,
  volumeComputeState,
} from './programs';
import type { VolumetricFogResources } from './resources';
import {
  createVolumetricFogResources,
  VOLUME_PACKING_Z,
  VOLUMETRIC_FOG_PARAMS_BYTES,
} from './resources';

interface VolumetricFogPassInputs {
  readonly compositeNeighbors?: 2 | 4 | 8;
  readonly resources: VolumetricFogResources;
  readonly linearHdr: RenderPipelineTarget;
  readonly sceneDepth: GraphTextureView;
  readonly density: GraphTextureView;
  readonly additionalDensities?: readonly GraphTextureView[];
  readonly params: GraphBuffer;
  readonly view: GraphBuffer;
  readonly directionalShadow?: GraphTextureView;
  readonly spotShadow: GraphTextureView | undefined;
  /** The single Standard Cluster light payload consumed by all volume stages. */
  readonly lightData: GraphBuffer;
  /** The Cluster uniform carries the admitted light count for slot guards. */
  readonly clusterUniform: GraphBuffer;
  readonly atmosphereTransmittance?: GraphTextureView | undefined;
  readonly projector?: GraphTextureView;
  /** Stable world-space cloud shadow map sampled at each volume point. */
  readonly cloudShadow?: GraphTextureView;
}
function pipelineError(stage: string): RhiError {
  return RhiError.unavailable(
    `volumetric fog ${stage} pipeline to be available`,
    'construct the renderer through a backend pack with shader module support',
  );
}
function shaderSource(
  frame: RenderPipelineFrame,
  stage: keyof VolumetricFogShaderSources,
): string | import('@forgeax/engine-types').ShaderSource {
  const source = frame.volumetricFogShaders?.[stage];
  if (source === undefined) throw pipelineError(`${stage} shader source`);
  return source;
}
function volumeContext(frame: RenderPipelineFrame): VolumeProgramContext {
  const runtime = (frame as _InternalRenderPipelineContext).runtime;
  const factory = stockUtilityShaderFactory(runtime);
  if (factory === undefined) throw pipelineError('shader module factory');
  return {
    device: runtime.device,
    deviceScope: recordContext(runtime).deviceScope,
    shaderModuleFactory: factory,
  };
}

export { additionalVolumeDensityBinding } from './programs';

function volumeBindGroup(
  frame: RenderPipelineFrame,
  layout: BindGroupLayout,
  entries: readonly BindGroupEntry[],
): BindGroup {
  const group = frame.runtime.device.createBindGroup({ layout, entries });
  if (!group.ok) throw group.error;
  return group.value;
}
function importTextureView(
  graph: RenderGraphBuilder<RenderPipelineFrame>,
  label: string,
  format: GPUTextureFormat,
  size: { readonly width: number; readonly height: number; readonly depthOrArrayLayers: number },
  dimension: '2d' | '3d',
  resolveTexture: (frame: RenderPipelineFrame) => Texture,
  resolveView: (frame: RenderPipelineFrame) => TextureView,
): Result<GraphTextureView, RenderGraphError> {
  const texture = graph.importTexture(
    label,
    { format, size, dimension, usage: GPU_TEXTURE_USAGE_TEXTURE_BINDING },
    resolveTexture,
  );
  if (!texture.ok) return texture;
  return graph.importView(texture.value, { label: `${label}.view`, dimension }, resolveView);
}
function requireVolumeContext(
  frame: RenderPipelineFrame,
  stage: string,
): VolumetricFogFrameContext {
  const context = frame.volumetricFog as VolumetricFogFrameContext | undefined;
  if (context === undefined) throw pipelineError(stage);
  return context;
}
type ImportedVolumeInputs = Omit<VolumetricFogPassInputs, 'resources'>;
const sampledAccess = (resource: GraphTextureView | undefined) =>
  resource === undefined ? [] : [{ resource, usage: 'sampled-read' as const }];

function importVolumeInputs(
  graph: RenderGraphBuilder<RenderPipelineFrame>,
  topology: RenderPipelineTopology,
  linearHdr: RenderPipelineTarget,
  sceneDepth: GraphTextureView,
  directionalShadow: GraphTextureView | undefined,
  spotShadow: GraphTextureView | undefined,
  clusterBuffers: StandardClusterGraphBuffers | null,
  cloudShadow: GraphTextureView | undefined,
): Result<ImportedVolumeInputs | undefined, RenderGraphError> {
  const volume = topology.volumetricFog;
  if (volume?.enabled !== true || volume.format === undefined || volume.extent === undefined)
    return ok(undefined);
  if (clusterBuffers === null || clusterBuffers.kind !== 'storage') {
    return err(
      new RenderGraphError({
        code: 'resource-descriptor-invalid',
        expected: 'volumetric fog consumes the Standard Cluster light buffers',
        hint: 'enable the storage-backed Standard Cluster transport before enabling volumetric fog',
        detail: {
          resourceLabel: 'volumetric-fog',
          field: 'clusterBuffers',
          expected: 'StandardClusterGraphBuffers',
          actual: 'missing',
        },
      }),
    );
  }
  const extent3d = (e: {
    readonly width: number;
    readonly height: number;
    readonly depth: number;
  }) => ({ width: e.width, height: e.height, depthOrArrayLayers: e.depth });
  return tryResult((u) => {
    const density = u(
      importTextureView(
        graph,
        'volume-density',
        volume.format as GPUTextureFormat,
        extent3d(volume.extent as { width: number; height: number; depth: number }),
        '3d',
        (frame) => requireVolumeContext(frame, 'density residency').densityTexture,
        (frame) => requireVolumeContext(frame, 'density view residency').densityView,
      ),
    );
    const additionalDensities = (volume.additional ?? []).map((member, index) => {
      const readLocal = (frame: RenderPipelineFrame, stage: string) => {
        const value = frame.volumetricFog?.additional?.[index];
        if (value === undefined) throw pipelineError(stage);
        return value;
      };
      return u(
        importTextureView(
          graph,
          `volume-density-${index + 1}`,
          member.format,
          extent3d(member.extent),
          '3d',
          (frame) => readLocal(frame, 'local density residency').densityTexture,
          (frame) => readLocal(frame, 'local density view residency').densityView,
        ),
      );
    });
    const params = u(
      graph.importBuffer(
        'volume-params',
        {
          size: VOLUMETRIC_FOG_PARAMS_BYTES,
          usage: GPU_BUFFER_USAGE_UNIFORM | GPU_BUFFER_USAGE_COPY_DST,
        },
        (frame) => requireVolumeContext(frame, 'parameter residency').paramsBuffer,
      ),
    );
    const view = u(
      graph.importBuffer(
        'volume-view',
        { size: VIEW_UNIFORM_BYTES, usage: GPU_BUFFER_USAGE_UNIFORM | GPU_BUFFER_USAGE_COPY_DST },
        (frame) => frame.pipelineState.viewUniformBuffer,
      ),
    );
    const projector =
      volume.projector === undefined
        ? undefined
        : u(
            importTextureView(
              graph,
              'spot-projector',
              'rgba8unorm-srgb',
              { width: 128, height: 128, depthOrArrayLayers: 1 },
              '2d',
              (frame) => {
                const tex = (frame.volumetricFog as VolumetricFogFrameContext | undefined)
                  ?.projectorTexture;
                if (tex === undefined) throw pipelineError('projector residency');
                return tex;
              },
              (frame) => {
                const v = (frame.volumetricFog as VolumetricFogFrameContext | undefined)
                  ?.projectorView;
                if (v === undefined) throw pipelineError('projector view residency');
                return v;
              },
            ),
          );
    return {
      linearHdr,
      sceneDepth,
      density,
      additionalDensities,
      params,
      view,
      ...(directionalShadow === undefined ? {} : { directionalShadow }),
      spotShadow,
      lightData: clusterBuffers.lightData,
      clusterUniform: clusterBuffers.clusterUniform,
      ...(projector === undefined ? {} : { projector }),
      ...(cloudShadow === undefined ? {} : { cloudShadow }),
    };
  });
}
export function addAuthoredVolumetricFogPasses(
  graph: RenderGraphBuilder<RenderPipelineFrame>,
  topology: RenderPipelineTopology,
  linearHdr: RenderPipelineTarget,
  sceneDepth: GraphTextureView,
  directionalShadow: GraphTextureView | undefined,
  spotShadow: GraphTextureView | undefined,
  clusterBuffers: StandardClusterGraphBuffers | null,
  cloudShadow?: GraphTextureView,
  atmosphereTransmittance?: GraphTextureView,
): Result<void, RenderGraphError> {
  const imported = importVolumeInputs(
    graph,
    topology,
    linearHdr,
    sceneDepth,
    directionalShadow,
    spotShadow,
    clusterBuffers,
    cloudShadow,
  );
  if (!imported.ok) return imported;
  if (imported.value === undefined) return ok(undefined);
  const resources = createVolumetricFogResources(
    graph,
    topology.volumetricFog?.froxelExtent ?? { width: 64, height: 64, depth: 64 },
    topology.volumetricFog?.resolvedExtent,
  );
  if (!resources.ok) return resources;
  return addVolumetricFogPasses(graph, {
    ...imported.value,
    compositeNeighbors:
      resolveVolumetricFogProfile(topology.standardProfile ?? {}).quality === 'low' ? 4 : 8,
    atmosphereTransmittance,
    resources: resources.value,
  });
}
function addVolumetricFogPasses(
  graph: RenderGraphBuilder<RenderPipelineFrame>,
  inputs: VolumetricFogPassInputs,
): Result<void, RenderGraphError> {
  const dispatchX = Math.ceil(inputs.resources.extent.width / 8);
  const dispatchY = Math.ceil(inputs.resources.extent.height / 8);
  const packedLayers = Math.ceil(inputs.resources.extent.depth / VOLUME_PACKING_Z);
  const resolvedDispatchX = Math.ceil(inputs.resources.resolvedExtent.width / 8);
  const resolvedDispatchY = Math.ceil(inputs.resources.resolvedExtent.height / 8);
  let inject: ComputeState | undefined;
  let integrate: ComputeState | undefined;
  let temporal: ComputeState | undefined;
  let composite: RenderPipeline | undefined;
  let compositeLayout: BindGroupLayout | undefined;
  let shadowSampler: Sampler | undefined;
  let linearSampler: Sampler | undefined;
  let densitySampler: Sampler | undefined;
  let compositeSampler: Sampler | undefined;
  const injected = graph.addComputePass(SkyPass.volumeInject, {
    accesses: [
      { resource: inputs.params, usage: 'uniform-read' },
      { resource: inputs.view, usage: 'uniform-read' },
      ...sampledAccess(inputs.directionalShadow),
      { resource: inputs.lightData, usage: 'storage-read' },
      { resource: inputs.clusterUniform, usage: 'uniform-read' },
      ...sampledAccess(inputs.projector),
      { resource: inputs.resources.froxelView, usage: 'storage-write' },
      ...sampledAccess(inputs.spotShadow),
    ],
    encodeDirect: (pass, frame, resources) => {
      inject ??= volumeComputeState(
        volumeContext(frame),
        shaderSource(frame, 'inject'),
        'volume_inject',
      );
      // An unshadowed receiver still binds the device's initialized depth array.
      const fallback = (frame as _InternalRenderPipelineContext).pipelineState
        .shadowArrayFallbackTextureView;
      const spotShadow =
        inputs.spotShadow === undefined
          ? fallback
          : resources.textureView(inputs.spotShadow).unwrap();
      const shadow =
        inputs.directionalShadow === undefined
          ? spotShadow
          : resources.textureView(inputs.directionalShadow).unwrap();
      shadowSampler ??= frame.runtime.device.createSampler({ compare: 'greater' }).unwrap();
      const bindings = volumeBindGroup(frame, inject.layout, [
        bgBuf(0, resources.buffer(inputs.view).unwrap(), undefined, VIEW_UNIFORM_BYTES),
        bgView(3, shadow),
        bgSamp(4, shadowSampler),
        bgBuf(5, resources.buffer(inputs.params).unwrap()),
        bgView(6, resources.textureView(inputs.resources.froxelView).unwrap()),
        bgBuf(7, resources.buffer(inputs.lightData).unwrap()),
        bgBuf(8, resources.buffer(inputs.clusterUniform).unwrap()),
        bgView(9, spotShadow),
      ]);
      pass.setPipeline(inject.pipeline);
      pass.setBindGroup(0, bindings);
      pass.dispatchWorkgroups(dispatchX, dispatchY, packedLayers);
    },
  });
  if (!injected.ok) return injected;
  const integratePass = graph.addComputePass(SkyPass.volumeIntegrate, {
    accesses: [
      ...sampledAccess(inputs.atmosphereTransmittance),
      { resource: inputs.resources.froxelView, usage: 'sampled-read' },
      { resource: inputs.sceneDepth, usage: 'sampled-read' },
      { resource: inputs.density, usage: 'sampled-read' },
      ...(inputs.additionalDensities ?? []).map((resource) => ({
        resource,
        usage: 'sampled-read' as const,
      })),
      { resource: inputs.resources.resolvedView, usage: 'storage-write' },
      { resource: inputs.resources.historyView, usage: 'storage-write' },
      { resource: inputs.resources.temporalView, usage: 'storage-write' },
      { resource: inputs.params, usage: 'uniform-read' },
      { resource: inputs.view, usage: 'uniform-read' },
      { resource: inputs.lightData, usage: 'storage-read' },
      { resource: inputs.clusterUniform, usage: 'uniform-read' },
      ...sampledAccess(inputs.projector),
      ...sampledAccess(inputs.cloudShadow),
    ],
    encodeDirect: (pass, frame, resources) => {
      integrate ??= volumeComputeState(
        volumeContext(frame),
        shaderSource(frame, 'integrate'),
        'volume_integrate',
      );
      linearSampler ??= frame.runtime.device
        .createSampler({ minFilter: 'linear', magFilter: 'linear' })
        .unwrap();
      densitySampler ??= frame.runtime.device
        .createSampler({
          minFilter: 'linear',
          magFilter: 'linear',
          addressModeU: 'repeat',
          addressModeV: 'repeat',
          addressModeW: 'repeat',
        })
        .unwrap();
      const whiteView = frame.pipelineState.defaultWhiteTextureView;
      const defaultSampler = frame.pipelineState.defaultSampler;
      const optionalView = (handle: GraphTextureView | undefined) =>
        handle === undefined ? whiteView : resources.textureView(handle).unwrap();
      const bindings = volumeBindGroup(frame, integrate.layout, [
        bgView(25, optionalView(inputs.atmosphereTransmittance)),
        bgSamp(26, defaultSampler),
        bgView(0, resources.textureView(inputs.resources.froxelView).unwrap()),
        bgView(1, resources.textureView(inputs.sceneDepth).unwrap()),
        bgView(2, resources.textureView(inputs.resources.resolvedView).unwrap()),
        bgBuf(3, resources.buffer(inputs.params).unwrap()),
        bgBuf(4, resources.buffer(inputs.view).unwrap(), undefined, VIEW_UNIFORM_BYTES),
        bgSamp(5, linearSampler),
        bgView(6, resources.textureView(inputs.density).unwrap()),
        bgSamp(7, densitySampler),
        bgView(8, resources.textureView(inputs.resources.historyView).unwrap()),
        bgView(9, resources.textureView(inputs.resources.temporalView).unwrap()),
        bgBuf(10, resources.buffer(inputs.lightData).unwrap()),
        bgBuf(11, resources.buffer(inputs.clusterUniform).unwrap()),
        bgView(12, optionalView(inputs.projector)),
        bgSamp(13, frame.volumetricFog?.projectorSampler ?? defaultSampler),
        bgView(16, optionalView(inputs.cloudShadow)),
        bgSamp(17, defaultSampler),
        ...Array.from({ length: MAX_VOLUMETRIC_FOG_OWNERS - 1 }, (_, index) =>
          bgView(
            additionalVolumeDensityBinding(index),
            resources.textureView(inputs.additionalDensities?.[index] ?? inputs.density).unwrap(),
          ),
        ),
      ]);
      pass.setPipeline(integrate.pipeline);
      pass.setBindGroup(0, bindings);
      pass.dispatchWorkgroups(resolvedDispatchX, resolvedDispatchY, 1);
    },
  });
  if (!integratePass.ok) return integratePass;
  const temporalPass = graph.addComputePass(SkyPass.volumeTemporal, {
    accesses: [
      { resource: inputs.resources.resolvedView, usage: 'sampled-read' },
      { resource: inputs.resources.historyView, usage: 'sampled-storage-read-write' },
      { resource: inputs.resources.temporalView, usage: 'sampled-storage-read-write' },
      { resource: inputs.params, usage: 'uniform-read' },
      { resource: inputs.view, usage: 'uniform-read' },
    ],
    encodeDirect: (pass, frame, resources) => {
      temporal ??= volumeComputeState(
        volumeContext(frame),
        shaderSource(frame, 'temporal'),
        'volume_temporal',
      );
      const historySlot = (slot: number | null | undefined) =>
        slot === 0 ? inputs.resources.historyView : inputs.resources.temporalView;
      const bindings = volumeBindGroup(frame, temporal.layout, [
        bgView(0, resources.textureView(inputs.resources.resolvedView).unwrap()),
        bgView(
          1,
          resources.textureView(historySlot(frame.volumetricFog?.historyReadSlot)).unwrap(),
        ),
        bgView(
          2,
          resources.textureView(historySlot(frame.volumetricFog?.historyWriteSlot)).unwrap(),
        ),
        bgBuf(3, resources.buffer(inputs.params).unwrap()),
        bgBuf(4, resources.buffer(inputs.view).unwrap(), undefined, VIEW_UNIFORM_BYTES),
      ]);
      pass.setPipeline(temporal.pipeline);
      pass.setBindGroup(0, bindings);
      pass.dispatchWorkgroups(resolvedDispatchX, resolvedDispatchY, 1);
    },
  });
  if (!temporalPass.ok) return temporalPass;
  return graph.addRasterPass(SkyPass.volumeComposite, {
    accesses: [
      { resource: inputs.resources.historyView, usage: 'sampled-read' },
      { resource: inputs.resources.temporalView, usage: 'sampled-read' },
      { resource: inputs.sceneDepth, usage: 'sampled-read' },
      { resource: inputs.view, usage: 'uniform-read' },
      { resource: inputs.linearHdr.view, usage: 'color-attachment' },
    ],
    colorAttachments: [
      {
        view: inputs.linearHdr.view,
        loadOp: 'load',
        storeOp: 'store',
        clearValue: { r: 0, g: 0, b: 0, a: 1 },
      },
    ],
    encodeDirect: (pass, frame, resources) => {
      if (composite === undefined) {
        const state = volumeCompositeState(
          volumeContext(frame),
          shaderSource(frame, 'composite'),
          inputs.linearHdr.format,
          inputs.compositeNeighbors ?? 8,
        );
        composite = state.pipeline;
        compositeLayout = state.layout;
      }
      const resolvedHandle =
        frame.volumetricFog?.historyWriteSlot === 0
          ? inputs.resources.historyView
          : inputs.resources.temporalView;
      compositeSampler ??= frame.runtime.device
        .createSampler({
          label: 'volume_composite.sampler',
          minFilter: 'linear',
          magFilter: 'linear',
        })
        .unwrap();
      const bindings = volumeBindGroup(frame, compositeLayout as BindGroupLayout, [
        bgView(0, resources.textureView(resolvedHandle).unwrap()),
        bgSamp(1, compositeSampler),
        bgView(2, resources.textureView(inputs.sceneDepth).unwrap()),
        bgBuf(3, resources.buffer(inputs.view).unwrap(), undefined, VIEW_UNIFORM_BYTES),
      ]);
      pass.setPipeline(composite);
      pass.setBindGroup(0, bindings);
      let scissor: readonly [number, number, number, number] | undefined;
      let scissorExtent: { readonly width: number; readonly height: number } | undefined;
      if (
        frame.volumetricFog?.compositeProjectedBounds !== undefined &&
        frame.camera.captureProjection === undefined &&
        frame.camera.target === undefined &&
        frame.camera.view === undefined
      ) {
        const extent = resources.textureViewExtent(inputs.linearHdr.view);
        if (!extent.ok) throw extent.error;
        scissorExtent = extent.value;
        scissor = volumeCompositeScissor(
          frame.volumetricFog.compositeProjectedBounds,
          extent.value.width,
          extent.value.height,
          inputs.resources.resolvedExtent.width,
          inputs.resources.resolvedExtent.height,
        );
        if (scissor !== undefined) pass.setScissorRect(...scissor);
      }
      pass.draw(3);
      // Keep later commands correct if compatible raster work shares an encoder.
      if (scissor !== undefined && scissorExtent !== undefined)
        pass.setScissorRect(0, 0, scissorExtent.width, scissorExtent.height);
    },
  });
}
