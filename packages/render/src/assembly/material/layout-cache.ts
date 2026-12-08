import {
  type BindGroupLayout,
  type BindGroupLayoutEntry,
  type PipelineLayout,
  type RhiDevice,
  RhiError,
} from '@forgeax/engine-rhi';
import {
  findVariantByKey,
  type MaterialShaderProgram,
  materialShaderHasVariants,
  PARTICLE_MESH_SURFACE_PARAM_SCHEMA,
  type RegisteredMaterialShaderEntry,
  type ShaderCatalog,
  standardPhysicalTextureFields,
} from '@forgeax/engine-shader';
import {
  derive,
  isPostProcessBinding,
  MATERIAL_POST_PROCESS_COLOR_LAYOUT,
  MATERIAL_POST_PROCESS_SCENE_LAYOUT,
  type MaterialProgramBindingContract,
  type ParamSchemaEntry,
  type ShaderReflection,
  sha256,
} from '@forgeax/engine-types';
import { materialUsesPlanarReflection } from '../../capture/planar-material';
import { materialUsesDirectDfgLut } from '../../device/direct-dfg-lut';
import {
  clusterViewLayoutEntries,
  projectViewLayout,
  retainViewLayout,
  viewEntryReads,
} from '../../environment/bindings';
import { MaterialSampledTextureBudgetExceededError } from '../../errors/render';
import { GPU_SHADER_STAGE_FRAGMENT } from '../../gpu-stage';
import {
  buildPbrViewBglEntries,
  isStandardPbrMaterialShader,
  materialUsesLitSceneInputs,
  materialUsesSurfaceSceneInputs,
  projectSurfaceMaterialBindings,
  retainProjectedMaterialSlots,
} from '../../pbr-pipeline';
import { buildBindGroupLayoutDescriptor, type PipelineSpec } from '../../pipeline-spec';
import { FirstEntryMap } from '../../record/first-entry-map';
import type { PipelineState } from '../../record/render-context';
import { waterMaterialFrameBindGroupLayoutEntries } from '../../water/wave-material';
import { bglBuf, bglSamp, bglTex, getOrInit, STAGE_VF } from '../bgl-helpers';
import { transmissionBackdropAvailable } from '../device-feature-admission';
import {
  isSharedMaterialUserRegionCompatible,
  type LayoutKind,
  type MaterialShaderBindingContract,
  resolveMaterialShaderBindingContract,
} from '../material-shader-policy';
import type {
  PerShaderMaterialLayoutCacheEntry,
  PreparedMaterialPipelineLayoutCacheEntry,
  RendererPipelineCacheState,
} from '../recovery/renderer-recover';
import {
  isSharedLayoutMaterialShader,
  resolveMaterialPipelineBindGroups,
} from './pipeline-helpers';
import { MaterialPipelineRequestCache } from './pipeline-request-cache';

export const preparedPipelineViews = new WeakMap<PipelineLayout, BindGroupLayout>();

export function createMaterialLayoutCache({
  currentPipelineCacheState,
  currentPipelineState,
  currentBuildDevice,
  getShader,
  viewAndSceneDepthLayoutEntries,
  reportError,
}: {
  readonly currentPipelineCacheState: () => RendererPipelineCacheState;
  readonly currentPipelineState: () => PipelineState | null;
  readonly currentBuildDevice: () => RhiDevice;
  readonly getShader: () => ShaderCatalog;
  readonly viewAndSceneDepthLayoutEntries: () => GPUBindGroupLayoutEntry[];
  readonly reportError: (error: RhiError) => void;
}) {
  const tryCreate = <T>(
    res: { ok: true; value: T } | { ok: false; error: RhiError },
    report = true,
  ): T | null => {
    if (!res.ok) {
      if (report) reportError(res.error);
      return null;
    }
    return res.value;
  };
  const createBgl = (
    desc: {
      readonly label?: string | undefined;
      readonly entries: readonly BindGroupLayoutEntry[];
    },
    report = true,
  ) => tryCreate(currentBuildDevice().createBindGroupLayout(desc), report);
  const createLayout = (
    label: string,
    bindGroupLayouts: readonly BindGroupLayout[],
    report = true,
  ) => tryCreate(currentBuildDevice().createPipelineLayout({ label, bindGroupLayouts }), report);
  const standardViewDepthEntries = (state: PipelineState, clustered: boolean) => [
    ...preparedStandardViewDepthLayoutEntries(state, currentBuildDevice()),
    ...(clustered ? clusterViewLayoutEntries(currentBuildDevice().caps.storageBuffer) : []),
  ];

  const getMaterialShaderBindingContract = (
    materialShaderId: string,
  ): MaterialShaderBindingContract => {
    const lookup = getShader().findMaterialArtifact(materialShaderId);
    if (!lookup.ok) return resolveMaterialShaderBindingContract(undefined);
    return resolveMaterialShaderBindingContract({
      ...lookup.value.receipt,
      ...(lookup.value.program.forwardFog === undefined
        ? {}
        : { forwardFog: lookup.value.program.forwardFog }),
    });
  };

  type StorageLayout = { readonly pipelineLayout: PipelineLayout; readonly identity: string };
  const storageLayouts = new WeakMap<
    RendererPipelineCacheState,
    WeakMap<ShaderReflection, StorageLayout>
  >();
  const getOrBuildPreparedStoragePipelineLayout = (
    materialShaderId: string,
    variantSet?: string,
  ): StorageLayout | null => {
    const manifest = getShader().materialShaderManifestEntry(materialShaderId);
    const reflection =
      variantSet !== undefined && manifest !== undefined && materialShaderHasVariants(manifest)
        ? findVariantByKey(manifest, variantSet)?.reflection
        : manifest?.reflection;
    const reject = () => {
      reportError(
        RhiError.invalidDescriptor(
          'compiled group(0) storage and depth reflection for prepared graphics',
          `republish the exact shader reflection for ${materialShaderId}`,
        ),
      );
      return null;
    };
    if (reflection === undefined) return reject();
    const state = currentPipelineCacheState();
    const cached = storageLayouts.get(state)?.get(reflection);
    if (cached !== undefined) return cached;
    const entries = collectStorageLayoutEntries(reflection);
    if (entries === null) return reject();
    const group = createBgl({ label: `prepared-storage-${materialShaderId}`, entries });
    if (group === null) return null;
    const pipelineLayout = createLayout(`prepared-storage-${materialShaderId}`, [group]);
    if (pipelineLayout === null) return null;
    const result = { pipelineLayout, identity: sha256(JSON.stringify(reflection.boundGlobals)) };
    getOrInit(storageLayouts, state, () => new WeakMap()).set(reflection, result);
    return result;
  };

  const getOrBuildGroup0MaterialLayout = (): {
    materialBgl: BindGroupLayout;
    pipelineLayout: PipelineLayout;
  } | null => {
    const cacheState = currentPipelineCacheState();
    if (cacheState.group0MaterialLayout !== null) return cacheState.group0MaterialLayout;
    if (currentPipelineState() === null) return null;
    const materialBgl = createBgl({ entries: [] });
    const pipelineLayout =
      materialBgl === null ? null : createLayout('material-group-0-pipeline-layout', [materialBgl]);
    if (materialBgl === null || pipelineLayout === null) return null;
    const built = { materialBgl, pipelineLayout };
    cacheState.group0MaterialLayout = built;
    return built;
  };

  const getOrBuildViewOnlyMaterialPipelineLayout = (): PipelineLayout | null => {
    const cacheState = currentPipelineCacheState();
    if (cacheState.viewOnlyMaterialPipelineLayout !== null)
      return cacheState.viewOnlyMaterialPipelineLayout;
    const currentState = currentPipelineState();
    if (currentState === null) return null;
    const pl = createLayout('material-view-only-pipeline-layout', [
      currentState.viewBindGroupLayout,
    ]);
    if (pl !== null) cacheState.viewOnlyMaterialPipelineLayout = pl;
    return pl;
  };

  const getOrBuildViewAndSceneDepthMaterialPipelineLayout = (): PipelineLayout | null => {
    const cacheState = currentPipelineCacheState();
    if (cacheState.viewAndSceneDepthMaterialPipelineLayout !== null)
      return cacheState.viewAndSceneDepthMaterialPipelineLayout;
    const bgl = createBgl({
      label: 'material-view-scene-depth-bgl',
      entries: viewAndSceneDepthLayoutEntries(),
    });
    const pl =
      bgl === null ? null : createLayout('material-view-scene-depth-pipeline-layout', [bgl]);
    if (pl !== null) cacheState.viewAndSceneDepthMaterialPipelineLayout = pl;
    return pl;
  };

  const getOrBuildGroup0ResourceLayout = (
    materialShaderId: string,
  ): { materialBgl: BindGroupLayout; pipelineLayout: PipelineLayout } | null => {
    const cacheState = currentPipelineCacheState();
    const cached = cacheState.group0ResourceLayouts.get(materialShaderId);
    if (cached !== undefined) return cached;
    const lookup = getShader().findMaterialArtifact(materialShaderId);
    if (!lookup.ok || lookup.value.receipt?.bindings !== 'group-0-resource') return null;
    const materialBgl = createBgl(
      {
        label: `material-group-0-resource-${materialShaderId}`,
        entries: [bglTex(0, STAGE_VF, 'depth', '2d', false)],
      },
      false,
    );
    const pipelineLayout =
      materialBgl === null
        ? null
        : createLayout(`material-group-0-resource-pl-${materialShaderId}`, [materialBgl], false);
    if (materialBgl === null || pipelineLayout === null) return null;
    const built = { materialBgl, pipelineLayout };
    cacheState.group0ResourceLayouts.set(materialShaderId, built);
    return built;
  };

  const preparedRequests = new WeakMap<
    RendererPipelineCacheState,
    MaterialPipelineRequestCache<PipelineLayout>
  >();
  const resolvePreparedSceneInputLayout = (
    materialShaderId: string,
    currentState: PipelineState,
    sceneInputKind: ReturnType<typeof preparedMaterialLayoutFacts>['sceneInputKind'],
    bindings: MaterialProgramBindingContract,
    clustered: boolean,
    projectedView: BindGroupLayout | undefined,
  ): BindGroupLayout | null => {
    if (projectedView !== undefined || sceneInputKind === 'view') {
      return projectedView ?? currentState.viewBindGroupLayout;
    }
    const standardDepth =
      sceneInputKind === 'view-depth' &&
      (bindings === 'render-lit-material-and-scene-depth' ||
        bindings === 'render-standard-material-and-scene-depth');
    const entries = isPostProcessBinding(sceneInputKind)
      ? (sceneInputKind === 'post-process-color'
          ? MATERIAL_POST_PROCESS_COLOR_LAYOUT
          : MATERIAL_POST_PROCESS_SCENE_LAYOUT
        ).entries
      : standardDepth
        ? standardViewDepthEntries(currentState, clustered)
        : sceneInputKind === 'view-depth'
          ? viewAndSceneDepthLayoutEntries()
          : [bglTex(0, STAGE_VF, 'depth', '2d', false)];
    const layout = createBgl({
      label: `prepared-material-${sceneInputKind}-${materialShaderId}`,
      entries,
    });
    if (layout !== null && standardDepth) retainViewLayout(layout, entries);
    return layout;
  };

  const resolvePreparedShaderLayouts = (
    cacheState: RendererPipelineCacheState,
    materialShaderId: string,
    source: string,
    bindings: MaterialProgramBindingContract,
    waterInfoFormat: 'rgba16float' | 'rgba32float' | undefined,
  ) => {
    const existing = cacheState.preparedMaterialPipelineLayoutCache.get(materialShaderId);
    if (
      existing !== undefined &&
      existing.source === source &&
      existing.bindings === bindings &&
      existing.waterInfoFormat === waterInfoFormat
    )
      return existing;
    const created = preparedMaterialLayoutFacts(source, bindings, waterInfoFormat);
    cacheState.preparedMaterialPipelineLayoutCache.set(materialShaderId, created);
    return created;
  };

  const buildPreparedWaterLightingLayout = (
    materialShaderId: string,
    lookup: ReturnType<ShaderCatalog['findMaterialArtifact']>,
    waterInfoFormat: 'rgba16float' | 'rgba32float' | undefined,
  ): BindGroupLayout | null | undefined => {
    if (!lookup.ok || lookup.value.receipt?.systemInputs?.water !== 'water-frame/3')
      return undefined;
    return createBgl({
      label: `prepared-water-frame-${materialShaderId}`,
      entries: waterMaterialFrameBindGroupLayoutEntries(
        waterInfoFormat,
        16,
        lookup.value.receipt?.entryPoints,
      ),
    });
  };

  const commitPreparedPipelineLayout = (
    shaderLayouts: PreparedMaterialPipelineLayoutCacheEntry,
    result: PipelineLayout,
    sceneInputLayout: BindGroupLayout,
    clustered: boolean,
    projectedView: BindGroupLayout | undefined,
  ): PipelineLayout => {
    if (clustered) {
      preparedPipelineViews.set(result, sceneInputLayout);
      if (projectedView === undefined) shaderLayouts.clusterLayout = result;
    } else shaderLayouts.meshLayout = result;
    return result;
  };

  const getOrBuildPreparedMaterialPipelineLayout = (
    materialShaderId: string,
    clustered = false,
    waterInfoFormat?: 'rgba16float' | 'rgba32float',
    selectedViewReads?: ReturnType<typeof viewEntryReads>,
  ): PipelineLayout | null => {
    const cacheState = currentPipelineCacheState();
    const lookup = getShader().findMaterialArtifact(materialShaderId);
    const currentState = currentPipelineState();
    if (currentState === null) return null;
    const requests = getOrInit(
      preparedRequests,
      cacheState,
      () => new MaterialPipelineRequestCache<PipelineLayout>(),
    );
    const artifact = lookup.ok ? lookup.value : undefined;
    const program = artifact?.program;
    const bindings = artifact?.receipt?.bindings ?? 'render-material';
    const shaderLayouts = resolvePreparedShaderLayouts(
      cacheState,
      materialShaderId,
      program?.identity ?? '',
      bindings,
      waterInfoFormat,
    );
    const projectedView = selectPreparedViewLayout(
      currentBuildDevice(),
      currentState.viewBindGroupLayout,
      clustered && shaderLayouts.sceneInputKind === 'view',
      selectedViewReads,
      program?.entryPoints,
    );
    const facts = [
      materialShaderId,
      artifact,
      clustered,
      waterInfoFormat,
      currentState,
      currentBuildDevice(),
      projectedView,
    ];
    const prepared = requests.get(facts);
    if (prepared !== undefined) return prepared;
    const cached = clustered ? shaderLayouts.clusterLayout : shaderLayouts.meshLayout;
    if (cached !== undefined && projectedView === undefined) {
      if (lookup.ok) requests.set(facts, cached);
      return cached;
    }
    const sceneInputLayout = resolvePreparedSceneInputLayout(
      materialShaderId,
      currentState,
      shaderLayouts.sceneInputKind,
      bindings,
      clustered,
      projectedView,
    );
    if (sceneInputLayout === null) return null;
    const lightingLayout = buildPreparedWaterLightingLayout(
      materialShaderId,
      lookup,
      waterInfoFormat,
    );
    if (lightingLayout === null) return null;
    const layouts: BindGroupLayout[] = [sceneInputLayout];
    if (clustered || lightingLayout !== undefined || shaderLayouts.usesMaterialGroup) {
      layouts.push(
        getOrBuildPerShaderMaterialLayout(materialShaderId)?.materialBgl ??
          currentState.materialBindGroupLayout,
      );
    }
    if (lightingLayout !== undefined) layouts.push(lightingLayout);
    const result = createLayout(`prepared-material-pl-${materialShaderId}`, layouts);
    if (result === null) return null;
    if (lookup.ok) requests.set(facts, result);
    return commitPreparedPipelineLayout(
      shaderLayouts,
      result,
      sceneInputLayout,
      clustered,
      projectedView,
    );
  };

  const buildPerShaderMaterialEntries = (
    device: RhiDevice,
    materialShaderId: string,
    paramSchema: readonly ParamSchemaEntry[],
    program: MaterialShaderProgram | undefined,
    singleLayerMedium: boolean,
    fluidSimulation: boolean,
    clustered: boolean,
    directDfg: boolean,
    planar: boolean,
  ) => {
    const spec: PipelineSpec = {
      shader: { id: materialShaderId, passKind: 'forward', variantSet: undefined },
      attachments: { colorFormats: [], depthFormat: undefined, sampleCount: 1 },
      geometry: { topology: 'triangle-list', vertexLayout: {} },
      renderState: undefined,
    };
    const baseDesc = buildBindGroupLayoutDescriptor(spec, {
      kind: 'pbr-material-merged',
      registry: getShader(),
      materialParamSchema: paramSchema,
      caps: {
        storageBuffer: device.caps.storageBuffer,
        transmissionBackdrop: transmissionBackdropAvailable(
          device.limits.maxSampledTexturesPerShaderStage,
        ),
      },
    });
    const surfaceStart = derive(paramSchema).userRegionBindingEnd;
    const allEntries: GPUBindGroupLayoutEntry[] = [
      ...baseDesc.entries,
      ...(singleLayerMedium && program?.materialBindings?.includes(surfaceStart + 17) === true
        ? [
            bglSamp(surfaceStart + 16, GPU_SHADER_STAGE_FRAGMENT, 'filtering'),
            bglTex(surfaceStart + 17, GPU_SHADER_STAGE_FRAGMENT, 'float', '2d'),
            bglSamp(surfaceStart + 18, GPU_SHADER_STAGE_FRAGMENT, 'filtering'),
          ]
        : []),
      ...(fluidSimulation
        ? [
            bglTex(surfaceStart + 19, STAGE_VF, 'unfilterable-float', '2d-array'),
            bglBuf(surfaceStart + 20, STAGE_VF, 'read-only-storage'),
          ]
        : []),
    ];
    const entries = projectSurfaceMaterialBindings(allEntries, getShader(), materialShaderId);
    if (directDfg || planar || fluidSimulation) {
      checkOptionalMaterialTextureBudget(
        entries,
        viewAndSceneDepthLayoutEntries(),
        clustered ? clusterViewLayoutEntries(device.caps.storageBuffer) : [],
        device.limits.maxSampledTexturesPerShaderStage,
        directDfg,
        planar,
      );
    }
    return { baseDesc, entries, allEntryCount: allEntries.length };
  };

  const usesDefaultSharedMaterialLayout = (
    materialShaderId: string,
    paramSchema: readonly ParamSchemaEntry[],
    artifact: RegisteredMaterialShaderEntry | undefined,
    customLit: boolean,
    clustered: boolean,
    singleLayerMedium: boolean,
    hasOptionalResources: boolean,
  ): boolean => {
    const requiresStandardMapLayout = standardPhysicalTextureFields(paramSchema).length > 0;
    return (
      !customLit &&
      !clustered &&
      !singleLayerMedium &&
      artifact?.receipt?.surface === undefined &&
      !hasOptionalResources &&
      !isStandardPbrMaterialShader(materialShaderId) &&
      !requiresStandardMapLayout &&
      isSharedMaterialUserRegionCompatible(paramSchema)
    );
  };

  const resolveMaterialOptionalFeatures = (
    customLit: boolean,
    paramSchema: readonly ParamSchemaEntry[] | undefined,
    artifact: RegisteredMaterialShaderEntry | undefined,
  ) => {
    const directDfg = !customLit && materialUsesDirectDfgLut(paramSchema);
    const planar = !customLit && materialUsesPlanarReflection(paramSchema);
    const fluidSimulation =
      artifact?.receipt?.systemInputs?.water === 'water-frame/3' &&
      artifact.program?.materialBindings?.includes(
        derive(paramSchema ?? []).userRegionBindingEnd + 19,
      ) === true;
    return {
      directDfg,
      planar,
      fluidSimulation,
      hasOptionalResources: directDfg || planar || fluidSimulation,
    };
  };

  const getOrBuildPerShaderMaterialLayout = (
    materialShaderId: string,
    explicitParamSchema?: readonly ParamSchemaEntry[],
    layoutKind: LayoutKind = 'pbr',
    clustered = false,
  ): PerShaderMaterialLayoutCacheEntry['layout'] => {
    const cacheState = currentPipelineCacheState();
    const currentState = currentPipelineState();
    if (currentState === null) return null;
    const lookup = getShader().findMaterialArtifact(materialShaderId);
    const artifact = lookup.ok ? lookup.value : undefined;
    const program = artifact?.program;
    const source = program?.identity ?? '';
    const paramSchema =
      artifact?.receipt?.bindings === 'render-standard-material-and-scene-depth'
        ? PARTICLE_MESH_SURFACE_PARAM_SCHEMA
        : (artifact?.paramSchema ?? explicitParamSchema);
    const cacheKey = materialLayoutSlot(layoutKind, clustered);
    const cached = cacheState.perShaderMaterialLayoutCache.get(materialShaderId)?.get(cacheKey);
    if (sameMaterialLayoutPublication(cached, source, paramSchema)) return cached.layout;

    const customLit = materialUsesLitSceneInputs(getShader(), materialShaderId);
    const { directDfg, planar, fluidSimulation, hasOptionalResources } =
      resolveMaterialOptionalFeatures(customLit, paramSchema, artifact);
    if (isSharedLayoutMaterialShader(materialShaderId) && !clustered && !hasOptionalResources)
      return null;
    if (paramSchema === undefined) return null;
    const singleLayerMedium = materialUsesSurfaceSceneInputs(getShader(), materialShaderId);
    if (
      usesDefaultSharedMaterialLayout(
        materialShaderId,
        paramSchema,
        artifact,
        customLit,
        clustered,
        singleLayerMedium,
        hasOptionalResources,
      )
    ) {
      retainMaterialLayout(cacheState, materialShaderId, layoutKind, clustered, {
        source,
        paramSchema,
        layout: null,
      });
      return null;
    }

    const device = currentBuildDevice();
    const { baseDesc, entries, allEntryCount } = buildPerShaderMaterialEntries(
      device,
      materialShaderId,
      paramSchema,
      program,
      singleLayerMedium,
      fluidSimulation,
      clustered,
      directDfg,
      planar,
    );
    const materialBgl = createBgl({ ...baseDesc, entries });
    if (materialBgl === null) return null;
    const bindGroups = resolveMaterialPipelineBindGroups(
      layoutKind,
      currentState,
      program?.probeBlendRecordRequired ?? false,
    );
    if (bindGroups === null) return null;
    let litView = currentState.viewBindGroupLayout;
    if (customLit) {
      const litEntries = standardViewDepthEntries(currentState, clustered);
      litView = device
        .createBindGroupLayout({ label: `lit-view-depth-${materialShaderId}`, entries: litEntries })
        .unwrap();
      retainViewLayout(litView, litEntries);
    }
    const pipelineLayout = createLayout(`pbr-pl-${materialShaderId}`, [
      litView,
      materialBgl,
      bindGroups.meshLayout,
      bindGroups.instancesLayout,
    ]);
    if (pipelineLayout === null) return null;
    if (entries.length !== allEntryCount) retainProjectedMaterialSlots(materialBgl, entries);
    const built = { materialBgl, pipelineLayout };
    retainMaterialLayout(cacheState, materialShaderId, layoutKind, clustered, {
      source,
      paramSchema,
      layout: built,
    });
    return built;
  };

  const getParamSchema = (materialShaderId: string) => {
    const lookup = getShader().findMaterialArtifact(materialShaderId);
    if (lookup.ok && lookup.value.receipt?.bindings === 'render-standard-material-and-scene-depth')
      return PARTICLE_MESH_SURFACE_PARAM_SCHEMA;
    return lookup.ok ? lookup.value.paramSchema : undefined;
  };

  const getMaterialBindGroupLayout = (
    materialShaderId: string,
    materialParamSchema?: readonly ParamSchemaEntry[],
  ): BindGroupLayout | undefined => {
    if (isSharedLayoutMaterialShader(materialShaderId)) return undefined;
    const lookup = getShader().findMaterialArtifact(materialShaderId);
    switch (lookup.ok ? (lookup.value.receipt?.bindings ?? 'render-material') : 'render-material') {
      case 'group-0':
        return getOrBuildGroup0MaterialLayout()?.materialBgl;
      case 'group-0-resource':
        return getOrBuildGroup0ResourceLayout(materialShaderId)?.materialBgl;
      case 'view-and-scene-depth':
        return undefined;
      default:
        return (
          getOrBuildPerShaderMaterialLayout(materialShaderId, materialParamSchema)?.materialBgl ??
          undefined
        );
    }
  };

  const lookupMaterialBindGroupLayout = (
    materialShaderId: string,
    explicitParamSchema?: readonly ParamSchemaEntry[],
  ): BindGroupLayout | undefined => {
    if (isSharedLayoutMaterialShader(materialShaderId)) return undefined;
    const lookup = getShader().findMaterialArtifact(materialShaderId);
    const artifact = lookup.ok ? lookup.value : undefined;
    const state = currentPipelineCacheState();
    switch (artifact?.receipt?.bindings) {
      case 'group-0':
        return state.group0MaterialLayout?.materialBgl;
      case 'group-0-resource':
        return state.group0ResourceLayouts.get(materialShaderId)?.materialBgl;
      case 'view-and-scene-depth':
        return undefined;
      default: {
        const cached = state.perShaderMaterialLayoutCache
          .get(materialShaderId)
          ?.get(materialLayoutSlot('pbr', false));
        return sameMaterialLayoutPublication(
          cached,
          artifact?.program?.identity ?? '',
          artifact?.paramSchema ?? explicitParamSchema,
        )
          ? (cached.layout?.materialBgl ?? undefined)
          : undefined;
      }
    }
  };

  return {
    getMaterialShaderBindingContract,
    getOrBuildPreparedStoragePipelineLayout,
    getOrBuildGroup0MaterialLayout,
    getOrBuildViewOnlyMaterialPipelineLayout,
    getOrBuildViewAndSceneDepthMaterialPipelineLayout,
    getOrBuildGroup0ResourceLayout,
    getOrBuildPreparedMaterialPipelineLayout,
    getOrBuildPerShaderMaterialLayout,
    getParamSchema,
    getMaterialBindGroupLayout,
    lookupMaterialBindGroupLayout,
  };
}

function collectStorageLayoutEntries(reflection: ShaderReflection): BindGroupLayoutEntry[] | null {
  const entries: BindGroupLayoutEntry[] = [];
  for (const global of reflection.boundGlobals) {
    const visibility = global.visibility & STAGE_VF;
    if (visibility === 0) continue;
    if (global.group !== 0) return null;
    if (
      global.resourceKind === 'storage-buffer' &&
      (global.resourceAccess === 'read-only' || global.resourceAccess === 'read-write')
    ) {
      entries.push(
        bglBuf(
          global.binding,
          visibility,
          global.resourceAccess === 'read-only' ? 'read-only-storage' : 'storage',
        ),
      );
    } else if (
      global.resourceKind === 'texture' &&
      global.textureClass === 'sampled' &&
      global.sampleType === 'depth' &&
      global.viewDimension === '2d' &&
      typeof global.multisampled === 'boolean'
    ) {
      entries.push(bglTex(global.binding, visibility, 'depth', '2d', global.multisampled));
    } else return null;
  }
  return entries;
}

function checkOptionalMaterialTextureBudget(
  materialEntries: readonly GPUBindGroupLayoutEntry[],
  viewEntries: readonly GPUBindGroupLayoutEntry[],
  clusterEntries: readonly GPUBindGroupLayoutEntry[],
  limit: number | undefined,
  directDfg: boolean,
  planar: boolean,
): void {
  if (limit === undefined) return;
  const count = (entries: readonly GPUBindGroupLayoutEntry[]) =>
    entries.filter(
      (e) =>
        (e.visibility & GPU_SHADER_STAGE_FRAGMENT) !== 0 &&
        (e.texture !== undefined || e.externalTexture !== undefined),
    ).length;
  const required = count(materialEntries) + count(viewEntries) + count(clusterEntries);
  if (required > limit) {
    const conflicts: string[] = [];
    if (directDfg) conflicts.push('directMultiscatteringLut');
    if (planar) conflicts.push('planarReflection');
    throw new MaterialSampledTextureBudgetExceededError({
      materialHandle: -1,
      limit,
      required,
      conflicts,
    });
  }
}

const sameMaterialLayoutPublication = (
  cached: PerShaderMaterialLayoutCacheEntry | undefined,
  source: string,
  paramSchema: readonly ParamSchemaEntry[] | undefined,
): cached is PerShaderMaterialLayoutCacheEntry =>
  paramSchema !== undefined && cached?.source === source && cached.paramSchema === paramSchema;

const MATERIAL_LAYOUT_CODES: Readonly<Record<LayoutKind, number>> = {
  pbr: 0,
  'pbr-skin': 1,
  'gpu-driven-pbr': 2,
  'gpu-driven-skin': 3,
  'gpu-driven-cluster-pbr': 4,
  'gpu-driven-cluster-skin': 5,
  'surface-direct-pbr': 6,
  'surface-direct-cluster-pbr': 7,
  'hdrp-pbr': 8,
  'hdrp-skin': 9,
  'sprite-urp': 10,
  'unlit-urp': 11,
  'scene-direct-unlit': 12,
  'scene-direct-cluster-unlit': 13,
};

function materialLayoutSlot(kind: LayoutKind, clustered: boolean): number | string {
  const code = typeof kind === 'string' ? MATERIAL_LAYOUT_CODES[kind] : undefined;
  return typeof code === 'number' && typeof clustered === 'boolean'
    ? code * 2 + (clustered ? 1 : 0)
    : `${kind}:${clustered}`;
}

function retainMaterialLayout(
  state: RendererPipelineCacheState,
  shaderId: string,
  kind: LayoutKind,
  clustered: boolean,
  entry: PerShaderMaterialLayoutCacheEntry,
): void {
  getOrInit(state.perShaderMaterialLayoutCache, shaderId, () => new FirstEntryMap()).set(
    materialLayoutSlot(kind, clustered),
    entry,
  );
}

function preparedMaterialLayoutFacts(
  source: string,
  bindings: MaterialProgramBindingContract,
  waterInfoFormat?: 'rgba16float' | 'rgba32float',
): PreparedMaterialPipelineLayoutCacheEntry {
  return {
    source,
    bindings,
    ...(waterInfoFormat === undefined ? {} : { waterInfoFormat }),
    sceneInputKind: isPostProcessBinding(bindings)
      ? bindings
      : bindings === 'render-material-and-scene-depth' ||
          bindings === 'render-lit-material-and-scene-depth' ||
          bindings === 'render-standard-material-and-scene-depth'
        ? 'view-depth'
        : bindings === 'render-material-with-scene-depth'
          ? 'depth'
          : 'view',
    usesMaterialGroup:
      bindings === 'render-material' ||
      isPostProcessBinding(bindings) ||
      bindings === 'render-material-with-scene-depth' ||
      bindings === 'render-material-and-scene-depth' ||
      bindings === 'render-lit-material-and-scene-depth' ||
      bindings === 'render-standard-material-and-scene-depth',
    meshLayout: undefined,
    clusterLayout: undefined,
  };
}

function selectPreparedViewLayout(
  device: RhiDevice,
  base: BindGroupLayout,
  projectsLighting: boolean,
  selectedReads: ReturnType<typeof viewEntryReads>,
  sourceEntries: Parameters<typeof viewEntryReads>[0],
): BindGroupLayout | undefined {
  if (!projectsLighting) return undefined;
  const reads = selectedReads ?? viewEntryReads(sourceEntries, undefined, 'fs_main');
  return reads === undefined ? undefined : projectViewLayout(device, base, reads);
}

function preparedStandardViewDepthLayoutEntries(
  state: PipelineState,
  device: RhiDevice,
): GPUBindGroupLayoutEntry[] {
  return [
    ...buildPbrViewBglEntries({
      storageBuffer: device.caps.storageBuffer,
      extendedLighting: state.extendedLightingAvailable ?? true,
      atmosphere: state.atmosphereAvailable === true,
      projectorAvailable: state.projectorAvailable !== false,
      transmissionBackdrop: transmissionBackdropAvailable(
        device.limits.maxSampledTexturesPerShaderStage,
      ),
    }),
    bglTex(1, STAGE_VF, 'depth', '2d', false),
  ];
}
