import type { World } from '@forgeax/engine-ecs';
import type { BindGroupLayout, RenderPipeline, RhiDevice } from '@forgeax/engine-rhi';
import { err, probeR32FloatRenderCapability, type Result, RhiError } from '@forgeax/engine-rhi';
import { isDeferredPostProcessEntry } from './assembly/deferred-post-process-entry';
import { createFeatureSceneInputs } from './assembly/feature-scene-inputs';
import { createGpuDrivenOwner } from './assembly/gpu-driven-owner';
import { createPostProcessParamsOwner } from './assembly/post-process-params';
import { isStandardPostProcessSource } from './assembly/render-feature-post-processes';
import { createCloudMode0BlueNoise } from './cloud/tracing/blue-noise';
import { createClusterBinScratch } from './cluster-binner';
import { EnvironmentLifecycle } from './environment/lifecycle';
import { SkinDemandMissingError } from './errors/render';
import type { PendingRenderFeatureErrorReport } from './features/error-reporting';
import { getRenderFeaturePlanExecutionProjection } from './features/host';
import { createFeatureNoiseResolver } from './features/noise-texture';
import {
  createRenderFeatureGpuWorkOwner,
  type RenderFeatureGpuWorkOwner,
} from './features/prepared-gpu-work';
import { renderFeatureViewIdentity } from './features/view';
import { resetViewFeatures } from './features/view-feature-work';
import {
  type PostProcessShaderEntry,
  postProcessShaderEntrySignature,
  postProcessShaderModuleLabel,
  postProcessShaderPipelineLabel,
} from './fullscreen-post-process-pass';
import type { LodOcclusionInspection } from './inspection-types';
import { disposeGtaoHistory } from './pipeline/gtao-history';
import { StandardClusterMembershipOwner } from './pipeline/standard-lighting/membership-owner';
import { createStandardLutState } from './pipeline/standard-output/lut-state';
import {
  disposeStandardOutput,
  resetStandardOutputForDeviceLoss,
} from './pipeline/standard-output/resources';
import { renderStateHash } from './pipeline-spec';
import { worldRenderResources } from './publication/resource-scope';
import { MaterialBgAssemblyCache } from './record/material-bg-assembly-cache';
import { RecordingSkinTasks } from './record/recording-skin-tasks';
import { REFLECTION_PROBE_FILTER_PHASES } from './record/reflection-probe-pmrem';
import type { SkinTaskBinding } from './record/skin-tasks';
import { disposeTargetCaptures } from './record/target-capture-lighting';
import { prepareRenderSystemRecoveryRoots } from './recovery/render-system-roots';
import type {
  RecoveryPostProcessResources,
  RecoveryRootBundle,
  RecoveryRootRuntime,
} from './recovery/types';
import { ReflectionProbeRecordOwner } from './reflection/record-owner';
import { MeshSourceResourceError, MeshSourceResources } from './scene/mesh-source-resources';
import { TerrainLayers } from './terrain/layers';
import { inspectVolumetricFog } from './volume/inspection';
import { retireAfterSubmission } from './world/submission-systems';
import { recordContext } from './world/view-record-context';

export type { RenderSceneInspection } from './inspection-types';

import { resetHdrpBuffers } from './hdrp-buffers';
import {
  disposeInstanceBufferChunks,
  disposeInstanceBuffers,
  disposeTransientInstanceBuffers,
} from './instance-buffer-cache';
import { InstanceProjectionStore } from './instances';
import { materialSourceScope } from './material-source';
import type { RenderFrameState } from './record/frame-snapshot';
import { emptyFrameRecordingOutputs, resetFrameRecordingOutputs } from './record/frame-snapshot';
import {
  graphExecutionProfileOwner,
  graphExecutionProfilePhase,
  graphExecutionProfilePhases,
} from './record/frame-targets';
import type { GpuPassTimingError } from './record/gpu-pass-timing/errors';
import type { GpuPassTimingCapture, GpuPassTimingSession } from './record/gpu-pass-timing/session';
import { LodInspectionOwner } from './record/lod-inspection';
import {
  clearPreparedMaterialBindings,
  createPreparedResolverCaches,
} from './record/prepared-material-bindings';
import type { PipelineState, RenderSystemInternals } from './record/render-context';
import { ShadowRasterLedger } from './record/shadow-raster-ledger';
import type { CubeCaptureGraphState } from './record/typed-frame-graph';
import { discardCompiledFrameGraphs } from './record/typed-frame-graph';
import { emptyVolumetricFogParams } from './record/volume-params';
import { RENDER_PHASE_CATALOG } from './render-contract';
import type { RenderableSnapshot } from './render-system-extract';
import { PersistentRenderScene, SceneComposition } from './scene/render-scene';
import { resetSsaoResources } from './ssao-buffers';
import { SurfaceSubmissionObservationOwner } from './surface/submission-observation';
import {
  createTemporalFrameTransaction,
  resetTemporalHistory,
  TemporalViewHistory,
} from './temporal/frame';
import { releaseTemporalGpuStates } from './temporal/gpu';
import { registerCaptureFaceFeatureSystem } from './world/capture-face-feature-systems';
import { captureGraphPassPhaseManifest } from './world/capture-graph-systems';
import { registerViewCaptureSystems } from './world/capture-systems';
import { registerDebugOverlaySystems } from './world/debug-overlay-systems';
import { registerEnvironmentAdmissionSystem } from './world/environment-systems';
import { sharedFeatureGraphInspection } from './world/feature-graph-systems';
import { registerFeaturePlanSystems } from './world/feature-plan-systems';
import {
  featureFrameOutcome,
  renderFeatureProfileGraphPasses,
  viewFeatureFrameResult,
} from './world/feature-systems';
import { featureSkylightOf, registerFeatureViewsSystem } from './world/feature-view-systems';
import { registerViewDiffuseGiSystem, registerVisibleSurfaceSystem } from './world/gi-systems';
import { registerGpuDrivenRasterSystem } from './world/gpu-driven-raster-systems';
import { registerGpuDrivenPrepareSystem } from './world/gpu-driven-systems';
import { registerHistoryAdmissionSystem } from './world/history-admission-systems';
import { registerLightSystems } from './world/light-systems';
import { registerMaterialSystems } from './world/material-systems';
import { registerPassPlanSystems } from './world/pass-plan-systems';
import { renderSchedulePhaseCatalog } from './world/profiled-schedule-runs';
import { registerReflectionProbeSystems } from './world/reflection-systems';
import { ViewRecorder } from './world/render-views';
import { renderSubmission, renderWorldFor } from './world/render-world';
import { registerSceneSystem } from './world/scene-systems';
import { registerShadowCasterSystem } from './world/shadow-caster-systems';
import { registerSkinDemandSystem, viewSkinDemandOf } from './world/skin-systems';
import { registerSsrAdmissionSystem } from './world/ssr-admission-systems';
import { registerStandardLightingSystem } from './world/standard-lighting-systems';
import { registerSubsurfaceAdmissionSystem } from './world/subsurface-admission-systems';
import { registerTemporalStageSystems } from './world/temporal-systems';
import { recoverViewTransmission, registerTransmissionSystem } from './world/transmission-systems';
import { type ViewDrawReceipt, viewDrawReceipt } from './world/view-draw-receipt';
import { registerViewFrameSystem } from './world/view-frame-systems';
import type { ViewRecorderState } from './world/view-output-systems';
import { viewPointsLines } from './world/view-points-lines';
import {
  ownerOf,
  type ViewRecordFacts,
  type ViewRecordingState,
  type ViewSettlementOwner,
} from './world/view-settlement';
import { registerViewTopologySystem } from './world/view-topology-systems';

type TimingSessionHost = RenderSystemInternals & {
  gpuPassTimingSession?: GpuPassTimingSession | undefined;
  gpuPassTimingCapture?: GpuPassTimingCapture | undefined;
  gpuPassTimingDeviceGeneration?: number | undefined;
  gpuPassTimingBeginReason?: GpuPassTimingError | undefined;
};

/** Attach the Render-owned timing session without widening the public renderer surface. */
export function attachGpuPassTimingSession(
  internals: object,
  session: GpuPassTimingSession | undefined,
): void {
  (internals as TimingSessionHost).gpuPassTimingSession = session;
}

export type {
  _InternalRenderPipelineContext,
  _StandardForwardSceneView,
  PerPassResources,
  PipelineState,
  RenderSystemInternals,
  RenderSystemRuntime,
  SurfaceCapabilityFacts,
  SurfaceProfile,
  SwapChainFormatPair,
} from './record/render-context';
export {
  configureSurface,
  MATERIAL_PER_ENTITY_STRIDE,
  resolveSurfaceProfile,
  STANDARD_PBR_UBO_SIZE,
  selectSwapChainFormat,
} from './record/render-context';

export type RendererProducerRootKind =
  | 'backend-surface'
  | 'shader-material-pipeline'
  | 'mesh-texture-sampler'
  | 'render-scene'
  | 'gpu-driven'
  | 'feature'
  | 'external-source'
  | 'render-graph'
  | 'target-history'
  | 'observation-lease';

export interface RendererProducerRoot {
  readonly kind: RendererProducerRootKind;
  readonly owner: string;
  readonly candidateScope: 'device-scope';
  readonly visibility: 'visible-workset' | 'non-visible-lazy';
  readonly disabledWork: 'zero' | 'lazy';
}

const PRODUCER_ROOT_MATRIX: readonly RendererProducerRoot[] = Object.freeze(
  (
    [
      ['backend-surface', 'backend-surface-owner', 'visible-workset', 'zero'],
      ['shader-material-pipeline', 'shader-material-pipeline-owner', 'visible-workset', 'zero'],
      ['mesh-texture-sampler', 'gpu-residency', 'visible-workset', 'lazy'],
      ['render-scene', 'persistent-render-scene', 'visible-workset', 'zero'],
      ['gpu-driven', 'gpu-driven-production', 'visible-workset', 'zero'],
      ['feature', 'render-feature-host', 'visible-workset', 'lazy'],
      ['external-source', 'external-source-owner', 'non-visible-lazy', 'zero'],
      ['render-graph', 'typed-frame-graph', 'visible-workset', 'zero'],
      ['target-history', 'temporal-target-owner', 'visible-workset', 'zero'],
      ['observation-lease', 'render-observation-owner', 'non-visible-lazy', 'zero'],
    ] as const
  ).map(([kind, owner, visibility, disabledWork]) => ({
    kind,
    owner,
    candidateScope: 'device-scope' as const,
    visibility,
    disabledWork,
  })),
);

export function createRendererProducerRootMatrix(): readonly RendererProducerRoot[] {
  return PRODUCER_ROOT_MATRIX;
}

/**
 * Production-owned recovery facts. These values are projections of the live
 * RendererState owners; they are not a test ledger or a second graph model.
 */
/** One submit's LOD/occlusion inspection: cheap identity header, body built on first read. */
export interface LodOcclusionInspectionCell {
  readonly view: LodOcclusionInspection['view'];
  readonly submit: LodOcclusionInspection['submit'];
  value(): LodOcclusionInspection;
}

export interface RendererState {
  /** Complete explicit SSR capability preparation before drawing a device generation. */
  initializeSsr(device?: RhiDevice): Promise<void>;
  /** Release renderer-owned persistent state for one detached World. */
  detachScene(world: World): void;
  /** Release the profiler catalog contribution owned by this RendererState. */
  releaseProfilerCatalog(): void;
  /** Register one engine-owned post-process shader used by the Standard lane. */
  registerBuiltinPostProcess(id: string, entry: PostProcessShaderEntry): () => void;

  /**
   * feat-20260622-s5 M3 / B-2 / w18: drop the device-bound state the recover()
   * rebuild must shed before re-running the pipeline build against a fresh
   * device. Two effects, both keyed to the lost device:
   *   1. the per-frame render-graph's pendingDestroy queue (PooledTextures
   *      minted by the lost device — clearPendingDestroy skips destroyTexture);
   *   2. post-process declarations + their eager param UBOs. Declarations are
   *      CPU-owned author intent and survive; UBOs are stale lost-device
   *      handles and are rebuilt after the replacement device is live.
   * Idempotent and graph-optional (no-op when nothing has compiled yet).
   */
  resetForRecover(retiringPipelineState?: PipelineState, replacementDevice?: RhiDevice): void;
  /** Build post-process parameter buffers without mutating the active bundle. */
  prepareRecoveryPostProcessResources(
    device: RhiDevice,
  ): Result<RecoveryPostProcessResources, RhiError>;
  /** Publish a previously prepared post-process bundle at the recovery boundary. */
  publishRecoveryPostProcessResources(candidate: RecoveryPostProcessResources): void;
  /** Release a candidate bundle that was never published. */
  discardRecoveryPostProcessResources(candidate: RecoveryPostProcessResources): void;
  /** Recreate post-process GPU parameter resources after a device rebuild. */
  restorePostProcessResources(): void;
  /** Build candidate roots from explicit candidate-owned device state. */
  prepareRecoveryRoots(runtime: RecoveryRootRuntime): RecoveryRootBundle;
}

export function createRendererState(internals: RenderSystemInternals): RendererState {
  return createRenderOwner(internals, 'renderer');
}

/** Shared rows follow the live view owners, not one view's last Field choice. */
function visibleSurfaceDemand(internals: RenderSystemInternals): boolean {
  if (internals.standardProfile?.visibleSurface === true) return true;
  const world = renderWorldFor(internals);
  const views = world.query({ read: [ViewRecorder] });
  if (!views.ok) return false;
  for (const row of views.value) {
    const state = world.get(row.entity, ViewRecorder);
    if (!state.ok) continue;
    const view = world.resolveUniqueRef<ViewRecorderState>(state.value.state).unwrap();
    if (!view.retired && view.owner.internals.standardProfile?.visibleSurface === true) return true;
  }
  return false;
}

function addPlannedFeaturePhases(
  phases: Set<string>,
  plans: readonly Parameters<typeof getRenderFeaturePlanExecutionProjection>[0][],
  owner: string,
): void {
  for (const planned of plans) {
    const execution = getRenderFeaturePlanExecutionProjection(planned);
    for (const pass of execution?.passes ?? []) {
      const kind =
        pass.graphics !== undefined
          ? 'raster'
          : pass.gpuCompute !== undefined
            ? 'compute'
            : pass.resolvedGpuCopies !== undefined
              ? 'copy'
              : undefined;
      if (kind !== undefined)
        phases.add(graphExecutionProfilePhase({ owner, pass: { name: pass.name, kind } }));
    }
  }
}

function unavailableShaderModuleFactory(
  hint: string,
): import('./pipeline-builder').PipelineBuilderShaderModuleFactory {
  return {
    createShaderModule: () =>
      err(RhiError.unavailable('the renderer backend exposes shader module creation', hint)),
  };
}

function disposeGiAndProbeOwners(
  frameState: RenderFrameState,
  reflectionProbeOwner: ReflectionProbeRecordOwner,
): void {
  reflectionProbeOwner.dispose();
  frameState.probePlacement?.dispose();
  frameState.probePlacement = undefined;
  frameState.probePlacementFrame = undefined;
  frameState.rayDiffuse?.dispose();
  frameState.rayDiffuse = undefined;
  frameState.irradianceField?.dispose();
  frameState.irradianceField = undefined;
  frameState.screenProbe?.dispose();
  frameState.screenProbe = undefined;
  frameState.bakedField?.dispose();
  frameState.bakedField = undefined;
  frameState.ssrSpatialAdmission = undefined;
}

function releaseViewTargetTextures(frameState: RenderFrameState): void {
  frameState.viewTargetTextures = undefined;
  frameState.currentOcclusionDepth?.release();
  frameState.currentOcclusionDepth = undefined;
  frameState.currentTransmissionTargets?.release();
  frameState.currentTransmissionTargets = undefined;
  frameState.weightedTransparencyTargets?.release();
  frameState.weightedTransparencyTargets = undefined;
  frameState.ordinaryMaterialDepth?.release();
  frameState.ordinaryMaterialDepth = undefined;
  frameState.shadowDepthLayers?.dispose();
  frameState.shadowDepthLayers = undefined;
}

function resetFrameTransientOutputs(
  frameState: RenderFrameState,
  clearSubmittedTerrain: () => void,
  temporalResetReason?: 'device-recovery',
): void {
  frameState.directionalShadowCache?.meshReads.release();
  frameState.directionalShadowCache = null;
  frameState.directionalShadowLod = undefined;
  frameState.directionalShadowCacheRecorded = false;
  resetFrameRecordingOutputs(frameState.frameOutputs);
  frameState.lastSuccessfulCameraAntialias = undefined;
  frameState.lastSuccessfulBarrelDistortion = undefined;
  frameState.cloudHistoryActive = false;
  delete frameState.pendingCloudHistoryActive;
  delete frameState.cloudHistoryFormat;
  delete frameState.pendingCloudHistoryFormat;
  if (temporalResetReason !== undefined) resetTemporalHistory(frameState, temporalResetReason);
  releaseTemporalGpuStates(frameState);
  disposeGtaoHistory(frameState);
  frameState.volumetricFogAccepted = undefined;
  frameState.volumetricFogAcceptedContext = undefined;
  frameState.volumetricFogHistoryGraph = null;
  frameState.volumetricFogHistorySlot = null;
  frameState.volumetricFogHistorySignature = null;
  frameState.hdrpClusterMembership = null;
  frameState.submittedInspection = undefined;
  clearSubmittedTerrain();
  frameState.depthOfFieldAccepted = undefined;
  frameState.depthOfFieldLastSubmitFailed = false;
  frameState.probeBlendRecordBufferCapacity = 0;
  frameState.probeBlendBuffers.clear();
  delete frameState.probeBlendRecordProjection;
}

/** Capture admission includes the exact live graph pass identities of every view. */
function renderProfilePhaseCatalog(world: World): readonly string[] {
  const phases = new Set(renderSchedulePhaseCatalog(world));
  const featureOutcome = featureFrameOutcome(world);
  const views = world.query({ read: [ViewRecorder] });
  const viewScopes = new Set<string>();
  if (views.ok) {
    for (const row of views.value) {
      const component = world.get(row.entity, ViewRecorder);
      if (!component.ok) continue;
      const owner = ownerOf(world, component.value.state);
      if (owner.recorded.camera !== undefined)
        viewScopes.add(renderFeatureViewIdentity(owner.recorded.camera));
      const graph = owner.frameState.compiledFrameGraph?.graph;
      const viewOwner = graphExecutionProfileOwner(owner.internals);
      for (const pass of Object.values(REFLECTION_PROBE_FILTER_PHASES))
        phases.add(graphExecutionProfilePhase({ owner: viewOwner, pass }));
      if (graph !== undefined)
        for (const phase of graphExecutionProfilePhases(graph, viewOwner)) phases.add(phase);
      if (featureOutcome?.kind === 'sealed' && owner.recorded.camera !== undefined) {
        const result = viewFeatureFrameResult(
          featureOutcome,
          renderFeatureViewIdentity(owner.recorded.camera),
        );
        if (result !== undefined) addPlannedFeaturePhases(phases, result.plans, viewOwner);
      }
      const capturePassManifest = captureGraphPassPhaseManifest(
        owner.internals,
        owner.recorded.camera?.entityKey,
      );
      for (const pass of capturePassManifest?.passes ?? [])
        if (pass.kind !== 'subgraph')
          phases.add(graphExecutionProfilePhase({ owner: 'capture', pass }));
    }
  }
  for (const pass of renderFeatureProfileGraphPasses(world, [...viewScopes]))
    phases.add(
      graphExecutionProfilePhase({ owner: 'shared', pass: { name: pass.name, kind: pass.kind } }),
    );
  if (featureOutcome?.kind === 'sealed')
    addPlannedFeaturePhases(phases, featureOutcome.batch.frame.plans, 'shared');
  const shared = sharedFeatureGraphInspection(world);
  for (const phase of graphExecutionProfilePhases(shared?.graph ?? { passes: [] }, 'shared'))
    phases.add(phase);
  for (const pass of [
    { name: 'camera-view-composite', kind: 'raster' as const },
    { name: 'final-display-observation', kind: 'copy' as const },
  ])
    phases.add(graphExecutionProfilePhase({ owner: 'composition', pass }));
  return [...phases].sort();
}

/** Initialize only a component-owned view; no standalone frame facade is allocated. */
export function createRenderViewOwner(internals: RenderSystemInternals): ViewSettlementOwner {
  return createRenderOwner(internals, 'view');
}

const RENDER_WORLD_SYSTEMS: readonly ((world: World) => void)[] = [
  registerViewFrameSystem,
  registerSkinDemandSystem,
  registerMaterialSystems,
  registerLightSystems,
  registerShadowCasterSystem,
  registerReflectionProbeSystems,
  registerViewDiffuseGiSystem,
  registerDebugOverlaySystems,
  registerStandardLightingSystem,
  registerFeatureViewsSystem,
  registerCaptureFaceFeatureSystem,
  registerViewCaptureSystems,
  registerTemporalStageSystems,
  registerFeaturePlanSystems,
  registerTransmissionSystem,
  registerEnvironmentAdmissionSystem,
  registerSsrAdmissionSystem,
  registerGpuDrivenPrepareSystem,
  registerGpuDrivenRasterSystem,
  registerSubsurfaceAdmissionSystem,
  registerViewTopologySystem,
  registerHistoryAdmissionSystem,
];

function createRenderOwner(internals: RenderSystemInternals, role: 'renderer'): RendererState;
function createRenderOwner(internals: RenderSystemInternals, role: 'view'): ViewSettlementOwner;
function createRenderOwner(
  internals: RenderSystemInternals,
  role: 'renderer' | 'view',
): RendererState | ViewSettlementOwner {
  const recordingState: ViewRecordingState = {
    preparedSourceScope: undefined,
    dispatchCounts: { unlit: 0 },
    pendingFeatureErrors: new Map<string, PendingRenderFeatureErrorReport>(),
  };
  const phaseCatalogRegistration = (
    role === 'renderer' ? internals.profiler : undefined
  )?.registerPhaseCatalog('render', RENDER_PHASE_CATALOG, () =>
    renderProfilePhaseCatalog(renderWorldFor(internals)),
  );
  let releaseProfilerCatalog =
    phaseCatalogRegistration?.ok === true ? phaseCatalogRegistration.value : undefined;
  const resolveFeatureNoise = createFeatureNoiseResolver({
    scope: recordContext(internals).deviceScope,
    getDevice: () => internals.device,
    onError: (error) => internals.errorRegistry.fire(error),
  });
  const resolveCloudBlueNoise = createFeatureNoiseResolver({
    scope: recordContext(internals).deviceScope,
    getDevice: () => internals.device,
    create: createCloudMode0BlueNoise,
    onError: (error) => internals.errorRegistry.fire(error),
  });
  const ownsSceneInputs = recordContext(internals).featureSceneInputs === undefined;
  recordContext(internals).featureSceneInputs ??= createFeatureSceneInputs(
    internals,
    resolveFeatureNoise,
    resolveCloudBlueNoise,
  );
  const drawReceipt = (): ViewDrawReceipt | undefined =>
    viewDrawReceipt(renderWorldFor(internals), internals.viewEntity);
  const clearSubmittedTerrain = (): void => {
    const receipt = drawReceipt();
    if (receipt !== undefined) receipt.terrain = [];
  };
  const recorded: ViewRecordFacts = {
    camera: undefined,
    motionBlurInvalidParams: undefined,
    frustum: { culled: 0, total: 0 },
    visibility: { explicitlyHidden: 0 },
    materialTextureSources: { sourceFieldsVisited: 0, producerRoutes: Object.freeze({}) },
    bindGroups: { createBindGroup: 0, keys: [] },
  };
  // Every system of one Renderer (its CameraViews included) reads the
  // Renderer's single scene composition; the first system creates it.
  const ownsSceneComposition = internals.sceneComposition === undefined;
  // A publication Renderer shares one projection store across views: its rows
  // are prepared once at acceptance. Local extraction shares the composition's.
  const ownsInstanceCollections =
    ownsSceneComposition && internals.instanceCollections === undefined;
  const instanceCollections =
    internals.instanceCollections ??
    internals.sceneComposition?.instanceCollections ??
    new InstanceProjectionStore();
  const reflectionProbeOwner = new ReflectionProbeRecordOwner(internals);
  const ssrFormats = new WeakMap<
    RhiDevice,
    import('@forgeax/engine-rhi').RhiTextureFormatCapabilityReceipt
  >();
  const ensureSsrFormatProbe = async (device = internals.device): Promise<void> => {
    if (
      internals.ssrIdentity === undefined ||
      typeof device.probeTextureFormatCapability !== 'function'
    )
      return;
    // RHI memoizes the probe per physical device. Retain the detached candidate
    // receipt without publishing it: inspection selects only the active device.
    // A failed/late recovery therefore cannot overwrite the active generation.
    try {
      const factory = internals.immediateShaderModuleFactory ?? internals.shaderModuleFactory;
      const result =
        device.caps.compute && device.caps.storageTexture
          ? await device.probeTextureFormatCapability()
          : factory === undefined
            ? undefined
            : await probeR32FloatRenderCapability(
                device,
                (descriptor) => factory.createShaderModule(descriptor),
                0,
              );

      if (result?.ok) ssrFormats.set(device, result.value);
    } catch {
      // Missing capability remains an explicit fallback-only admission.
    }
  };
  // GPU-driven production uses the validated adapter for normal frames. The
  // assembly-supplied closure resolves its device-bound adapter at call time,
  // so recovery candidate preparation still follows candidateShaderState
  // rather than retaining a lost-generation module.
  const gpuDrivenShaderFactory =
    internals.shaderModuleFactory ??
    internals.immediateShaderModuleFactory ??
    unavailableShaderModuleFactory(
      'construct the renderer through the backend pack before activating GPU-driven rendering',
    );
  const cubeCaptureState: CubeCaptureGraphState = { work: [] };
  /** This system's last record-attempt outcome, rewritten in place per attempt. */

  const reportResidencyError = (error: RhiError) => internals.errorRegistry.fire(error);
  const sceneComposition =
    internals.sceneComposition ??
    new SceneComposition({
      terrainLayers: new TerrainLayers(
        () => internals.gpuStore,
        () => internals.device,
        internals.immediateShaderModuleFactory ?? gpuDrivenShaderFactory,
      ),
      assets: internals.assets,
      shaderRegistry: internals.assets.shaderRegistry,
      getDevice: () => internals.device,
      prepareSourceResources: (input) => {
        const store = internals.gpuStore,
          device = internals.device,
          scope = internals.deviceScope;
        return new MeshSourceResources(input, {
          store,
          device,
          scope,
          prepareBindings: internals.prepareSceneInputBindings,
          prepareAddressCapacity: internals.prepareSceneAddressCapacity,
          prepareCapacity: function* (rows, capture, current, meshes) {
            const scene =
              internals.sceneComposition?.gpuSceneResident ??
              internals.sceneComposition?.gpuSceneTextureResident;
            if (scene === undefined) throw new MeshSourceResourceError({ reason: 'source' });
            const task = yield* scene.prepareSourceRows(
              rows,
              capture,
              () =>
                current() &&
                (internals.sceneComposition?.gpuSceneResident === scene ||
                  internals.sceneComposition?.gpuSceneTextureResident === scene),
              meshes,
            );
            return { scene, task };
          },

          current: () =>
            internals.gpuStore === store &&
            internals.device === device &&
            internals.deviceScope === scope,
        });
      },
      onGpuError: (error) => internals.errorRegistry.fire(error),
      retainMaterialSource: (scope, source) =>
        internals.gpuStore.retainMaterialScope(materialSourceScope(scope, source)),
      onAssetChange: (scope, change) => {
        // Published GPU residency is adopted once by the outer view assembly.
        if (scope.world === undefined) return;
        internals.gpuStore.adoptAssetChange(scope, change, reportResidencyError);
      },
      instanceCollections,
    });
  internals.sceneComposition = sceneComposition;
  const world = renderWorldFor(internals);
  registerPassPlanSystems(world);
  // The composition owner registers the one scene adoption system of its Render World.
  if (ownsSceneComposition) {
    registerSceneSystem(world, sceneComposition, internals.assets);
    registerVisibleSurfaceSystem(world, {
      enabled: () => visibleSurfaceDemand(internals),
      retained: () => sceneComposition.compositionRetainedScene(),
      maxRecords: () =>
        Math.min(1048576, Math.floor(internals.device.limits.maxStorageBufferBindingSize / 64)),
    });
    for (const register of RENDER_WORLD_SYSTEMS) register(world);
  }
  const terrainLayers = sceneComposition.terrainLayers;
  if (terrainLayers === undefined)
    throw new Error('The Renderer composition owns its terrain layers');
  Object.assign(internals, {
    preparedMaterialTexture: Object.assign(terrainLayers.texture.bind(terrainLayers), {
      parameters: TerrainLayers.textureParameters,
    }),
  });
  const persistentRenderScene = new PersistentRenderScene(
    {
      getDevice: () => internals.device,
      getTemporalConsumerDemand: () =>
        ownsSceneComposition
          ? visibleSurfaceDemand(internals)
          : internals.standardProfile?.visibleSurface === true,
      // Each view adopts its own GI dependencies once per shared change, even when held.
      onViewAssetChange: (scope, change) => {
        frameState.irradianceField?.adoptAsset(scope, change);
        frameState.firedEquirectProjectionFailedHandles.delete(change.handle);
      },
    },
    sceneComposition,
    ownsSceneComposition,
  );
  const skinTasks = new RecordingSkinTasks({
    device: () => internals.device,
    roots: persistentRenderScene,
    reportError: (error) => internals.errorRegistry.fire(error),
  });
  // A recorded CPU Skin draw reads the binding its view's RenderQueue demand
  // composed; recording never composes a palette, and a gap is a diagnostic.
  const reportedSkinDemandGaps = new Set<number>();
  let skinDemandGapFrame = -1;
  Object.assign(internals, {
    skinTask: (
      source: Pick<RenderableSnapshot, 'entityKey'>,
      pass: 'main' | 'shadow',
    ): SkinTaskBinding | undefined => {
      const demand = viewSkinDemandOf(renderWorldFor(internals), internals.viewEntity);
      // The demand's own failure fails the recording, as the palette composition did.
      if (demand?.ok === false) throw demand.cause;
      const key = source.entityKey;
      if (demand?.value.has(key) === true) return demand.value.get(key);
      const frame = renderSubmission(renderWorldFor(internals)).frame;
      if (frame !== skinDemandGapFrame) {
        skinDemandGapFrame = frame;
        reportedSkinDemandGaps.clear();
      }
      if (!reportedSkinDemandGaps.has(key)) {
        reportedSkinDemandGaps.add(key);
        internals.errorRegistry.fire(new SkinDemandMissingError(source.entityKey, pass));
      }
      return undefined;
    },
    demandCapsuleShadow: (source: Parameters<RecordingSkinTasks['capsules']>[0]) =>
      skinTasks.capsules(source),
  });
  let gpuDrivenRecoveryCount = 0;
  const surfaceSubmissionObservation = new SurfaceSubmissionObservationOwner(
    () => recordContext(internals).deviceScope.generation,
  );
  let gpuDrivenProduction = createGpuDrivenOwner(
    internals.device,
    gpuDrivenShaderFactory,
    gpuDrivenRecoveryCount,
  );
  const missingFeatureShaderFactory = unavailableShaderModuleFactory(
    'construct the renderer through the backend pack before activating GPU features',
  );
  const createFeatureGpuWorkOwner = (runtime: RenderSystemInternals): RenderFeatureGpuWorkOwner =>
    createRenderFeatureGpuWorkOwner({
      getDevice: () => runtime.device,
      getShaderModuleFactory: () => runtime.shaderModuleFactory ?? missingFeatureShaderFactory,
      getImmediateShaderModuleFactory: () =>
        runtime.immediateShaderModuleFactory ??
        runtime.shaderModuleFactory ??
        missingFeatureShaderFactory,
    });
  let ownedFeatureGpuWork =
    recordContext(internals).sharedFeatureGpuWork === undefined
      ? createFeatureGpuWorkOwner(internals)
      : undefined;
  const disposeFeatureGpuWork = (): void => {
    const disposed = ownedFeatureGpuWork?.dispose();
    if (disposed?.ok === false) internals.errorRegistry.fire(disposed.error);
  };
  // Per-RendererState frame state: closure-internal frameNumber + the
  // per-entity instance GPU buffer cache (feat-20260514 M3 / w15: the
  // record stage owns GPU storage buffer allocation for Instances entities;
  // the `instanceBuffers` map is keyed by the packed Entity u32 surfaced
  // through `InstancesSnapshot.cacheKey` and rebuilds buffers on archetype
  // version bump or byte-length change). The legacy
  // `lastFiredLimitExceededFrame` engine-side dedup field was removed in
  // feat-20260513-instanced-mesh M5 (T-M5-1 + T-M5-3); the active
  // `'limit-exceeded'` emit point is now the record stage upload path.
  //
  // Entity handles and generated fold keys belong to this Renderer's source.
  const frameState: RenderFrameState = {
    frameNumber: 0,
    renderBundleCounters: { hits: 0, misses: 0, visitedDraws: 0 },
    surfaceSubmissionObservation: undefined,
    ssrRequested: false,
    ssrSpatialAdmission: undefined,
    graphResourceOwner: Object.freeze({}),
    graphGeneration: 0,
    lastSuccessfulBloom: 'off',
    temporalFrameTransaction: createTemporalFrameTransaction({ deviceEpoch: 0 }),
    reflectionFallbackReadback: undefined,
    directionalShadowCache: null,
    directionalShadowCacheRecorded: false,
    shadowRaster: new ShadowRasterLedger(),
    compiledFrameGraph: null,
    depthOfFieldAccepted: undefined,
    depthOfFieldLastSubmitFailed: false,
    volumetricFogParams: emptyVolumetricFogParams(),
    volumetricFogInspection: inspectVolumetricFog({ authored: false, capability: 'available' }),
    volumetricFogAccepted: undefined,
    volumetricFogAcceptedContext: undefined,
    volumetricFogHistoryGraph: null,
    volumetricFogHistorySlot: null,
    volumetricFogHistorySignature: null,
    retiredCompiledFrameGraphs: new Set(),
    frameOutputs: emptyFrameRecordingOutputs(),
    reflectionFallbackObservationSource: undefined,
    lastSuccessfulCameraAntialias: undefined,
    lastSuccessfulBarrelDistortion: undefined,
    barrelDistortionGraphResolution: 'accepted',
    temporalGpuState: undefined,
    autoExposureGpuResources: undefined,
    pendingAutoExposureGpuResources: undefined,
    autoExposureState: undefined,
    pendingAutoExposureState: undefined,
    standardLutGpuResources: undefined,
    pendingStandardLutGpuResources: undefined,
    standardLutState: createStandardLutState({
      deviceEpoch: recordContext(internals).deviceScope.generation,
    }),
    pendingStandardLutState: undefined,
    activeTemporalGpuState: undefined,
    retiringTemporalGpuStates: new Set(),
    temporalView: new TemporalViewHistory(),
    environmentGeneration: undefined,
    environmentLifecycle: new EnvironmentLifecycle(recordContext(internals).deviceScope),
    instanceBuffers: new Map(),
    instanceCollections,
    instanceBufferChunks: new Map(),
    probeBlendBuffers: new Map(),
    probeBlendRecordBufferCapacity: 0,
    hdrpClusterBinScratch: createClusterBinScratch(),
    standardClusterMembership: new StandardClusterMembershipOwner(),
    hdrpClusterMembership: null,
    submittedInspection: undefined,
    transientInstanceBuffers: [],
    warnedZeroLightStandard: false,
    // feat-20260630-equirect-kind-internalized-ibl-declarative-skyligh M3 / w19:
    // once-warn latches for >1 Skylight / >1 SkyboxBackground (names winner).
    warnedMultiSkylight: false,
    warnedMultiSkybox: false,
    warnedIgnoredDirectionalShadow: false,
    warnedStandardLocalLightCap: false,
    warnedStandardClusterEntryCap: false,
    warnedSkyboxTonemapNone: false,
    // feat-20260520-2d-sprite-layer-mvp M-3 / w25 (AC-18 path 4): per-
    // handle warn-once anchor for the sprite-bucket missing-texture
    // fallback. Set<number> keyed by raw Handle<TextureAsset>; never
    // cleared (charter F1 minimal surface — the per-RendererState lifetime
    // is the natural upper bound).
    warnedMissingBaseColorTextureHandles: new Set<number>(),
    // feat-20260527-sprite-nineslice M2 / w11 + M4 / w16 (AC-16): once-per-
    // renderable guard for the runtime `nineslice.scale-too-small` metric
    // counter (`runtime.metrics.increment(...)` in render-system-record.ts).
    warnedNineSliceScaleEntities: new Set<number>(),
    // feat-20260630-equirect-kind-internalized-ibl-declarative-skyligh M3 / w18:
    // per-handle fire-once anchor for the lazy equirect projection failure
    // (EquirectProjectionFailedError). Set<number> keyed by raw
    // Handle<EquirectAsset>; never cleared (per-RendererState lifetime upper bound).
    firedEquirectProjectionFailedHandles: new Set<number>(),
    // feat-20260622-handle-to-id-allocator-elimination M1 / w3: per-frame
    // bind group caches as nested WeakMap chain roots. viewBindGroupCache
    // covers main and shadow variants; meshBindGroupCache keys on inner
    // buffer handles (D-3). Roots are stable between device recoveries.
    viewBindGroupCache: new WeakMap(),
    meshBindGroupCache: new WeakMap(),
    // feat-20260622-handle-to-id-allocator-elimination M1 / w2: per-entity
    // material and instances caches (outer Map<entityKey, WeakMap>).
    materialBgPerEntity: new Map(),
    instancesBgPerEntity: new Map(),
    instancesBgShared: new WeakMap(),
    // cross-frame material assembly cache; entries are only retained when all
    // explicit texture/sampler handles resolved to resident GPU resources.
    materialBgAssemblyCache: new MaterialBgAssemblyCache(),
    // singleton material cache (flat Map<variant, BindGroup>; D-6).
    shadowMaterialBindGroups: new WeakMap(),
    // post-process bind group cache (bloom / fxaa / ssao): identity-keyed
    // WeakMap chain so resize-retired transient targets rebuild automatically.
    postProcessBgCache: new WeakMap(),
    // feat-20260601-customizable-render-pipeline-seam M1 / w7: installed-pipeline state.
    // 0 = nothing installed yet (createRenderer dogfood installs the default before a
    // draw). activePipeline defaults to the built-in forward pipeline.
    installedPipelineHandle: 0,
    activePipeline: recordContext(internals).standardPipeline,
    // feat-20260601 verify round 2: the standard forward pipeline installs with no config
    // (its topology is frame-invariant). Standard configuration overwrites this with the
    // resolved asset config on every swap so the active graph reads its current config.
    installedPipelineConfig: undefined,
    // Install-time configuration stays separate from the private selected-view override.
    standardInstall: {
      configured: undefined,
      built: 0,
      cameraConfigured: false,
      cameraFailure: '',
    },
    standardOncePerFrameFired: new Set(),
    // feat-20260612-point-light-shadows-urp-hdrp M3 / T-M3-2 (plan-strategy §D-1):
    // cube_array shadow atlas + per-frame snapshot list. Atlas is null until the
    // first frame whose extracted lights.pointShadow is non-empty (zero-shadow
    // scenes never allocate; AC-09); the snapshot list defaults to an empty
    // tuple so the typed point-shadow graph sees zero shadow lights as the
    // initial steady state.
    pointShadowAtlas: null,
    pointShadowSnapshots: [],
    // feat-20260622-chunk-gpu-instancing-sprite-tilemap M1 / w4 (D-1):
    // initial fold-bucket count is 0; recordFrame writes the per-frame
    // value from foldDispatchBuckets(...) before dispatch.
    lastFoldBucketCount: 0,
    // feat-20260625-spot-light-shadow-mapping M2 / w9 (D-2): empty initial spot
    // shadow snapshot list so the spotShadowDepth caster pass renders zero
    // tiles until the first frame with a castShadow spot (AC-03).
    spotShadowSnapshots: [],
    darkShadowViews: { point: new Set(), spot: new Set() },
  };
  const postProcessOwner = createPostProcessParamsOwner(
    internals,
    (id, moduleLabel) => {
      clearPostProcessPipelineCache(id);
      if (moduleLabel !== undefined) recordContext(internals).invalidateShaderModule?.(moduleLabel);
    },
    (device, release) =>
      retireAfterSubmission(renderWorldFor(internals), {
        generation: device === internals.device ? internals.deviceScope.generation : -1,
        queue: device.queue,
        release,
      }),
  );
  const lookupPostProcess = postProcessOwner.lookup;
  const invalidatePostProcessModule = (id: string): void => {
    const entry = lookupPostProcess(id);
    if (entry !== undefined) {
      recordContext(internals).invalidateShaderModule?.(postProcessShaderModuleLabel(entry));
    }
  };
  // feat-20260609 M4 / T-10-a: post-process pipeline cache (declaration|colorFormat -> RhiRenderPipeline).
  // Solves CONCERN-1: dispatcher previously passed `pipeline=null` to
  // built.createHandle because per-frame execute closures cannot await async
  // shader compile. The cache here delegates the actual build to
  // `internals.buildPostProcessPipeline` (sync wrapper over the shared shader
  // adapter; 1-frame warmup), then memoizes by declaration identity + format.
  const postProcessPipelineCache = new Map<string, RenderPipeline>();
  const getPostProcessPipeline = (
    id: string,
    bgl: BindGroupLayout,
    colorFormats: readonly GPUTextureFormat[],
    entryOverride?: PostProcessShaderEntry,
    fragmentEntryPoint?: string,
    colorState?: import('@forgeax/engine-types').MaterialRenderState,
  ): RenderPipeline | null => {
    const entry = entryOverride ?? lookupPostProcess(id);
    if (entry === undefined) return null;
    const signature = postProcessShaderEntrySignature(entry);
    const fragment = fragmentEntryPoint ?? entry.fragmentEntryPoint;
    const key = `${id}|${colorFormats.join(',')}|${fragment ?? ''}|${renderStateHash(colorState)}|${signature}`;
    const cached = postProcessPipelineCache.get(key);
    if (cached !== undefined) return cached;
    const factory = internals.buildPostProcessPipeline;
    if (factory === undefined) return null;
    const declaration =
      fragment === undefined || fragment === entry.fragmentEntryPoint
        ? entry
        : { ...entry, fragmentEntryPoint: fragment };
    const built = factory(
      declaration,
      bgl,
      colorFormats,
      postProcessShaderPipelineLabel(id, entry),
      colorState,
      isDeferredPostProcessEntry(entry) || isStandardPostProcessSource(entry.source),
    );
    if (built === null) return null;
    postProcessPipelineCache.set(key, built);
    return built;
  };
  const clearPostProcessPipelineCache = (id: string): void => {
    for (const key of postProcessPipelineCache.keys()) {
      if (key.startsWith(`${id}|`)) postProcessPipelineCache.delete(key);
    }
  };
  const clearPostProcessPipelineEntry = (id: string, entry: PostProcessShaderEntry): void => {
    const suffix = `|${postProcessShaderEntrySignature(entry)}`;
    for (const key of postProcessPipelineCache.keys()) {
      if (key.startsWith(`${id}|`) && key.endsWith(suffix)) {
        postProcessPipelineCache.delete(key);
      }
    }
  };
  Object.assign(internals, {
    lookupPostProcess,
    getPostProcessParamsBuffer: postProcessOwner.getBuffer,
    getPostProcessPipeline,
    clearPostProcessPipelineCache,
  });
  const lodInspection = new LodInspectionOwner(internals, persistentRenderScene);
  const activePreparedResolverCaches = createPreparedResolverCaches();
  const resetCommonFrameState = (
    bloomState: PipelineState | null | undefined,
    temporalResetReason?: 'device-recovery',
  ): void => {
    frameState.gtaoCandidatePreparationFailureGeneration = undefined;
    clearPreparedMaterialBindings(activePreparedResolverCaches.materialBindings);
    frameState.dynamicResolution?.reset();
    gpuDrivenProduction.dispose();
    disposeFeatureGpuWork();
    disposeGiAndProbeOwners(frameState, reflectionProbeOwner);
    bloomState?.perPassResources.drainBloomResources?.();
    resetSsaoResources(internals);
    resetHdrpBuffers(internals);
    discardCompiledFrameGraphs(frameState);
    resetFrameTransientOutputs(frameState, clearSubmittedTerrain, temporalResetReason);
    delete frameState.probeBlendRecordTransfer;
    delete frameState.probeBlendRecordBuffer;
    releaseViewTargetTextures(frameState);
    frameState.pointShadowAtlas = null;
  };
  // The view's owner bag: the Render World per-view prepare and settle systems
  // reach its frame state, scene, probes, captures and SSR receipts through it.
  const viewOwner: ViewSettlementOwner = {
    recording: recordingState,
    frameState,
    internals,
    skin: skinTasks,
    scene: persistentRenderScene,
    reflectionProbes: reflectionProbeOwner,
    ssrFormats,
    captures: cubeCaptureState,
    postProcess: {
      params: postProcessOwner,
      clearPipelineCache: clearPostProcessPipelineCache,
      clearPipelineEntry: clearPostProcessPipelineEntry,
      invalidateModule: invalidatePostProcessModule,
    },
    preparedResolver: {
      runtime: internals,
      get gpuWork() {
        const gpuWork = ownedFeatureGpuWork ?? recordContext(internals).sharedFeatureGpuWork;
        if (gpuWork === undefined)
          throw new Error('View recording requires its renderer-owned Feature GPU work');
        return gpuWork;
      },
      caches: activePreparedResolverCaches,
      builtinPostProcessEntries: postProcessOwner.builtinEntries,
      skylightResources: () => featureSkylightOf(renderWorldFor(internals), internals.viewEntity),
    },
    lod: lodInspection,
    get gpuDriven() {
      return gpuDrivenProduction;
    },
    surfaceSubmission: surfaceSubmissionObservation,
    instanceCollections,
    recorded,

    disposeFrameState(): void {
      let failure: unknown;
      try {
        frameState.standardClusterMembership.clear();
        frameState.candidatePipelinePreparations?.dispose();
        if (ownsSceneInputs) recordContext(internals).featureSceneInputs?.dispose();
        viewPointsLines(renderWorldFor(internals), internals.viewEntity)?.dispose();
        persistentRenderScene.dispose();
        if (ownsSceneComposition) terrainLayers.dispose();
        if (ownsInstanceCollections) instanceCollections.dispose();
        internals.clearPostProcessPipelineCache?.('forgeax.taa-resolve');
        invalidatePostProcessModule('forgeax.taa-resolve');
        postProcessOwner.dispose();
        disposeStandardOutput(frameState);
        for (const slot of frameState.volumetricFogParams.slots) {
          if (slot === null) continue;
          const destroyed = internals.device.destroyBuffer(slot.buffer);
          if (!destroyed.ok) internals.errorRegistry.fire(destroyed.error);
        }
        disposeInstanceBuffers(frameState.instanceBuffers, internals.errorRegistry);
        if (frameState.instanceBufferChunks !== undefined)
          disposeInstanceBufferChunks(frameState.instanceBufferChunks, internals.errorRegistry);
        disposeTransientInstanceBuffers(
          frameState.transientInstanceBuffers,
          internals.errorRegistry,
        );
        if (frameState.probeBlendRecordBuffer && !frameState.probeBlendRecordBuffer.isDestroyed) {
          const result = frameState.probeBlendRecordBuffer.destroy();
          if (!result.ok) internals.errorRegistry.fire(result.error);
        }
        if (frameState.probeBlendRecordTransfer !== undefined) {
          const result = frameState.probeBlendRecordTransfer.buffer.destroy();
          if (!result.ok) internals.errorRegistry.fire(result.error);
        }
        frameState.pointShadowAtlas?.dispose();
        disposeTargetCaptures(cubeCaptureState);
        frameState.volumetricFogParams = emptyVolumetricFogParams();
        resetCommonFrameState(recordContext(internals).getPipelineState());
      } catch (cause) {
        failure = cause;
      }
      try {
        skinTasks.dispose();
      } catch (cause) {
        failure =
          failure === undefined
            ? cause
            : new AggregateError([failure, cause], 'Render state and Skin task disposal failed', {
                cause: failure,
              });
      }
      if (failure !== undefined) throw failure;
    },
  };
  internals.viewOwner = viewOwner;
  if (role === 'view') return viewOwner;
  const facade: RendererState = {
    initializeSsr: ensureSsrFormatProbe,
    releaseProfilerCatalog(): void {
      releaseProfilerCatalog?.();
      releaseProfilerCatalog = undefined;
    },
    detachScene(world: World): void {
      frameState.dynamicResolution?.reset();
      clearPreparedMaterialBindings(activePreparedResolverCaches.materialBindings);
      persistentRenderScene.detach(world);
      recordContext(internals).featureSceneInputs?.detach(worldRenderResources(world));
    },
    registerBuiltinPostProcess: postProcessOwner.registerBuiltinPostProcess,
    resetForRecover(retiringPipelineState?: PipelineState, replacementDevice?: RhiDevice): void {
      viewPointsLines(renderWorldFor(internals), internals.viewEntity)?.abandonForDeviceLoss();
      resetStandardOutputForDeviceLoss(frameState, recordContext(internals).deviceScope.generation);
      ssrFormats.delete(internals.device);
      frameState.ssrSpatialAdmission = undefined;
      frameState.ssrFallbackGeneration = undefined;
      recoverViewTransmission(renderWorldFor(internals), internals.viewEntity, viewOwner);
      persistentRenderScene.resetGpuForRecover();
      disposeTargetCaptures(cubeCaptureState);
      frameState.volumetricFogParams = emptyVolumetricFogParams();
      resetCommonFrameState(
        retiringPipelineState ?? recordContext(internals).getPipelineState(),
        'device-recovery',
      );
      gpuDrivenRecoveryCount += 1;
      const nextDevice = replacementDevice ?? internals.device;
      gpuDrivenProduction = createGpuDrivenOwner(
        nextDevice,
        gpuDrivenShaderFactory,
        gpuDrivenRecoveryCount,
      );
      recordContext(internals)
        .featureHost?.recover({
          caps: nextDevice.caps,
          frameNumber: internals.rendererFrameNumber ?? frameState.frameNumber,
        })
        .unwrap();
      if (ownedFeatureGpuWork !== undefined)
        ownedFeatureGpuWork = createFeatureGpuWorkOwner(internals);
      frameState.ssrRequested = false;
      frameState.instanceBuffers.clear();
      frameState.instanceBufferChunks?.clear();
      instanceCollections._resetResidency();
      frameState.transientInstanceBuffers = [];
      frameState.viewBindGroupCache = new WeakMap();
      frameState.meshBindGroupCache = new WeakMap();
      frameState.materialBgPerEntity.clear();
      frameState.instancesBgPerEntity.clear();
      frameState.materialBgAssemblyCache.clear();
      frameState.shadowMaterialBindGroups = new WeakMap();
      frameState.postProcessBgCache = new WeakMap();
      postProcessPipelineCache.clear();
      resetViewFeatures(frameState);
    },
    prepareRecoveryPostProcessResources: postProcessOwner.prepareRecovery,
    publishRecoveryPostProcessResources: postProcessOwner.publishRecovery,
    discardRecoveryPostProcessResources: postProcessOwner.discardRecovery,
    restorePostProcessResources(): void {
      const prepared = postProcessOwner.prepareRecovery(internals.device);
      if (!prepared.ok) throw prepared.error;
      postProcessOwner.publishRecovery(prepared.value);
    },
    prepareRecoveryRoots(runtime: RecoveryRootRuntime): RecoveryRootBundle {
      return prepareRenderSystemRecoveryRoots(runtime, frameState);
    },
  };
  return facade;
}

/** Resolve the build identity used by every inspection submit. */
export function resolveInspectionBuild(internals: Pick<RenderSystemInternals, 'build'>): string {
  return internals.build ?? 'render-system';
}
