import { type Buffer, RhiError } from '@forgeax/engine-rhi';
import type { AssetHandle } from '@forgeax/engine-types';
import { atmosphereFrameAdmissible } from '../environment/capability';
import { RendererOperationError } from '../errors/render';
import { resolveDepthOfFieldFrameParams } from '../features/depth-of-field/depth-of-field-params';
import type { StandardTopologyInputValue } from '../pipeline/standard-lighting/topology';
import type { RenderResourceScope } from '../publication/resource-scope';
import type { VisibleSurfaceProjection } from '../raytracing/visible-surface';
import type { CameraSnapshot } from '../render-contract';
import type {
  RenderableSnapshot,
  SkyboxSnapshot,
  SkylightSnapshot,
} from '../render-system-extract';
import type { FrameList } from '../scene/frame-list';
import { MaterialFrame } from '../scene/material-dispatch';
import { projectedProbeCount } from '../scene/probe-blend';
import type {
  PersistentGpuDrivenState,
  PersistentShadowCasterProjection,
} from '../scene/render-scene';
import { SubsurfaceSelection } from '../subsurface/selection';
import { visibleSurfaceOf } from '../world/gi-systems';
import type { ViewLights } from '../world/render-lights';
import { renderWorldFor } from '../world/render-world';
import { recordContext } from '../world/view-record-context';
import type { CubeCaptureFrameInput, FrameRecordingInput } from './frame';
import {
  activeFrameCameras,
  type RenderFrameState,
  resetFrameRecordingOutputs,
} from './frame-snapshot';
import { ensureProbeBlendRecordBuffer } from './probe-blend-buffer';
import type { PipelineState, RenderSystemInternals } from './render-context';
import type { RenderFeatureGraphCandidate } from './typed-frame-graph';
import { visibleSurfacePipelineDemand } from './view-pipeline-demand';

/** Cube faces, auxiliary cameras or scene inputs recorded beside the display view. */
export function hasCubeCaptureViews(cubeCapture: CubeCaptureFrameInput | undefined): boolean {
  return (
    (cubeCapture?.scheduledWork.length ?? 0) > 0 ||
    (cubeCapture?.auxiliaryCameras.length ?? 0) > 0 ||
    (cubeCapture?.sceneInputs?.length ?? 0) > 0
  );
}

export function hasReflectionProbeCaptureWork(
  cubeCapture: CubeCaptureFrameInput | undefined,
): boolean {
  return (cubeCapture?.reflectionProbes?.graph.work.length ?? 0) > 0;
}

/** Case D: N>1 Camera fires onError and records the first hit (D-S7). */
export function resolveRecordCamera(
  internals: RenderSystemInternals,
  frameState: RenderFrameState,
  activeCameras: readonly CameraSnapshot[],
): CameraSnapshot | undefined {
  if (activeCameras.length > 1) {
    internals.errorRegistry.fire(
      new RhiError({
        code: 'render-system-multi-camera',
        expected: 'world has exactly one entity with Transform + Camera',
        hint: 'attach CameraView to cameras for ordered simultaneous output; each record invocation accepts one camera',
      }),
    );
  }
  const requestedCamera = activeCameras[0];
  if (!requestedCamera) return undefined;
  const dof = resolveDepthOfFieldFrameParams(
    requestedCamera.depthOfField,
    requestedCamera.depthOfFieldError,
    frameState.depthOfFieldAccepted?.params,
  );
  return dof === undefined || dof === requestedCamera.depthOfField
    ? requestedCamera
    : { ...requestedCamera, depthOfField: dof };
}

/** Camera admission also determines whether this request has a scene draw domain. */
export function admitRecordScene(
  input: Pick<
    FrameRecordingInput,
    'internals' | 'frameState' | 'cameras' | 'renderables' | 'transparentDispatch' | 'gpuDriven'
  >,
) {
  const camera = resolveRecordCamera(
    input.internals,
    input.frameState,
    activeFrameCameras(input.cameras),
  );
  return input.cameras.length === 0
    ? { camera, renderables: [], transparentDispatch: [], gpuDriven: undefined }
    : {
        camera,
        renderables: input.renderables,
        transparentDispatch: input.transparentDispatch,
        gpuDriven: input.gpuDriven,
      };
}

/** Probe placement admits only one perspective display view without capture views. */
export function assertProbePlacementSingleView(
  internals: RenderSystemInternals,
  frameState: RenderFrameState,
  camera: CameraSnapshot,
  cameraCount: number,
  cubeCapture: CubeCaptureFrameInput | undefined,
  captureOnly: boolean,
): void {
  if (internals.standardProfile?.probePlacement === undefined) return;
  if (
    captureOnly ||
    cameraCount !== 1 ||
    camera.projection !== 'perspective' ||
    hasCubeCaptureViews(cubeCapture) ||
    hasReflectionProbeCaptureWork(cubeCapture) ||
    (recordContext(internals).featureSceneInputs?.work.length ?? 0) > 0 ||
    camera.planarReflection !== undefined
  ) {
    frameState.probePlacement?.disable();
    throw RhiError.unavailable(
      'one perspective display view without auxiliary, Cube, reflection or scene-input capture views for probe placement',
      'disable placement or remove the additional views before recording',
    );
  }
}

function assertAtmosphereAdmission(
  internals: RenderSystemInternals,
  frameState: RenderFrameState,
  pipelineState: PipelineState,
): void {
  const environment = frameState.environmentFrame?.source;
  if (environment?.kind !== 'atmosphere') return;
  const profile = frameState.cameraStandardProfile ?? internals.standardProfile;
  const { caps, limits } = internals.device;
  if (
    !environment.atmosphere.backgroundOnly &&
    profile?.atmosphereLutModel === 'ue5-desktop' &&
    profile.renderPath === 'forward' &&
    !(
      caps.rg11b10ufloatRenderable &&
      caps.compute &&
      caps.storageBuffer &&
      caps.storageTexture &&
      pipelineState.atmosphereAvailable === true
    )
  ) {
    throw RhiError.unavailable(
      'UE5 atmosphere requires renderable rg11b10ufloat, compute and full atmosphere bindings',
      'Use a WebGPU device that admits the packed HDR attachments and the native atmosphere View layout.',
    );
  }
  if (
    atmosphereFrameAdmissible({
      atmosphereAvailable: pipelineState.atmosphereAvailable,
      backgroundOnly: environment.atmosphere.backgroundOnly,
      caps,
      limits,
    })
  )
    return;
  throw RhiError.unavailable(
    `Atmosphere admission: bindings=${pipelineState.atmosphereAvailable}, compute=${caps.compute}, storage=${caps.storageTexture}, float=${caps.rgba16floatRenderable}, dimension3D=${limits.maxTextureDimension3D}, sampled=${limits.maxSampledTexturesPerShaderStage}`,
    'select a device meeting the atmosphere capabilities or remove Atmosphere',
    {
      error: {
        code: 'atmosphere-capability-unavailable',
        message: 'Atmosphere device admission failed',
        detail: { atmosphereAvailable: pipelineState.atmosphereAvailable, caps, limits },
      },
    },
  );
}

/** The installed pipeline state, or null when this frame cannot record on it. */
export function admitFramePipeline(
  internals: RenderSystemInternals,
  frameState: RenderFrameState,
): PipelineState | null {
  const pipelineState = recordContext(internals).getPipelineState();
  if (pipelineState === null) return null;
  assertAtmosphereAdmission(internals, frameState, pipelineState);
  if (pipelineState.device !== internals.device) {
    const expected = 'pipelineState.device === runtime.device';
    const hint = 'discard stale pipeline state before recording the next frame';
    internals.errorRegistry.fire(
      new RendererOperationError('device-operation-failed', {
        operation: 'draw',
        cause: { code: 'pipeline-device-mismatch', expected, hint, detail: { expected, hint } },
      }),
    );
    return null;
  }
  return pipelineState;
}

export function resetFrameAttemptOutputs(
  internals: RenderSystemInternals,
  frameState: RenderFrameState,
): void {
  resetFrameRecordingOutputs(frameState.frameOutputs);
  if (frameState.reflectionFallbackReadback !== undefined) {
    internals.device.destroyBuffer(frameState.reflectionFallbackReadback.buffer);
    frameState.reflectionFallbackReadback = undefined;
  }
}

function deferrableCaptureAndFeatures(
  featureGraphCandidate: RenderFeatureGraphCandidate | undefined,
  cubeCapture: CubeCaptureFrameInput | undefined,
): boolean {
  return (
    (featureGraphCandidate?.plans.every(
      ({ plan }) => plan.resources.length === 0 && plan.passes.length === 0,
    ) ??
      true) &&
    (featureGraphCandidate?.fullscreenEffects.size ?? 0) === 0 &&
    (cubeCapture?.scheduledWork.length ?? 0) === 0 &&
    (cubeCapture?.sceneInputs?.length ?? 0) === 0 &&
    !(cubeCapture?.auxiliaryCameras.some((view) => view.planarReflection === undefined) ?? false) &&
    !hasReflectionProbeCaptureWork(cubeCapture)
  );
}

/**
 * Do not fill the GPU queue with fallback display frames while an authored
 * image is being prepared after its first picture, including planar reflections.
 */
export function shouldDeferImageDisplay(
  internals: RenderSystemInternals,
  world: RenderResourceScope,
  frameState: RenderFrameState,
  camera: CameraSnapshot,
  cameraCount: number,
  captureOnly: boolean,
  skylight: SkylightSnapshot | undefined,
  skybox: SkyboxSnapshot | undefined,
  featureGraphCandidate: RenderFeatureGraphCandidate | undefined,
  cubeCapture: CubeCaptureFrameInput | undefined,
): boolean {
  const pendingImage = [skylight?.equirectHandle, skybox?.equirectHandle].some(
    (handle) =>
      handle !== undefined &&
      handle !== 0 &&
      internals.gpuStore.getCubemapStatus(handle as AssetHandle<'equirect'>, world) === 'pending',
  );
  const retained = frameState.lastSuccessfulBarrelDistortion;
  const canvas = recordContext(internals).canvas;
  return (
    pendingImage &&
    retained !== undefined &&
    retained.width === canvas.width &&
    retained.height === canvas.height &&
    !captureOnly &&
    cameraCount === 1 &&
    (camera.output === undefined ||
      (camera.output.exposure.kind === 'manual' && camera.output.colorLut === 0)) &&
    frameState.autoExposureState === undefined &&
    frameState.standardLutState.lastKnownGood === null &&
    camera.dynamicResolution === undefined &&
    deferrableCaptureAndFeatures(featureGraphCandidate, cubeCapture)
  );
}

/** Hand-authored recorder inputs have no Scene owner; freeze their roots once. */
export function resolveFrameMaterials(
  projection: PersistentShadowCasterProjection | undefined,
  sourceRenderables: FrameList<RenderableSnapshot>,
): { readonly materials: MaterialFrame; readonly manualSubsurface?: SubsurfaceSelection } {
  if (projection !== undefined) return { materials: projection.content.materials };
  const manualSubsurface = new SubsurfaceSelection();
  let materials = new MaterialFrame(undefined);
  for (const source of sourceRenderables) {
    for (const resource of source.materials.length === 0 ? [source.material] : source.materials)
      if (materials.get(resource) === undefined) materials = materials.with(resource);
    manualSubsurface.add(source, materials);
  }
  return { materials, manualSubsurface };
}

/** Renderer recording of a current retained scene may reuse fixed directional shadow meshes. */
export function isFixedShadowDomain(
  rendererRecording: boolean,
  captureOnly: boolean,
  nativeScene: PersistentGpuDrivenState | undefined,
  projection: PersistentShadowCasterProjection | undefined,
  lights: ViewLights,
  effectiveShadowMapSize: number | undefined,
): boolean {
  return (
    rendererRecording &&
    !captureOnly &&
    nativeScene?.retained?.isSourceCurrent() === true &&
    nativeScene.unbatchedSlots?.size === 0 &&
    projection !== undefined &&
    (projection.content.viewDraws?.length ?? 0) === 0 &&
    (lights.cascades?.cascadeCount ?? 0) > 0 &&
    (effectiveShadowMapSize ?? 0) > 0
  );
}

/** Admit the frame's shared visible-surface rows for this view's geometry. */
export function projectFrameVisibleSurface(
  internals: RenderSystemInternals,
  scene: PersistentGpuDrivenState | undefined,
  renderables: FrameList<RenderableSnapshot>,
): VisibleSurfaceProjection | undefined {
  if (!visibleSurfacePipelineDemand(internals.standardProfile)) return undefined;
  if (scene === undefined)
    throw RhiError.unavailable(
      'the retained RenderScene for visible-surface projection',
      'prepare the ordinary renderer scene before enabling visible surfaces',
    );
  const state = visibleSurfaceOf(renderWorldFor(internals));
  if (state?.failure !== undefined) throw state.failure;
  const visibleSurface = state?.projection;
  if (visibleSurface === undefined)
    throw RhiError.unavailable(
      'the visible-surface rows of the frame scene',
      'record visible surfaces inside a Render World frame of the composition owner',
    );
  for (const source of renderables) {
    if (
      (source.instances?.instanceCount ?? 1) * 128 >
      internals.device.limits.maxStorageBufferBindingSize
    ) {
      throw RhiError.invalidDescriptor(
        'qualified unchunked rigid instance addressing for visible surfaces',
        'this first admission does not yet cover storage-split instance draws',
      );
    }
  }
  return visibleSurface;
}

/** The retained scene projection preserves its delta-upload fast path for deferred too. */
export function prepareDeferredProbeBuffer(
  internals: RenderSystemInternals,
  frameState: RenderFrameState,
  standard: StandardTopologyInputValue,
  scene: PersistentGpuDrivenState | undefined,
  renderables: FrameList<RenderableSnapshot>,
  hasLightProbes: boolean | undefined,
): Buffer | undefined {
  frameState.deferredLightProbes = false;
  if (standard.prepared.renderPath !== 'deferred' || hasLightProbes === false) return undefined;
  const projection = scene?.probeBlend;
  const direct =
    projection === undefined
      ? renderables.flatMap((s) =>
          s.probeBlendRecord === undefined
            ? []
            : [{ cacheKey: s.probeBlendRecord.objectKey, record: s.probeBlendRecord }],
        )
      : undefined;
  if ((direct?.length ?? projectedProbeCount(projection)) === 0) return undefined;
  const capacity =
    projection?.capacity ??
    direct?.reduce((max, { record }) => Math.max(max, record.objectKey + 2), 1) ??
    1;
  if (capacity > 0x1000000)
    throw RhiError.invalidDescriptor(
      'deferred probe rows fit 24 bits',
      'reduce the retained probe object roster',
    );
  const buffer = ensureProbeBlendRecordBuffer(internals.device, frameState, projection ?? direct);
  frameState.deferredLightProbes = true;
  return buffer;
}
