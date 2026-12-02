import type { RecorderSession } from '@forgeax/engine-profiler';
import {
  type CompiledRenderGraph,
  RenderGraphBuilder,
  type RenderGraphFrame,
} from '@forgeax/engine-render-graph';
import type { AssetHandle } from '@forgeax/engine-types';
import type { RenderError } from '../errors/render';
import { sharedFeatureGraphPassPrefix } from '../features/frame-plan';
import { prepareRenderFeatureGraphTextureTargets } from '../features/graph-texture-targets';
import {
  getRenderFeaturePlanExecutionProjection,
  isStandardWaterPlan,
  type RenderFeatureFrameBatch,
  type RenderFeatureFrameResult,
  type RenderFeaturePlanExecution,
} from '../features/host';
import {
  createRenderFeatureProjectionState,
  projectRenderFeaturePlans,
} from '../features/render-graph-contribution';
import type { RenderFeatureGraphTargetResolver } from '../features/render-graph-raster';
import {
  canonicalSharedGraphTextures,
  publishSharedGraphTextures,
  type SharedGraphTextureExport,
  type SharedGraphTexturePublication,
  sharedGraphTextures,
  sharedGraphTextureTopology,
} from '../features/shared-graph-textures';
import type { RenderFeatureTargetHandle } from '../features/targets';
import type { RenderResourceScope } from '../publication/resource-scope';
import { activeRenderProfileSession } from '../record/profile-session';
import { type RenderSystemInternals, runProfiledRenderPhase } from '../record/render-context';
import {
  WATER_ADVANCED_FEATURE_IDENTITY,
  waterAdvancedShallowFoamTargets,
} from '../water/advanced-feature';
import {
  type WaterFluidRenderFrame,
  waterFluidRenderFrame,
  waterFluidSimulationKey,
} from '../water/fluid-feature';
import {
  addWaterFluidSharedGraph,
  type WaterFluidGraphFrame,
  type WaterFluidMaterialPublication,
  type WaterFluidNoiseBinding,
} from '../water/fluid-graph';
import {
  WATER_INFO_FEATURE_IDENTITY,
  waterInfoFramePublicationForRenderer,
} from '../water/water-info-feature';

export interface SharedFeatureGraphPublication extends SharedGraphTexturePublication {
  readonly waterFluid: ReadonlyMap<string, WaterFluidMaterialPublication>;
  readonly hasAdditionalFrameWork: boolean;
}

/** The existing shared graph publication also retains its exact consumer payloads. */
export function sharedFeatureGraphPublication(
  owner: object | undefined,
): SharedFeatureGraphPublication | undefined {
  return sharedGraphTextures(owner) as SharedFeatureGraphPublication | undefined;
}

/** View producers promoted into the shared graph retain their original scope and pass roster. */
export function sharedFeatureHoistedPlans(
  views: RenderFeatureFrameBatch['views'] | undefined,
): readonly RenderFeaturePlanExecution[] {
  return [...(views?.values() ?? [])]
    .flatMap((view) => view.plans)
    .filter(
      (plan) =>
        plan.featureIdentity === WATER_INFO_FEATURE_IDENTITY ||
        plan.featureIdentity === WATER_ADVANCED_FEATURE_IDENTITY,
    )
    .map(getRenderFeaturePlanExecutionProjection)
    .filter((plan): plan is RenderFeaturePlanExecution => plan !== undefined)
    .map((plan) => ({
      ...plan,
      passes:
        plan.featureIdentity === WATER_INFO_FEATURE_IDENTITY
          ? plan.passes.filter((pass) => pass.name.startsWith('water-info-'))
          : plan.passes,
    }));
}

/** Compile frame-scoped Feature work; execution and retirement belong to Render World. */
export function compileSharedFeatureGraph(
  internals: RenderSystemInternals,
  result: RenderFeatureFrameResult,
  resources: readonly RenderResourceScope[],
  views?: RenderFeatureFrameBatch['views'],
  previous?: CompiledRenderGraph<WaterFluidGraphFrame>,
): CompiledRenderGraph<WaterFluidGraphFrame> | undefined {
  const profileSession = activeRenderProfileSession(internals);
  if (profileSession === undefined)
    return compileSharedFeatureGraphOwned(internals, result, resources, views, previous, undefined);
  return runProfiledRenderPhase(profileSession, 'graph/build', () =>
    compileSharedFeatureGraphOwned(internals, result, resources, views, previous, profileSession),
  );
}

/** Previous resource owners belong to compilation, never retained projection callbacks. */
function compileSharedFeatureGraphResources(
  builder: RenderGraphBuilder<WaterFluidGraphFrame>,
  device: RenderSystemInternals['device'],
  width: number,
  height: number,
  previous: CompiledRenderGraph<WaterFluidGraphFrame> | undefined,
  profileSession: RecorderSession | undefined,
) {
  const options = {
    device,
    surfaceSize: { width, height },
    ...(previous === undefined ? {} : { reuseResourcesFrom: previous }),
  };
  return profileSession === undefined
    ? builder.compile(options)
    : runProfiledRenderPhase(profileSession, 'graph/compile', () => builder.compile(options));
}

function compileSharedFeatureGraphOwned(
  internals: RenderSystemInternals,
  result: RenderFeatureFrameResult,
  resources: readonly RenderResourceScope[],
  views: RenderFeatureFrameBatch['views'] | undefined,
  previous: CompiledRenderGraph<WaterFluidGraphFrame> | undefined,
  profileSession: RecorderSession | undefined,
): CompiledRenderGraph<WaterFluidGraphFrame> | undefined {
  const executions = result.plans
    .map(getRenderFeaturePlanExecutionProjection)
    .filter((plan): plan is RenderFeaturePlanExecution => plan !== undefined);
  const fluid = waterFluidRenderFrame(internals.featureHost?.features);
  const fluidActive =
    fluid !== undefined && (fluid.simulations[0] !== undefined || fluid.contactFoam !== undefined);
  const hoisted = sharedFeatureHoistedPlans(views);
  if (
    !fluidActive &&
    hoisted.every((plan) => plan.passes.length === 0) &&
    executions.every((plan) => plan.passes.length === 0) &&
    !internals.featureSceneInputs?.hasSharedWork
  )
    return;
  const builder = new RenderGraphBuilder<WaterFluidGraphFrame>();
  const sceneInputs = internals.featureSceneInputs?.import(builder);
  const state = createRenderFeatureProjectionState();
  internals.featureSceneInputs?.contribute(builder, state.buffers);
  const projection = {
    state,
    resolveTarget: (target: Parameters<RenderFeatureGraphTargetResolver>[0]) =>
      typeof target === 'object'
        ? sceneInputs?.get(target as RenderFeatureTargetHandle)
        : undefined,
    reportError: (error: RenderError) => internals.errorRegistry.fire(error),
  };
  prepareRenderFeatureGraphTextureTargets(builder, state.graphTextures, [
    ...hoisted,
    ...executions,
  ]).unwrap();
  for (const execution of hoisted) {
    projectRenderFeaturePlans(builder, [execution], {
      ...projection,
      ...(execution.scope === undefined
        ? {}
        : { passNamePrefix: sharedFeatureGraphPassPrefix(execution.scope) }),
    }).unwrap();
  }
  projectRenderFeaturePlans(builder, executions, projection).unwrap();
  const exported: SharedGraphTextureExport[] = [];
  const waterFluid = new Map<string, WaterFluidMaterialPublication>();
  for (const [target, resolved] of state.graphTextures.targets) {
    if (
      target.descriptor === undefined ||
      target.name === undefined ||
      target.materialSource !== true
    )
      continue;
    exported.push({
      target,
      name: target.name,
      label: resolved.label,
      scope: resolved.scope,
      descriptor: target.descriptor,
      view: target.view ?? {},
    });
  }
  if (fluidActive) {
    exported.push(
      ...projectWaterFluidSharedGraph(
        internals,
        builder,
        state,
        fluid,
        resources,
        views,
        hoisted,
        waterFluid,
      ),
    );
  }
  const textures = canonicalSharedGraphTextures(exported);
  const compiled = compileSharedFeatureGraphResources(
    builder,
    internals.device,
    internals.canvas.width,
    internals.canvas.height,
    previous,
    profileSession,
  ).unwrap();
  if (internals.featureHost !== undefined) {
    const publication: SharedFeatureGraphPublication = {
      graph: compiled as CompiledRenderGraph<RenderGraphFrame>,
      textures,
      passes: new Set(hoisted.flatMap((execution) => execution.passes)),
      topologyKey: sharedGraphTextureTopology(textures),
      waterFluid,
      hasAdditionalFrameWork: result.plans.some(
        (plan) => plan.plan.passes.length > 0 && !isStandardWaterPlan(plan),
      ),
    };
    publishSharedGraphTextures(internals.featureHost, publication);
  }
  return compiled;
}

function projectWaterFluidSharedGraph(
  internals: RenderSystemInternals,
  builder: RenderGraphBuilder<WaterFluidGraphFrame>,
  state: ReturnType<typeof createRenderFeatureProjectionState>,
  fluid: WaterFluidRenderFrame,
  resources: readonly RenderResourceScope[],
  views: RenderFeatureFrameBatch['views'] | undefined,
  hoisted: readonly RenderFeaturePlanExecution[],
  waterFluid: Map<string, WaterFluidMaterialPublication>,
): readonly SharedGraphTextureExport[] {
  const generated = new Map<WaterFluidRenderFrame['simulations'][number], WaterFluidNoiseBinding>();
  const heldSimulations = new Set<string>();
  const simulations = fluid.simulations.flatMap((entry) => {
    const source = entry.impulseNoise;
    if (source?.asset.kind !== 'gpu-texture' || entry.frame.impulses.length === 0) return [entry];
    const scope = resources[entry.worldIndex];
    if (scope !== undefined && scope.assetRevision(source.handle) === source.revision) {
      const resident = internals.gpuStore
        .ensureAcceptedGeneratedTexture(
          source.handle as AssetHandle<'gpu-texture'>,
          source.asset,
          scope,
        )
        .unwrap();
      if (resident !== undefined) {
        generated.set(entry, { texture: resident.texture.handle, asset: source.asset });
        return [entry];
      }
    }
    if (entry.previousFrame === undefined) return [];
    heldSimulations.add(waterFluidSimulationKey(entry));
    return [{ ...entry, frame: entry.previousFrame }];
  });
  const readyFluid = { ...fluid, simulations };
  const waterInfo = internals.featureHost?.features.find(
    (feature) => feature.identity === WATER_INFO_FEATURE_IDENTITY,
  );
  const viewIdentities = new Set(views?.keys());
  if (fluid.waterInfoViewIdentity !== undefined) viewIdentities.add(fluid.waterInfoViewIdentity);
  for (const viewIdentity of viewIdentities) {
    waterFluid.set(viewIdentity, {
      render: readyFluid,
      waterInfo:
        waterInfo === undefined
          ? undefined
          : waterInfoFramePublicationForRenderer(
              waterInfo,
              viewIdentity,
              fluid.frameNumber,
              fluid.deviceGeneration,
            ),
    });
  }
  const publication =
    fluid.waterInfoViewIdentity === undefined
      ? undefined
      : waterFluid.get(fluid.waterInfoViewIdentity)?.waterInfo;
  return addWaterFluidSharedGraph({
    graph: builder,
    waterFluid: readyFluid,
    heldSimulations,
    waterInfoPublication: publication,
    viewIdentity: fluid.waterInfoViewIdentity,
    resolveImpulseNoise(entry) {
      const source = entry.impulseNoise;
      const scope = resources[entry.worldIndex];
      if (source === undefined || scope === undefined) return;
      if (source.asset.kind === 'gpu-texture') return generated.get(entry);
      const asset = source.asset;
      const resident = internals.gpuStore
        .ensureResident(source.handle as AssetHandle<'texture'>, asset, scope)
        .unwrap();
      return { texture: resident.texture.handle, asset };
    },
    getFeatureGraphTextureBinding(name, viewIdentity) {
      const matches = [...state.graphTextures.targets].filter(
        ([target, resolved]) => target.name === name && resolved.scope === `view:${viewIdentity}`,
      );
      const first = matches[0];
      const match =
        first !== undefined &&
        matches.every(
          ([, resolved]) =>
            resolved.texture === first[1].texture && resolved.view === first[1].view,
        )
          ? first
          : undefined;
      return match === undefined ? undefined : { view: match[1].view, format: match[0].format };
    },
    resolveShallowFoamSource(source) {
      const targets = waterAdvancedShallowFoamTargets(source, hoisted);
      if (targets === undefined) return;
      const foam = state.graphTextures.targets.get(targets.foam);
      const mapping = state.graphTextures.targets.get(targets.mapping);
      if (foam === undefined || mapping === undefined) return;
      return {
        foam: { view: foam.view, format: targets.foam.format },
        mapping: { view: mapping.view, format: targets.mapping.format },
      };
    },
  }).unwrap();
}
