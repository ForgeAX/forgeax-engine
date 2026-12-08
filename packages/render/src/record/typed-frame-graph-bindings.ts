import type {
  GraphResourceResolver,
  GraphTexture,
  GraphTextureView,
  RenderGraphBuilder,
  RenderGraphError,
} from '@forgeax/engine-render-graph';
import type {
  BindGroupLayout,
  Buffer,
  RenderPipeline,
  Texture,
  TextureView,
} from '@forgeax/engine-rhi';
import {
  type AssetHandle,
  err,
  MATERIAL_POST_PROCESS_SCENE_INPUTS,
  ok,
  type Result,
  type TextureAsset,
} from '@forgeax/engine-types';
import { bgBuf, bgView } from '../assembly/bgl-helpers';
import { CLOUD_MODE0_BLUE_NOISE } from '../cloud/tracing/blue-noise';
import {
  atmosphereBindings,
  atmosphereMaterialVisibilityBindings,
  pipelineViewLayout,
  viewForPipeline,
} from '../environment/bindings';
import { atmosphereVolumeViews, type GraphAtmosphere } from '../environment/luts';
import { CloudLayerResourceFailureError } from '../errors/cloud';
import { RendererContractFailureError, RenderFeatureStageFailedError } from '../errors/render';
import type {
  RenderFeatureBindingsDescriptor,
  RenderFeatureWaterMaterialInput,
} from '../features/prepared-graphics';
import type {
  RenderFeatureGraphBindingsResolution,
  RenderFeatureGraphBindingsResolver,
  RenderFeatureGraphTargetResolver,
} from '../features/render-graph-raster';
import { isRenderFeatureTargetHandle } from '../features/targets';
import { isRenderFeatureTextureReference } from '../features/texture-source';
import type { PostProcessShaderEntry } from '../fullscreen-post-process-pass';
import {
  buildFullscreenPostProcessPass,
  createFullscreenBindGroup,
  entryUsesPrimaryDepth,
  isTemporalFullscreenBinding,
} from '../fullscreen-post-process-pass';
import { getOrCreateHdrpBuffers } from '../hdrp-buffers';
import { waterProgramEntryPoints } from '../material-program-inputs';
import type { WaterInfoGraphTargets } from '../pipeline/standard-build-context';
import type {
  RenderPipelineFeatureTarget,
  RenderPipelineFrame,
  RenderPipelineTarget,
} from '../render-pipeline';
import {
  isSceneDataTarget,
  SCENE_DATA_STANDARD_SURFACE_DEPTH_V1_SCHEMA,
  SCENE_DATA_TEMPORAL_V1_SCHEMA,
  sceneDataTargetOwner,
} from '../temporal/scene-data';
import { waterGerstnerSurfacePublicationMatches } from '../water/surface-source';
import {
  requireWaterMaterialBakedSources,
  waterMaterialBodyIndex,
  waterMaterialFrameDynamicOffsets,
  waterMaterialSystemBindGroup,
} from '../water/wave-material';
import { recordContext } from '../world/view-record-context';
import { stageCloudHistoryWrite } from './frame-graph-history';
import { buildPerFrameBindGroups, buildViewBindGroup } from './frame-lighting';
import { unwrapRhi } from './helpers';
import { extractEntryResourceHandle, getOrCreateFromChainResult } from './mesh-ssbo';
import type { _InternalRenderPipelineContext, RenderSystemInternals } from './render-context';
import {
  materialFogViewOffset,
  POST_PROCESS_VIEW_UNIFORM_OFFSET,
  VIEW_UNIFORM_BYTES,
} from './view-ubo';

export type TargetBindingsInput = Parameters<
  RenderFeatureGraphBindingsResolver<RenderPipelineFrame>
>[0];

export interface FeatureBindingSources {
  readonly internals: RenderSystemInternals;
  readonly featurePostProcessEntries: ReadonlyMap<string, PostProcessShaderEntry>;
}

type BindingValues = RenderFeatureBindingsDescriptor['values'];
type LayoutPipeline = RenderPipeline & {
  getBindGroupLayout?: (index: number) => BindGroupLayout;
};
type ResolvedTarget = NonNullable<ReturnType<RenderFeatureGraphTargetResolver>>;
type FullscreenPass = NonNullable<ReturnType<typeof buildFullscreenPostProcessPass>>;

const NO_EXTRA_BINDINGS: readonly never[] = [];

function stageFail(stage: string, detail: Record<string, unknown>): never {
  throw new RenderFeatureStageFailedError(stage, -1, 'record', 'next-frame', detail);
}

/** Build semantic sampled views without changing the graph's attachment views. */
export function projectSceneDataSampledViews(
  builder: RenderGraphBuilder<RenderPipelineFrame>,
  semanticTargets: readonly RenderPipelineTarget[],
  depthViews: Map<GraphTexture, GraphTextureView>,
): Result<readonly RenderPipelineTarget[], RenderGraphError> {
  let projected: RenderPipelineTarget[] | undefined;
  for (const [index, target] of semanticTargets.entries()) {
    if (
      !target.sceneDataBindings?.some(
        (b) => b.schema === SCENE_DATA_STANDARD_SURFACE_DEPTH_V1_SCHEMA,
      )
    ) {
      projected?.push(target);
      continue;
    }
    projected ??= semanticTargets.slice(0, index);
    let view = depthViews.get(target.texture);
    if (view === undefined) {
      const created = builder.view(target.texture, { aspect: 'depth-only' });
      if (!created.ok) return err(created.error);
      view = created.value;
      depthViews.set(target.texture, view);
    }
    projected.push({ ...target, view });
  }
  return ok(projected ?? semanticTargets);
}

export function targetResolver(
  targets: readonly RenderPipelineFeatureTarget[],
  semanticTargets: readonly RenderPipelineTarget[] = [],
  namedTargets: Readonly<Record<string, RenderPipelineTarget>> = {},
): RenderFeatureGraphTargetResolver {
  return (resource) => {
    const namedKey =
      typeof resource === 'string'
        ? resource
        : isRenderFeatureTargetHandle(resource)
          ? resource.name
          : undefined;
    if (namedKey !== undefined) {
      const named = namedTargets[namedKey];
      if (named !== undefined) return named;
      if (typeof resource === 'string') {
        const exact = targets.find((c) => c.name === resource);
        return exact !== undefined || resource !== 'depth'
          ? exact
          : targets.find((c) => c.kind === 'scene-depth');
      }
    }
    if (isSceneDataTarget(resource)) {
      const owner = sceneDataTargetOwner(resource);
      if (owner === undefined) return undefined;
      const surfaceSchema = resource.schema !== SCENE_DATA_TEMPORAL_V1_SCHEMA;
      const semantic = semanticTargets.find(
        (c) =>
          c.format === resource.format &&
          c.sampleCount === resource.sampleCount &&
          c.sceneDataBindings?.some(
            (b) =>
              b.schema === resource.schema &&
              b.owners.some(
                (o) =>
                  o.featureIdentity === owner.featureIdentity &&
                  o.viewIdentity === owner.viewIdentity &&
                  o.planIdentity === owner.planIdentity &&
                  o.generation === owner.generation &&
                  o.deviceGeneration === owner.deviceGeneration &&
                  (!surfaceSchema ||
                    (o.surfaceAdmissionIdentity === owner.surfaceAdmissionIdentity &&
                      o.surfaceAdmissionRevision === owner.surfaceAdmissionRevision)),
              ),
          ) === true,
      );
      return semantic === undefined
        ? undefined
        : { texture: semantic.texture, view: semantic.view };
    }
    if (!isRenderFeatureTargetHandle(resource)) return undefined;
    return targets.find(
      (c) =>
        c.kind === resource.kind &&
        c.format === resource.format &&
        c.sampleCount === resource.sampleCount &&
        (resource.name === undefined ||
          c.name === resource.name ||
          (resource.kind === 'scene-color' && resource.name === 'color') ||
          (resource.kind === 'scene-depth' && resource.name === 'depth')),
    );
  };
}

function resolveBufferBindings(
  input: TargetBindingsInput,
  frame: _InternalRenderPipelineContext,
  pipeline: LayoutPipeline,
  values: BindingValues,
): RenderFeatureGraphBindingsResolution | undefined {
  const layout = pipeline.getBindGroupLayout?.(Number(values.group ?? 0));
  if (layout === undefined || values.bufferBindings === undefined) return undefined;
  const entries = values.bufferBindings.map((binding) => {
    const buffer = input.resolveGpuResource?.(binding.resource);
    if (buffer === undefined)
      stageFail('graphics-storage-bindings', { resource: binding.resource });
    return bgBuf(binding.binding, buffer.buffer, undefined, buffer.size);
  });
  if (values.sceneDepth !== undefined && typeof values.sceneDepthBinding === 'number') {
    const depth = input.resolveTarget(values.sceneDepth as never);
    const view = depth === undefined ? undefined : depthOnlyViewOf(frame, input, depth);
    if (view === undefined) return undefined;
    entries.push(bgView(values.sceneDepthBinding, view));
  }
  return unwrapRhi(frame.runtime.device.createBindGroup({ layout, entries }));
}

function resolveWaterSurfaceAndOrigin(
  frame: _InternalRenderPipelineContext,
  selected: RenderFeatureWaterMaterialInput,
  expected: {
    readonly viewIdentity: string;
    readonly bodyGeneration: number;
    readonly zoneGeneration: number;
    readonly deviceGeneration: number;
    readonly frameGeneration: number;
  },
): [number, number, number] {
  if (selected.surfaceSource !== undefined) {
    const publication = frame.runtime.getWaterMaterialFramePublication?.(
      selected.viewIdentity,
      expected.frameGeneration,
      expected.deviceGeneration,
    );
    if (publication === undefined || !waterGerstnerSurfacePublicationMatches(publication, selected))
      stageFail('water-surface-source', {
        reason: 'selected-gerstner-surface-unavailable',
        selected,
        expected,
      });
  }
  const [x, y, z] = frame.camera.position;
  if (x === undefined || y === undefined || z === undefined)
    stageFail('water-frame-system-input', { reason: 'view-origin-unavailable' });
  return [x, y, z];
}

function resolveFeatureWaterMaterialBindings(
  input: TargetBindingsInput,
  frame: _InternalRenderPipelineContext,
  pipeline: LayoutPipeline,
  selected: RenderFeatureWaterMaterialInput,
  waterInfoTargets?: WaterInfoGraphTargets,
): RenderFeatureGraphBindingsResolution | undefined {
  const expected = {
    viewIdentity: selected.viewIdentity,
    bodyGeneration: selected.bodyGeneration,
    zoneGeneration: selected.zoneGeneration,
    deviceGeneration: frame.runtime.deviceGeneration ?? 0,
    frameGeneration: frame.runtime.rendererFrameNumber ?? -1,
  };
  const viewOriginM = resolveWaterSurfaceAndOrigin(frame, selected, expected);
  const views = new Map<string, TextureView>();
  for (const [name, target] of waterInfoTargets ?? [])
    views.set(name, unwrapRhi(input.resources.textureView(target.view)));
  const bindings = frame.runtime.getWaterMaterialFrameBindings?.({
    ...expected,
    viewOriginM,
    waterInfoTextureViews: views,
    waterMeshDraws: [],
  });
  const resources = [...(bindings?.values() ?? [])].find(
    (c) =>
      c.bodyIndices.has(selected.bodyKey) &&
      c.bodyTargetNames.get(selected.bodyKey) === c.waterInfoTargetName,
  );
  const index =
    resources === undefined
      ? undefined
      : waterMaterialBodyIndex(resources, selected.bodyKey, expected);
  const layout = pipeline.getBindGroupLayout?.(2);
  if (resources === undefined || index?.ok !== true || layout === undefined)
    stageFail('water-frame-system-input', {
      reason: 'selected-water-frame-unavailable',
      bindingCohortCount: bindings?.size ?? 0,
      bodyBound: resources !== undefined,
      pipelineLayoutAvailable: layout !== undefined,
      publishedTargets: frame.runtime
        .getWaterMaterialFramePublication?.(
          selected.viewIdentity,
          expected.frameGeneration,
          expected.deviceGeneration,
        )
        ?.targets.map((target) => target.targetName),
      resolvedTargets: [...views.keys()],
      selected,
      expected,
      ...(index?.ok === false ? { cause: index.error } : {}),
    });
  const infoOffset = resources.waterInfoDescriptorDynamicOffsets.get(selected.bodyKey);
  const drawOffset = resources.bodyIndexDynamicOffsets.get(selected.bodyKey);
  if (drawOffset === undefined) return undefined;
  const entryPoints = waterProgramEntryPoints(selected.programInputs);
  if (entryPoints === undefined)
    stageFail('water-frame-system-input', {
      reason: 'selected-water-frame-program-uncertified',
      selected,
    });
  requireWaterMaterialBakedSources(resources, [index.value], selected.programInputs);
  return {
    handle: waterMaterialSystemBindGroup(frame.runtime.device, layout, resources, entryPoints),
    dynamicOffsets: waterMaterialFrameDynamicOffsets(
      { ...(infoOffset === undefined ? {} : { waterInfo: infoOffset }), body: drawOffset, mesh: 0 },
      entryPoints,
      resources.waterInfoTextureView !== undefined,
    ),
  };
}

function resolveFeaturePostProcessBindings(
  input: TargetBindingsInput,
  frame: _InternalRenderPipelineContext,
  pipeline: LayoutPipeline,
  values: BindingValues,
  unjitteredDepth?: GraphTextureView,
): RenderFeatureGraphBindingsResolution | undefined {
  const color = input.resolveTarget(values.sceneColor as never);
  const readsDepth = values.sceneDepth !== undefined;
  const depth = readsDepth ? input.resolveTarget(values.sceneDepth as never) : undefined;
  const passInputs =
    typeof values.passInputBuffer === 'string'
      ? input.resolveGpuResource?.(values.passInputBuffer)
      : undefined;
  const layout = pipeline.getBindGroupLayout?.(0);
  if (
    color === undefined ||
    (readsDepth && depth === undefined) ||
    passInputs === undefined ||
    layout === undefined
  )
    return undefined;
  const colorView = unwrapRhi(input.resources.textureView(color.view));
  const depthView = depth === undefined ? undefined : depthOnlyViewOf(frame, input, depth);
  if (readsDepth && depthView === undefined) return undefined;
  return unwrapRhi(
    frame.runtime.device.createBindGroup({
      layout,
      entries: [
        bgBuf(
          MATERIAL_POST_PROCESS_SCENE_INPUTS.view,
          frame.pipelineState.viewUniformBuffer,
          depth !== undefined && depth.view === unjitteredDepth
            ? POST_PROCESS_VIEW_UNIFORM_OFFSET
            : 0,
          VIEW_UNIFORM_BYTES,
        ),
        bgView(MATERIAL_POST_PROCESS_SCENE_INPUTS.color, colorView),
        ...(depthView === undefined
          ? []
          : [bgView(MATERIAL_POST_PROCESS_SCENE_INPUTS.depth, depthView)]),
        bgBuf(
          MATERIAL_POST_PROCESS_SCENE_INPUTS.passInputs,
          passInputs.buffer,
          undefined,
          passInputs.size,
        ),
      ],
    }),
  );
}

export function resolveTargetBindings(
  input: TargetBindingsInput,
  sources?: FeatureBindingSources,
  atmosphere?: GraphAtmosphere,
  waterInfoTargets?: WaterInfoGraphTargets,
  unjitteredDepth?: GraphTextureView,
): RenderFeatureGraphBindingsResolution | undefined {
  const frame = input.frame as _InternalRenderPipelineContext;
  const values = input.binding.descriptor?.values;
  const pipeline = input.binding.pipeline as LayoutPipeline | undefined;
  if (pipeline === undefined) return undefined;
  if (values?.bufferBindings !== undefined)
    return resolveBufferBindings(input, frame, pipeline, values);
  if (values?.waterMaterial !== undefined)
    return resolveFeatureWaterMaterialBindings(
      input,
      frame,
      pipeline,
      values.waterMaterial as RenderFeatureWaterMaterialInput,
      waterInfoTargets,
    );
  if (values?.postProcess === true)
    return resolveFeaturePostProcessBindings(input, frame, pipeline, values, unjitteredDepth);
  return resolveSceneBindings(input, frame, pipeline, sources, atmosphere);
}

function depthViewContract(contract: TargetBindingsInput['binding']['bindingContract']) {
  if (contract === 'view-and-scene-depth' || contract === 'render-material-and-scene-depth')
    return 'simple';
  if (
    contract === 'render-lit-material-and-scene-depth' ||
    contract === 'render-standard-material-and-scene-depth'
  )
    return 'standard';
  return undefined;
}

function resolveSceneBindings(
  input: TargetBindingsInput,
  frame: _InternalRenderPipelineContext,
  pipeline: LayoutPipeline,
  sources: FeatureBindingSources | undefined,
  atmosphere: GraphAtmosphere | undefined,
): RenderFeatureGraphBindingsResolution | undefined {
  const { binding } = input;
  const values = binding.descriptor?.values;
  if (values?.fullscreen === true && values.view !== true)
    return resolveFullscreenBindings(input, frame, pipeline, values, sources);
  if (
    values?.fullscreen !== true &&
    frame.vertexHeightFog === true &&
    binding.fog !== false &&
    binding.forwardFog !== 'height-vertex/1'
  ) {
    throw new RendererContractFailureError(
      'draw',
      'Forward material feature must declare forwardFog: height-vertex/1 or renderState.fog: false',
    );
  }
  const depth = values?.view === true ? undefined : depthViewContract(binding.bindingContract);
  if (depth === undefined && values?.view !== true && values?.sceneDepth !== undefined)
    return resolveSceneDepthBindings(input, frame, pipeline, values.sceneDepth, values.group);
  const viewOffset = materialFogViewOffset(
    0,
    frame.vertexHeightFog === true,
    binding.fog,
    binding.fogComposition,
  );
  const lighting = graphViewLighting(input.resources, frame, atmosphere);
  if (depth !== undefined)
    return resolveDepthView(input, frame, pipeline, depth, lighting, viewOffset);
  const viewBindGroup = buildPerFrameBindGroups(
    frame.runtime as RenderSystemInternals,
    frame.frameState,
    frame.pipelineState,
    true,
    frame.bindGroupCounts,
    lighting,
    true,
    frame.standardLighting,
  ).viewBindGroup;
  return viewBindGroup === null
    ? undefined
    : {
        handle: viewForPipeline(frame.runtime.device, pipeline, viewBindGroup),
        dynamicOffsets: [viewOffset],
      };
}

function graphViewLighting(
  resources: GraphResourceResolver,
  frame: _InternalRenderPipelineContext,
  atmosphere: GraphAtmosphere | undefined,
) {
  const cloud = atmosphere?.visibility.cloud;
  const directional = atmosphere?.visibility.directional;
  return {
    atmosphere: atmosphereVolumeViews(resources, atmosphere),
    cloudShadow: cloud === undefined ? undefined : unwrapRhi(resources.textureView(cloud)),
    directionalShadow:
      directional === undefined
        ? (frame.frameState.frameOutputs.directionalShadowView ?? undefined)
        : unwrapRhi(resources.textureView(directional)),
    spotShadow: frame.frameState.frameOutputs.spotShadowView ?? undefined,
  };
}

function depthOnlyViewOf(
  frame: _InternalRenderPipelineContext,
  input: TargetBindingsInput,
  target: ResolvedTarget,
): TextureView | undefined {
  const sampled = input.sampledDepthViews?.get(target.texture);
  if (sampled !== undefined) {
    const view = input.resources.textureView(sampled);
    return view.ok ? view.value : undefined;
  }
  const depthTexture = input.resources.texture(target.texture);
  if (!depthTexture.ok) return undefined;
  const created = createDepthView(frame, depthTexture.value);
  return created.ok ? created.value : undefined;
}

function writePostProcessParams(
  frame: _InternalRenderPipelineContext,
  shader: string,
  entry: PostProcessShaderEntry,
  paramsBuffer: Buffer | undefined,
): boolean {
  if (entry.params === undefined) return true;
  if (paramsBuffer === undefined) return false;
  const data =
    frame.postProcessParams.get(shader) ?? entry.frameParams ?? entry.params.defaultValue;
  return (
    data.byteLength === entry.params.byteSize &&
    frame.runtime.device.queue.writeBuffer(paramsBuffer, 0, data).ok
  );
}

/** Named extra color inputs; undefined when any declared input is unavailable. */
function fullscreenAdditionalViews(
  frame: _InternalRenderPipelineContext,
  input: TargetBindingsInput,
  values: BindingValues,
  fullscreen: FullscreenPass,
  sources: FeatureBindingSources | undefined,
): readonly { readonly binding: number; readonly view: TextureView }[] | undefined {
  const additionalNames = values.additionalTextures;
  if (!Array.isArray(additionalNames) || additionalNames.length === 0) return NO_EXTRA_BINDINGS;
  const additionalViews: { readonly binding: number; readonly view: TextureView }[] = [];
  const assetCount = Array.isArray(values.assetTextures) ? values.assetTextures.length : 0;
  for (const [index, value] of additionalNames.entries()) {
    const binding = fullscreen.extraColorBindings[assetCount + index]?.binding;
    if (binding === undefined) return undefined;
    if (value === CLOUD_MODE0_BLUE_NOISE) {
      const noise =
        sources === undefined
          ? undefined
          : recordContext(sources.internals).featureSceneInputs?.cloudBlueNoise?.();
      if (noise === undefined) return undefined;
      additionalViews.push({ binding, view: noise });
      continue;
    }
    if (value === false) {
      additionalViews.push({ binding, view: frame.pipelineState.defaultWhiteTextureView });
      continue;
    }
    if (
      typeof value !== 'string' &&
      !isSceneDataTarget(value) &&
      !isRenderFeatureTextureReference(value)
    )
      return undefined;
    const target = input.resolveTarget(value);
    if (target === undefined) stageFail('fullscreen-sampled-input', { index, target: value });
    const view = input.resources.textureView(target.view);
    if (!view.ok) return undefined;
    additionalViews.push({ binding, view: view.value });
  }
  return additionalViews;
}

/** Exact published cloud texture versions; the ordinary residency cache owns views and lifetimes. */
function fullscreenAssetViews(
  frame: _InternalRenderPipelineContext,
  facts: BindingValues[string],
  fullscreen: FullscreenPass,
  additionalCount = 0,
): readonly { readonly binding: number; readonly view: TextureView }[] {
  const fail = (cause: string): never => {
    throw new CloudLayerResourceFailureError({
      stage: 'view',
      generation: recordContext(frame.runtime).deviceScope.generation,
      cause,
    });
  };
  if (
    !Array.isArray(facts) ||
    facts.length + additionalCount !== fullscreen.extraColorBindings.length
  )
    return fail('The published cloud texture roster does not match the prepared bind group.');
  return facts.map((fact: unknown, index) => {
    if (
      fact === null ||
      typeof fact !== 'object' ||
      !('handle' in fact) ||
      typeof fact.handle !== 'number' ||
      !('revision' in fact) ||
      typeof fact.revision !== 'number' ||
      !('guid' in fact) ||
      typeof fact.guid !== 'string' ||
      !('dimension' in fact) ||
      (fact.dimension !== '2d' && fact.dimension !== '3d')
    )
      return fail('Invalid published cloud texture fact.');
    const binding = fullscreen.extraColorBindings[index]?.binding;
    const handle = fact.handle as AssetHandle<'texture'>;
    const scope = frame.world;
    if (
      binding === undefined ||
      scope.assetRevision(handle) !== fact.revision ||
      scope.sourceForAsset(handle)?.guid !== fact.guid
    )
      return fail(
        `Cloud texture ${fact.guid} has no accepted publication for revision ${fact.revision}.`,
      );
    const resolved = scope.resolveAsset<TextureAsset>(handle);
    if (
      !resolved.ok ||
      resolved.value.kind !== 'texture' ||
      resolved.value.shape.viewDimension !== fact.dimension
    )
      return fail(`Cloud texture ${fact.guid} does not match its cooked view dimension.`);
    const resident = frame.store.ensureResident(handle, resolved.value, scope);
    if (!resident.ok)
      return fail(`Cloud texture ${fact.guid} could not become resident: ${resident.error.code}.`);
    return { binding, view: resident.value.view };
  });
}

function fullscreenStorageBindings(
  input: TargetBindingsInput,
  values: BindingValues,
  fullscreen: FullscreenPass,
): readonly { readonly binding: number; readonly buffer: Buffer }[] {
  if (fullscreen.extraStorageBindings.length === 0) return NO_EXTRA_BINDINGS;
  return fullscreen.extraStorageBindings.map((binding, index) => {
    const name = Array.isArray(values.storageBuffers) ? values.storageBuffers[index] : undefined;
    if (typeof name !== 'string') throw new Error('fullscreen storage buffer name missing');
    const buffer = input.resolveGpuResource?.(name);
    if (buffer === undefined) throw new Error(`fullscreen storage buffer unavailable: ${name}`);
    return { binding, buffer: buffer.buffer };
  });
}

function fullscreenPrimaryAndDepthViews(
  input: TargetBindingsInput,
  frame: _InternalRenderPipelineContext,
  values: BindingValues,
  primaryDepth: boolean,
  depthTarget: ResolvedTarget | undefined,
): { readonly inputView: TextureView; readonly depthView: TextureView | undefined } | undefined {
  let inputView: TextureView | undefined;
  if (primaryDepth) {
    const primaryTarget = input.resolveTarget(values.input as never);
    inputView = primaryTarget && depthOnlyViewOf(frame, input, primaryTarget);
  } else {
    const inputTarget =
      values.input === false ? undefined : input.resolveTarget(values.input as never);
    if (inputTarget === undefined) inputView = frame.pipelineState.defaultWhiteTextureView;
    else {
      const view = input.resources.textureView(inputTarget.view);
      inputView = view.ok ? view.value : undefined;
    }
  }
  if (inputView === undefined) return undefined;
  const depthView = primaryDepth
    ? undefined
    : values.depthFallback === true
      ? frame.pipelineState.shadowFallbackTextureView
      : depthTarget === undefined
        ? undefined
        : depthOnlyViewOf(frame, input, depthTarget);
  return { inputView, depthView };
}

function resolveFullscreenExtraAndParams(
  input: TargetBindingsInput,
  frame: _InternalRenderPipelineContext,
  values: BindingValues,
  shader: string,
  entry: PostProcessShaderEntry,
  fullscreen: FullscreenPass,
  sources: FeatureBindingSources | undefined,
) {
  const logicalViews = fullscreenAdditionalViews(frame, input, values, fullscreen, sources);
  if (logicalViews === undefined) return undefined;
  const additionalViews =
    values.assetTextures === undefined
      ? logicalViews
      : [
          ...fullscreenAssetViews(frame, values.assetTextures, fullscreen, logicalViews.length),
          ...logicalViews,
        ];
  const paramsBuffer = frame.runtime.getPostProcessParamsBuffer?.(
    shader,
    entry.params === undefined ? undefined : 'write',
  );
  if (!writePostProcessParams(frame, shader, entry, paramsBuffer))
    stageFail('fullscreen-params-input', {
      shader,
      size: entry.params?.byteSize,
      available: paramsBuffer !== undefined,
    });
  return { additionalViews, paramsBuffer };
}

function resolveFullscreenDepthTarget(
  input: TargetBindingsInput,
  values: BindingValues,
  primaryDepth: boolean,
): ResolvedTarget | undefined {
  if (primaryDepth || values.depthFallback === true || values.depth === undefined) return undefined;
  const target = input.resolveTarget(values.depth as never);
  if (target === undefined) stageFail('fullscreen-depth-input', { target: values.depth });
  return target;
}

function resolveFullscreenBindings(
  input: TargetBindingsInput,
  frame: _InternalRenderPipelineContext,
  pipeline: LayoutPipeline,
  values: BindingValues,
  sources: FeatureBindingSources | undefined,
): RenderFeatureGraphBindingsResolution | undefined {
  const shader = values.shader;
  if (typeof shader !== 'string') return undefined;
  const entry =
    sources?.featurePostProcessEntries.get(shader) ?? frame.runtime.lookupPostProcess?.(shader);
  const temporal = isTemporalFullscreenBinding(values);
  if (entry === undefined) {
    if (temporal) return undefined;
    stageFail('fullscreen-program-input', { shader });
  }
  if (temporal)
    return resolveTemporalFullscreenBindings(input, frame, pipeline, values, shader, entry);
  const primaryDepth = entryUsesPrimaryDepth(entry);
  const depthTarget = resolveFullscreenDepthTarget(input, values, primaryDepth);
  const fullscreen = buildFullscreenPostProcessPass(
    frame.runtime,
    entry,
    primaryDepth ? entry.depthSampleCount === 4 : depthTarget?.resolveTarget !== undefined,
  );
  if (fullscreen === null || fullscreen.sampler === null) return undefined;
  const views = fullscreenPrimaryAndDepthViews(input, frame, values, primaryDepth, depthTarget);
  if (
    views === undefined ||
    (depthTarget !== undefined &&
      (views.depthView === undefined || fullscreen.depthSampler === null))
  )
    return undefined;
  const extras = resolveFullscreenExtraAndParams(
    input,
    frame,
    values,
    shader,
    entry,
    fullscreen,
    sources,
  );
  if (extras === undefined) return undefined;
  const group = createFullscreenBindGroup(
    frame.runtime.device,
    pipeline.getBindGroupLayout?.(1) ?? fullscreen.bindGroupLayout,
    views.inputView,
    fullscreen.sampler,
    extras.paramsBuffer,
    views.depthView ?? null,
    fullscreen.depthSampler,
    extras.additionalViews,
    fullscreenStorageBindings(input, values, fullscreen),
  );
  if (group === null) return undefined;
  if (shader === 'cloud-layer-resolve') stageCloudHistoryWrite(frame);
  return group;
}

/** Temporal fullscreen producer: current input, depth and the temporal history input. */
function resolveTemporalFullscreenBindings(
  input: TargetBindingsInput,
  frame: _InternalRenderPipelineContext,
  pipeline: LayoutPipeline,
  values: BindingValues,
  shader: string,
  entry: PostProcessShaderEntry,
): RenderFeatureGraphBindingsResolution | undefined {
  const fullscreen = buildFullscreenPostProcessPass(
    frame.runtime,
    entry,
    isRenderFeatureTargetHandle(values.depth) && values.depth.sampleCount === 4,
  );
  if (fullscreen === null || fullscreen.sampler === null) return undefined;
  const inputTarget = input.resolveTarget(values.input as never);
  const temporalTarget = input.resolveTarget(values.temporal as never);
  const layout = pipeline.getBindGroupLayout?.(1);
  if (inputTarget === undefined || temporalTarget === undefined || layout === undefined)
    return undefined;
  const inputView = input.resources.textureView(inputTarget.view);
  const temporalView = input.resources.textureView(temporalTarget.view);
  if (!inputView.ok || !temporalView.ok) return undefined;
  const depth = input.resolveTarget(values.depth as never);
  const depthView = depth === undefined ? undefined : depthOnlyViewOf(frame, input, depth);
  if (depth !== undefined && (depthView === undefined || fullscreen.depthSampler === null))
    return undefined;
  const paramsBuffer = frame.runtime.getPostProcessParamsBuffer?.(
    shader,
    entry.params === undefined ? undefined : 'write',
  );
  if (!writePostProcessParams(frame, shader, entry, paramsBuffer)) return undefined;
  return (
    createFullscreenBindGroup(
      frame.runtime.device,
      layout,
      inputView.value,
      fullscreen.sampler,
      paramsBuffer,
      depthView ?? null,
      fullscreen.depthSampler,
      [{ binding: fullscreen.extraColorBindings[0]?.binding ?? 5, view: temporalView.value }],
    ) ?? undefined
  );
}

function createDepthView(frame: _InternalRenderPipelineContext, texture: Texture) {
  return frame.runtime.device.createTextureView(texture, { aspect: 'depth-only', dimension: '2d' });
}

function resolveDepthView(
  input: TargetBindingsInput,
  frame: _InternalRenderPipelineContext,
  pipeline: LayoutPipeline,
  contract: 'simple' | 'standard',
  lighting: ReturnType<typeof graphViewLighting>,
  viewOffset: number,
): RenderFeatureGraphBindingsResolution | undefined {
  const sceneDepth = input.binding.descriptor?.values.sceneDepth;
  const target = sceneDepth === undefined ? undefined : input.resolveTarget(sceneDepth);
  const resolved = target === undefined ? undefined : input.resources.texture(target.texture);
  if (resolved !== undefined && !resolved.ok) throw resolved.error;
  const texture = resolved?.value;
  const getLayout = pipeline.getBindGroupLayout;
  const retainedLayout = contract === 'standard' ? pipelineViewLayout(pipeline) : undefined;
  const layout = retainedLayout ?? getLayout?.call(pipeline, 0);
  if (layout === undefined) {
    if (texture !== undefined) unwrapRhi(createDepthView(frame, texture));
    return undefined;
  }
  if (contract === 'simple')
    return simpleDepthView(
      frame,
      pipeline,
      getLayout as object,
      layout,
      texture,
      lighting,
      viewOffset,
    );
  const viewBindGroup = buildViewBindGroup(
    frame.runtime as RenderSystemInternals,
    frame.frameState,
    frame.pipelineState,
    frame.bindGroupCounts,
    {
      ...lighting,
      viewBindGroupLayout: layout,
      cluster:
        frame.standardLighting?.kind === 'clustered'
          ? (getOrCreateHdrpBuffers(
              frame.runtime,
              frame.standardLighting.prepared.layout.grid,
              frame.frameState.standardClusterTextureExtent,
            ) ?? undefined)
          : undefined,
      viewLayoutIdentity:
        retainedLayout !== undefined || getLayout === undefined ? undefined : [pipeline, getLayout],
      ...(texture === undefined
        ? { sceneDepth: frame.pipelineState.shadowFallbackTextureView }
        : { sceneDepthTexture: texture }),
    },
  );
  return viewBindGroup === null
    ? undefined
    : { handle: viewBindGroup, dynamicOffsets: [viewOffset] };
}

function simpleDepthView(
  frame: _InternalRenderPipelineContext,
  pipeline: LayoutPipeline,
  getLayout: object,
  layout: BindGroupLayout,
  texture: Texture | undefined,
  lighting: ReturnType<typeof graphViewLighting>,
  viewOffset: number,
) {
  const depth = texture ?? frame.pipelineState.shadowFallbackTextureView;
  const extraEntries = [
    ...atmosphereBindings(frame.pipelineState, lighting.atmosphere),
    ...atmosphereMaterialVisibilityBindings(
      frame.pipelineState,
      lighting.directionalShadow,
      lighting.cloudShadow,
    ),
  ];
  const extraLayout = extraEntries
    .map((e) => {
      const r = e.resource;
      return `${e.binding}:${r.kind}${r.kind === 'buffer' ? `:${r.value.offset}:${r.value.size}` : ''}`;
    })
    .join(',');
  return unwrapRhi(
    getOrCreateFromChainResult(
      frame.frameState.viewBindGroupCache,
      [
        frame.runtime.device,
        recordContext(frame.runtime).deviceScope ?? frame.runtime.device,
        pipeline,
        getLayout,
        frame.pipelineState.viewUniformBuffer,
        depth,
        ...extraEntries.map(extractEntryResourceHandle),
      ],
      `feature-depth-view:${texture === undefined ? 'fallback' : 'texture'}:${viewOffset}:${extraLayout}`,
      () => {
        const depthView =
          texture === undefined
            ? ok(frame.pipelineState.shadowFallbackTextureView)
            : createDepthView(frame, texture);
        if (!depthView.ok) return depthView;
        return frame.runtime.device.createBindGroup({
          layout,
          entries: [
            bgBuf(0, frame.pipelineState.viewUniformBuffer, viewOffset, VIEW_UNIFORM_BYTES),
            bgView(1, depthView.value),
            ...extraEntries,
          ],
        });
      },
      frame.bindGroupCounts,
    ),
  );
}

/** A standalone scene-depth group at the declared group index. */
function resolveSceneDepthBindings(
  input: TargetBindingsInput,
  frame: _InternalRenderPipelineContext,
  pipeline: LayoutPipeline,
  sceneDepth: NonNullable<BindingValues['sceneDepth']>,
  declaredGroup: number | undefined,
): RenderFeatureGraphBindingsResolution | undefined {
  const target = input.resolveTarget(sceneDepth);
  if (target === undefined) return undefined;
  const texture = unwrapRhi(input.resources.texture(target.texture));
  const depthView = unwrapRhi(createDepthView(frame, texture));
  const layout = pipeline.getBindGroupLayout?.(declaredGroup === 1 ? 1 : 0);
  if (layout === undefined) return undefined;
  return unwrapRhi(
    frame.runtime.device.createBindGroup({ layout, entries: [bgView(0, depthView)] }),
  );
}
