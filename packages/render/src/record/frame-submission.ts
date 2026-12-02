import type { RhiCommandEncoder, RhiError } from '@forgeax/engine-rhi';
import type { MaterialShaderArtifact } from '@forgeax/engine-shader';
import type { PlanarCaptureState } from '../capture/planar-state';
import type { RendererOperationCause } from '../errors/render';
import type { GpuDrawSelection } from '../gpu-driven/draw-selection';
import type { PreparedGpuDrivenFrame } from '../gpu-driven/production-raster';
import type { VisibleSurfaceProjection } from '../raytracing/visible-surface';
import type { CameraSnapshot, VolumetricFogFrameContext } from '../render-contract';
import type { ExtractedVolumetricFog } from '../render-system-extract';
import type {
  PersistentGpuDrivenState,
  PersistentShadowCasterProjection,
} from '../scene/render-scene';
import { projectVolumeCompositeBounds } from '../volume/composite-scissor';
import { requireGiSubmissions } from '../world/gi-systems';
import { recordContext } from '../world/view-record-context';
import type {
  currentDirectionalShadowPublication,
  prepareDirectionalCascadeCadence,
} from './directional-cascade-cadence';
import {
  type prepareDirectionalShadowCache,
  type ShadowMeshInput,
  shadowMeshInputCurrent,
} from './directional-shadow-cache';
import type { CubeCaptureFrameInput, FrameRecordingAttempt, GpuDrivenRecordInput } from './frame';
import {
  diffuseGiFencesCurrent,
  type FrameDiffuseGi,
  hasDiffuseGiWork,
  trackDiffuseGi,
} from './frame-diffuse-gi';
import type { DrawRows, RenderFrameState } from './frame-snapshot';
import { pickDefined } from './helpers';
import type { _InternalRenderPipelineContext, RenderSystemInternals } from './render-context';

type ShadowPublication = ReturnType<typeof currentDirectionalShadowPublication>;
type CascadeCadence = ReturnType<typeof prepareDirectionalCascadeCadence>;

/** Frame-owned inputs that the scene passes consume beside the shared roster. */
export const scenePassInputs = (
  scenePassWork: _InternalRenderPipelineContext['scenePassWork'],
  visibleSurface: VisibleSurfaceProjection | undefined,
  probePlacement: FrameDiffuseGi['probePlacement'],
) => pickDefined({ scenePassWork, visibleSurface, probePlacement });

export const shaderSourcePassContext = (internals: RenderSystemInternals) =>
  pickDefined({
    volumetricFogShaders: internals.volumetricFogShaders,
    ssrShaders: internals.ssrShaders,
    depthPyramidShaders: internals.depthPyramidShaders,
    atmosphereShaders: internals.atmosphereShaders,
  });

/** GPU-driven lane, prepared frame resources and retained scene tables. */
export function gpuDrivenPassContext(
  frameState: RenderFrameState,
  frameGpuDriven: GpuDrivenRecordInput | undefined,
  prepared: PreparedGpuDrivenFrame | undefined,
  raster: PreparedGpuDrivenFrame | undefined,
  selection: GpuDrawSelection,
  shadowArtifacts: ReadonlyMap<string, MaterialShaderArtifact> | undefined,
) {
  const scene = frameGpuDriven?.scene;
  const observation = frameState.surfaceSubmissionObservation;
  const textures = scene === undefined ? frameGpuDriven?.sceneTextureTables : undefined;
  return pickDefined({
    gpuDrivenGeometryLane:
      frameGpuDriven === undefined ? undefined : (frameGpuDriven.geometryLane ?? 'automatic'),
    gpuDrivenStandardPbrFrameResources:
      prepared === undefined
        ? undefined
        : {
            ...prepared.standardPbrFrameResources,
            ...(observation === undefined ? {} : { surfaceSubmissionObservation: observation }),
          },
    gpuDrivenSelection: prepared !== undefined && raster !== undefined ? selection : undefined,
    gpuDrivenShadowPreparationArtifacts:
      prepared !== undefined && raster !== undefined ? shadowArtifacts : undefined,
    gpuDrivenShadowViews:
      prepared !== undefined && raster !== undefined ? raster.shadowViewPool : undefined,
    shadowDirectRequired:
      prepared !== undefined && raster !== undefined ? raster.shadowDirectRequired : undefined,
    gpuDrivenShadowBatchProjections:
      prepared !== undefined && raster !== undefined
        ? raster.shadowBatchProjections?.()
        : undefined,
    shadowSlotForEntity: scene?.slotForEntity,
    gpuDrivenSceneMaterialBuffer: scene?.scene.materialBuffer,
    gpuDrivenScene: scene?.scene ?? textures?.scene,
    gpuDrivenSceneSlotForEntity: textures?.slotForEntity,
  });
}

export function volumetricFogPassContext(
  camera: CameraSnapshot,
  active: VolumetricFogFrameContext | undefined,
  graphFog: ExtractedVolumetricFog | undefined,
  viewProjection: Float32Array,
) {
  if (active === undefined) return {};
  const additional = graphFog?.additional ?? [];
  const compositeProjectedBounds =
    camera.captureProjection === undefined &&
    camera.target === undefined &&
    camera.view === undefined &&
    graphFog?.status === 'available' &&
    graphFog.fog !== undefined &&
    additional.every((m) => m.status === 'available' && m.fog !== undefined)
      ? projectVolumeCompositeBounds(
          [
            graphFog.fog.bounds,
            ...additional.flatMap((m) => (m.fog === undefined ? [] : [m.fog.bounds])),
          ],
          viewProjection,
          camera.position,
        )
      : undefined;
  return { volumetricFog: { ...active, compositeProjectedBounds } };
}

export const capturePassContext = (
  cubeCapture: CubeCaptureFrameInput | undefined,
  planarCapture: ReturnType<PlanarCaptureState['current']>,
) =>
  pickDefined({
    reflectionProbes: cubeCapture?.reflectionProbes,
    captureDispatch: cubeCapture?.captureDispatch,
    planarReflectionView: planarCapture?.physical.resolveView,
    planarReflectionPhysical: planarCapture?.physical,
  });

/** Shadow caster rows, cadence and capsule inputs consumed by the shadow passes. */
export const shadowPassContext = (
  projection: PersistentShadowCasterProjection | undefined,
  cascadeCadence: CascadeCadence | undefined,
  capsuleShadowLight: _InternalRenderPipelineContext['capsuleShadowLight'],
  publishShadowRows: boolean,
  shadowValidatedOrdered: DrawRows,
  shadowMaterialRowBase: number,
): Partial<
  Pick<
    _InternalRenderPipelineContext,
    | 'shadowCasterBounds'
    | 'shadowCasterRecordingBounds'
    | 'directionalShadowCascadeMiss'
    | 'capsuleShadowLight'
    | 'shadowValidatedOrdered'
    | 'shadowMaterialRowBase'
    | 'shadowDispatch'
  >
> =>
  pickDefined({
    shadowCasterBounds: projection?.worldBoundsOf,
    shadowCasterRecordingBounds: projection?.recordingWorldBoundsOf,
    directionalShadowCascadeMiss: cascadeCadence?.cascadeMiss,
    capsuleShadowLight,
    shadowValidatedOrdered: publishShadowRows ? shadowValidatedOrdered : undefined,
    shadowMaterialRowBase: publishShadowRows ? shadowMaterialRowBase : undefined,
    shadowDispatch: projection?.dispatch,
  });

function submissionInputFailure(
  frameState: RenderFrameState,
  gi: FrameDiffuseGi,
  shadowPublication: ShadowPublication,
  nativeScene: PersistentGpuDrivenState | undefined,
  shadowMeshInput: ShadowMeshInput | undefined,
  shadowLodToken: object | undefined,
): RendererOperationCause | undefined {
  const code = !diffuseGiFencesCurrent(gi)
    ? 'frame-gi-input-stale'
    : shadowPublication !== undefined && !shadowPublication.isCurrent()
      ? 'frame-shadow-publication-stale'
      : nativeScene?.retained !== undefined && !nativeScene.retained.isSourceCurrent()
        ? 'frame-scene-source-stale'
        : shadowMeshInput !== undefined && !shadowMeshInputCurrent(shadowMeshInput)
          ? 'frame-shadow-mesh-stale'
          : shadowMeshInput !== undefined &&
              frameState.directionalShadowLod?.token !== shadowLodToken
            ? 'frame-shadow-lod-stale'
            : undefined;
  return code === undefined
    ? undefined
    : {
        code,
        expected: 'the encoded scene inputs retain their accepted versions through submission',
        hint: 'inspect the named input owner and reprepare the rejected frame',
      };
}

function trackSubmittedResamples(
  internals: RenderSystemInternals,
  attempt: FrameRecordingAttempt,
  done: Promise<void>,
): void {
  attempt.preparedGpuDriven?._trackSubmittedWork(done);
  for (const pending of attempt.lightTextureResamples)
    pending.work.submitted(done, (error) => internals.errorRegistry.fire(error));
}

function commitSubmittedResamples(attempt: FrameRecordingAttempt): void {
  for (const pending of attempt.lightTextureResamples) pending.onSubmitted();
  attempt.lightTextureResamples.length = 0;
}

/** Stage what an accepted display submission commits for the prepared GPU-driven frame. */
export function stageGpuDrivenCommit(
  frameState: RenderFrameState,
  attempt: FrameRecordingAttempt,
  shadowGraphGeneration: number | undefined,
): void {
  if (attempt.preparedGpuDriven === undefined) return;
  frameState.gpuDrivenFrame = {
    prepared: attempt.preparedGpuDriven,
    commit: { shadowGraphGeneration, frameNumber: frameState.frameNumber },
  };
}

/** Skin history/task buffers track accepted submissions independently of other owners. */
export function frameSubmissionHooks(
  internals: RenderSystemInternals,
  frameState: RenderFrameState,
  attempt: FrameRecordingAttempt,
  gi: FrameDiffuseGi,
  shadowPublication: ShadowPublication,
  nativeScene: PersistentGpuDrivenState | undefined,
  shadowMeshInput: ShadowMeshInput | undefined,
  shadowLodToken: object | undefined,
) {
  if (
    attempt.preparedGpuDriven === undefined &&
    attempt.lightTextureResamples.length === 0 &&
    !hasDiffuseGiWork(gi) &&
    shadowPublication === undefined &&
    nativeScene?.retained === undefined &&
    shadowMeshInput === undefined
  )
    return undefined;
  if (hasDiffuseGiWork(gi)) requireGiSubmissions(internals);
  let rejection: RendererOperationCause | undefined;
  return {
    generationFence: {
      capturedGeneration: 0,
      rejectionCause: () => rejection,
      currentGeneration: () => {
        rejection = submissionInputFailure(
          frameState,
          gi,
          shadowPublication,
          nativeScene,
          shadowMeshInput,
          shadowLodToken,
        );
        return rejection === undefined ? 0 : -1;
      },
    },
    onSubmittedWork: (done: Promise<void>) => {
      trackSubmittedResamples(internals, attempt, done);
      trackDiffuseGi(gi, done);
    },
    onSubmitted: () => commitSubmittedResamples(attempt),
    ...(hasDiffuseGiWork(gi) ? { gi } : {}),
  };
}

/** Capture-only frames submit their capture graphs and readbacks, never a display picture. */
export function encodeCaptureOnlyFrame(
  internals: RenderSystemInternals,
  attempt: FrameRecordingAttempt,
  encoder: RhiCommandEncoder,
  nativeScene: PersistentGpuDrivenState | undefined,
): import('../assembly/frame-recording').RecordedView {
  recordContext(internals).encodeRenderTargetReadbacks?.(encoder);
  return {
    beforeSubmit: internals.beforeSubmit,
    ...(nativeScene?.retained === undefined
      ? {}
      : { isCurrent: () => nativeScene.retained?.isSourceCurrent() === true }),
    onSubmittedWork: (done: Promise<void>) => trackSubmittedResamples(internals, attempt, done),
    reportError: (error: RhiError) => internals.errorRegistry.fire(error),
  };
}

export function settleCaptureOnlyFrame(
  internals: RenderSystemInternals,
  frameState: RenderFrameState,
  attempt: FrameRecordingAttempt,
  result: import('../assembly/renderer-frame-transaction').RendererFrameStageResult<void>,
): boolean {
  attempt.submitted = result.ok;
  const batch = attempt.captureBatch;
  const captured = batch !== undefined && (batch.cube.length > 0 || batch.probes.length > 0);
  frameState.frameOutputs.sceneSubmitted = attempt.submitted && captured;
  if (!attempt.submitted) return false;
  commitSubmittedResamples(attempt);
  if (captured)
    attempt.captureCompletion =
      internals.gpuPassTimingSubmittedWork ?? internals.device.queue.onSubmittedWorkDone();
  return true;
}

/** Stage the submitted shadow candidate for RenderCommit promotion or RenderCleanup release. */
export function stageSubmittedShadows(
  frameState: RenderFrameState,
  cascadeCadence: CascadeCadence | undefined,
  cache: ReturnType<typeof prepareDirectionalShadowCache>,
): void {
  frameState.shadowCandidate = {
    cadence: cascadeCadence?.next ?? undefined,
    cache,
    lease: frameState.shadowCandidate?.lease,
  };
}

/** Hand the attempt's mesh lease to the staged candidate; the light systems release or transfer it. */
export function stageShadowMeshLease(
  frameState: RenderFrameState,
  lease: ShadowMeshInput | undefined,
): void {
  if (lease !== undefined) frameState.shadowCandidate = { ...frameState.shadowCandidate, lease };
}
