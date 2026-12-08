// Display-frame temporal state: the sample clock, the TAA / Motion Blur
// temporal view with its reset reason, and the camera-owned post-process
// parameters projected from that view at record time.

import type { Mat4 } from '@forgeax/engine-math';
import { TONEMAP_PARAMS_LAYOUT } from '@forgeax/engine-shader';
import { standardBloomAdmitted } from '../bloom-admission';
import { isTemporalAntialias } from '../components/camera';
import { BARREL_DISTORTION_POST_PROCESS_ID } from '../features/barrel-distortion';
import {
  DEPTH_OF_FIELD_MSAA_POST_PROCESS_IDS,
  DEPTH_OF_FIELD_POST_PROCESS_IDS,
} from '../features/depth-of-field/depth-of-field-feature';
import { packDepthOfFieldParams } from '../features/depth-of-field/depth-of-field-params';
import {
  CHROMATIC_ABERRATION_POST_PROCESS_ID,
  LENS_EFFECTS_POST_PROCESS_ID,
  packChromaticAberrationParams,
  packLensEffectsParams,
} from '../features/lens-effects';
import { LENS_FLARE_PROGRAMS, packLensFlareParams } from '../features/lens-flare';
import {
  LIGHT_SHAFTS_PARAMS_BYTES,
  LIGHT_SHAFTS_PROGRAMS,
  type LightShaftsFrameInput,
  packLightShaftsParams,
} from '../features/light-shafts';
import {
  DEFAULT_MOTION_BLUR_PARAMS,
  isMotionBlurIntervalValid,
  motionBlurSampleDelta,
  motionBlurTemporalDemand,
  packMotionBlurParams,
} from '../features/motion-blur/motion-blur-params';
import type { PostProcessShaderEntry } from '../fullscreen-post-process-pass';
import { OUTPUT_GAMUT_CODE } from '../output-color-space';
import type { RenderExtent } from '../pipeline/render-extent';
import type { RenderResourceScope } from '../publication/resource-scope';
import { renderTime } from '../publication/resource-scope';
import type { CameraSnapshot } from '../render-contract';
import { STANDARD_OUTPUT_TRANSFORM_FEATURE_ID } from '../render-contract';
import { hasScreenAoPrograms, ssaoUsesLighting } from '../ssao-config';
import type { TemporalCommitOutcome } from '../temporal/frame';
import { standardSceneTemporalDemand } from '../temporal/standard-scene-data';
import { createTemporalView, resolveTemporalReset, type TemporalView } from '../temporal/view';
import { recordContext } from '../world/view-record-context';
import {
  packBarrelDistortionParams,
  type resolveSubmittedBarrelMapping,
} from './barrel-distortion-frame';
import type { RenderFrameState } from './frame-snapshot';
import type { RenderSystemInternals } from './render-context';

function standardGtaoTemporalDemand(
  internals: RenderSystemInternals,
  frameState: RenderFrameState,
): boolean {
  const ao = frameState.installedPipelineConfig?.ambientOcclusion;
  return (
    (frameState.cameraStandardProfile ?? internals.standardProfile)?.renderPath === 'deferred' &&
    ssaoUsesLighting(ao) &&
    ao?.method === 'gtao' &&
    ao.gtao?.temporalFilter !== false &&
    hasScreenAoPrograms(recordContext(internals).getPipelineState(), internals.depthPyramidShaders)
  );
}

export interface FrameClockSample {
  readonly deltaSeconds: number;
  readonly elapsedSeconds: number | undefined;
  /** Explicit host/replay clock was present but invalid. */
  readonly invalidSampleTime: boolean;
}

/** Read the render sample clock from the camera's composition world once per frame. */
export function frameClockSample(
  world: RenderResourceScope,
  sampleTimeSeconds?: number,
): FrameClockSample {
  const invalidSampleTime = sampleTimeSeconds !== undefined && !Number.isFinite(sampleTimeSeconds);
  try {
    const clock = renderTime(world);
    return {
      deltaSeconds: Number.isFinite(clock.delta) ? Math.max(0, clock.delta) : 0,
      // Keep the raw host sample even when ECS accepted only a clamped
      // simulation delta. Temporal admission compares this value with the
      // last successfully submitted sample and therefore sees real hitches.
      elapsedSeconds:
        sampleTimeSeconds === undefined
          ? Number.isFinite(clock.elapsed)
            ? clock.elapsed
            : undefined
          : Number.isFinite(sampleTimeSeconds)
            ? sampleTimeSeconds
            : undefined,
      invalidSampleTime,
    };
  } catch {
    // Test and recovery callers may provide a minimal RenderResourceScope-shaped owner. An
    // absent clock is an invalid temporal pair and therefore safely resets.
    return {
      deltaSeconds: 0,
      elapsedSeconds: Number.isFinite(sampleTimeSeconds) ? sampleTimeSeconds : undefined,
      invalidSampleTime,
    };
  }
}

function motionBlurDemandFor(camera: CameraSnapshot): boolean {
  return camera.motionBlur === undefined
    ? false
    : motionBlurTemporalDemand({
        shutterAngle: camera.motionBlur.shutterAngle,
        maxRadiusPixels: camera.motionBlur.maxRadiusPixels,
        sampleCount: camera.motionBlur.sampleCount,
        targetFps: camera.motionBlur.targetFps ?? 60,
      });
}

/**
 * An off MB-only frame still carries an unjittered temporal view so the
 * accepted sample clock remains observable. Its history flag is false,
 * however, and must form a new baseline when the effect is enabled again.
 * A reset frame already has an explicit reason and is the valid baseline for
 * the following pair, so it is deliberately excluded here.
 */
function motionBlurFirstFrame(
  camera: CameraSnapshot,
  motionBlurDemand: boolean,
  previous: TemporalView | undefined,
): boolean {
  return (
    motionBlurDemand &&
    !isTemporalAntialias(camera.antialias) &&
    (previous === undefined ||
      (previous.mode === 'off' && !previous.historyValid && previous.resetReason === undefined))
  );
}

function temporalCandidateFor(
  internals: RenderSystemInternals,
  frameState: RenderFrameState,
  camera: CameraSnapshot,
  targetW: number,
  targetH: number,
  renderExtent: RenderExtent | undefined,
  clock: FrameClockSample,
  environmentSignature: string,
  fogSignature: string,
  currentUnjitteredViewProjection: Float32Array,
): TemporalView['input'] {
  return {
    antialias: camera.antialias,
    width: Math.max(1, targetW),
    height: Math.max(1, targetH),
    internalWidth: renderExtent?.internalWidth ?? Math.max(1, targetW),
    internalHeight: renderExtent?.internalHeight ?? Math.max(1, targetH),
    frameIndex: frameState.temporalView.frameIndex,
    historyVersion: camera.historyVersion ?? 0,
    viewIdentity: `camera:${camera.entityKey ?? 0}`,
    environmentSignature,
    fogSignature,
    deviceGeneration: recordContext(internals).deviceScope?.generation ?? 0,
    cameraCut: false,
    historyValid: false,
    currentUnjitteredViewProjection,
    previousUnjitteredViewProjection: undefined,
    currentCameraPosition: [
      camera.position[0] ?? 0,
      camera.position[1] ?? 0,
      camera.position[2] ?? 0,
    ],
    previousCameraPosition: undefined,
    sampleTimeSeconds: clock.elapsedSeconds,
    resetReason: undefined,
  };
}

function clockResetReason(
  temporalReset: boolean,
  motionBlurDemand: boolean,
  intervalValid: boolean,
  firstFrame: boolean,
) {
  if (temporalReset || (motionBlurDemand && !intervalValid)) return 'time-discontinuity' as const;
  return firstFrame ? ('first-frame' as const) : undefined;
}

function reusedTemporalHistory(reusable: TemporalView | undefined, geometryPrevious = reusable) {
  return {
    ...(geometryPrevious?.currentUnjitteredViewProjection === undefined
      ? {}
      : { previousUnjitteredViewProjection: geometryPrevious.currentUnjitteredViewProjection }),
    ...(reusable?.currentCameraPosition === undefined
      ? {}
      : { previousCameraPosition: reusable.currentCameraPosition }),
  };
}

function pendingTemporalCommitFor(
  internals: RenderSystemInternals,
  cameraCount: number,
  environmentReady: boolean,
  view: TemporalView,
): TemporalCommitOutcome {
  if (cameraCount === 0 || !environmentReady || recordContext(internals).deviceScope === undefined)
    return { kind: 'none' };
  return { kind: view.mode, view };
}

/** Resolve this frame's temporal view and stage its pending commit. */
export function resolveFrameTemporal(
  internals: RenderSystemInternals,
  frameState: RenderFrameState,
  camera: CameraSnapshot,
  cameraCount: number,
  targetW: number,
  targetH: number,
  renderExtent: RenderExtent | undefined,
  visibleSurfaceActive: boolean,
  clock: FrameClockSample,
  environmentSignature: string,
  fogSignature: string,
  environmentReady: boolean,
  temporalReset: boolean,
  currentUnjitteredViewProjection: Mat4,
) {
  const previous = frameState.temporalView.accepted;
  const motionBlurDemand = motionBlurDemandFor(camera);
  const gtao = standardGtaoTemporalDemand(internals, frameState);
  const temporalDemand = standardSceneTemporalDemand(
    camera,
    visibleSurfaceActive || gtao || frameState.ssrSpatialAdmission?.status === 'admitted',
  );
  const deltaSeconds =
    temporalReset || clock.invalidSampleTime
      ? Number.NaN
      : motionBlurSampleDelta(
          clock.elapsedSeconds,
          previous?.sampleTimeSeconds,
          clock.deltaSeconds,
        );
  const intervalValid = isMotionBlurIntervalValid(deltaSeconds);
  const candidate = temporalCandidateFor(
    internals,
    frameState,
    camera,
    targetW,
    targetH,
    renderExtent,
    clock,
    environmentSignature,
    fogSignature,
    currentUnjitteredViewProjection,
  );
  const clockReset = clockResetReason(
    temporalReset,
    motionBlurDemand,
    intervalValid,
    motionBlurFirstFrame(camera, motionBlurDemand, previous),
  );
  const resetReason =
    temporalDemand && environmentReady
      ? (resolveTemporalReset(previous?.input, candidate) ?? clockReset)
      : undefined;
  const reusable = resetReason === undefined ? previous : undefined;
  // Lighting resets color history, not the geometry projection used by rigid
  // motion. Previous camera validity still resets for volume color history.
  // An overlapping clock discontinuity also breaks the geometry pair.
  const geometryPrevious =
    clockReset === undefined &&
    (resetReason === 'environment-change' || resetReason === 'fog-change')
      ? previous
      : reusable;
  const view = createTemporalView({
    ...candidate,
    frameIndex: resetReason === undefined ? candidate.frameIndex : 0,
    // Motion Blur needs a finite positive pair before it can read the
    // baseline. TAA-only frames retain their existing temporal contract and
    // do not depend on the simulation clock being present in a test host.
    historyValid:
      temporalDemand &&
      environmentReady &&
      reusable !== undefined &&
      (!motionBlurDemand || intervalValid),
    resetReason,
    ...reusedTemporalHistory(reusable, geometryPrevious),
  });
  frameState.temporalView.stage(
    pendingTemporalCommitFor(internals, cameraCount, environmentReady, view),
  );
  return {
    view,
    previous,
    recordCamera: view.mode !== 'off' || gtao ? { ...camera, temporal: view } : camera,
    deltaSeconds,
    motionBlurDemand,
    continuousGeometry: geometryPrevious !== undefined,
    currentUnjitteredViewProjection,
  };
}

/**
 * The negotiated surface color space is renderer state, not camera state:
 * stamp the effective output gamut into this frame's Output Transform
 * parameters so a fallback to sRGB never encodes P3 values into an sRGB surface.
 */
function stampOutputGamut(
  internals: RenderSystemInternals,
  extracted: ReadonlyMap<string, Uint8Array>,
  params: Map<string, Uint8Array>,
): void {
  const outputGamut =
    OUTPUT_GAMUT_CODE[recordContext(internals).outputColorSpace?.report.effective ?? 'srgb'];
  if (outputGamut === 0) return;
  const extractedTonemap = extracted.get(STANDARD_OUTPUT_TRANSFORM_FEATURE_ID);
  const tonemap = new Uint8Array(TONEMAP_PARAMS_LAYOUT.byteSize);
  if (extractedTonemap !== undefined) tonemap.set(extractedTonemap.subarray(0, tonemap.byteLength));
  new DataView(tonemap.buffer).setUint32(
    TONEMAP_PARAMS_LAYOUT.outputGamutOffset,
    outputGamut,
    true,
  );
  params.set(STANDARD_OUTPUT_TRANSFORM_FEATURE_ID, tonemap);
}

function setDepthOfFieldParams(
  params: Map<string, Uint8Array>,
  camera: CameraSnapshot,
  depthOfField: NonNullable<CameraSnapshot['depthOfField']>,
  outputExtent: { readonly width: number; readonly height: number },
): void {
  const dofParams = packDepthOfFieldParams(depthOfField, {
    outputWidth: outputExtent.width,
    outputHeight: outputExtent.height,
    near: camera.near,
    far: camera.far,
  });
  for (const id of [...DEPTH_OF_FIELD_POST_PROCESS_IDS, ...DEPTH_OF_FIELD_MSAA_POST_PROCESS_IDS]) {
    params.set(id, dofParams);
  }
}

/** The view's elected directional light (outgoing direction) for sun-anchored effects. */
export interface FrameSunInput {
  readonly direction: ArrayLike<number>;
  readonly intensity: number;
}

interface LightShaftsParamBlock {
  readonly floats: Float32Array;
  readonly bytes: Uint8Array;
  readonly frame: { -readonly [K in keyof LightShaftsFrameInput]: LightShaftsFrameInput[K] };
}

// One retained parameter block per frame state. Encode copies it into the
// program UBO within the same recording, so it is rewritten every frame and
// steady-state frames allocate nothing for it.
const lightShaftsParamBlocks = new WeakMap<RenderFrameState, LightShaftsParamBlock>();

function lightShaftsParamBlock(frameState: RenderFrameState): LightShaftsParamBlock {
  let block = lightShaftsParamBlocks.get(frameState);
  if (block === undefined) {
    const floats = new Float32Array(LIGHT_SHAFTS_PARAMS_BYTES / 4);
    block = {
      floats,
      bytes: new Uint8Array(floats.buffer),
      frame: {
        viewProjection: floats,
        cameraWorld: floats,
        lightDirection: floats,
        lightIntensity: 0,
        near: 0,
        far: 0,
        width: 1,
        height: 1,
        temporalFrameIndex: 0,
      },
    };
    lightShaftsParamBlocks.set(frameState, block);
  }
  return block;
}

function setLightShaftsParams(
  own: Map<string, Uint8Array>,
  frameState: RenderFrameState,
  camera: CameraSnapshot,
  shafts: NonNullable<CameraSnapshot['lightShafts']>,
  sun: FrameSunInput,
  viewProjection: ArrayLike<number>,
  temporalView: TemporalView,
): void {
  const block = lightShaftsParamBlock(frameState);
  const frame = block.frame;
  frame.viewProjection = viewProjection;
  frame.cameraWorld = camera.world;
  frame.lightDirection = sun.direction;
  frame.lightIntensity = sun.intensity;
  frame.near = camera.near;
  frame.far = camera.far;
  frame.width = temporalView.input.internalWidth;
  frame.height = temporalView.input.internalHeight;
  frame.temporalFrameIndex = temporalView.temporalFrameIndex;
  packLightShaftsParams(shafts, frame, block.floats);
  for (const program of LIGHT_SHAFTS_PROGRAMS) own.set(program.name, block.bytes);
}

function bindOpticalParams(
  own: Map<string, Uint8Array> | undefined,
  borrowed: ReadonlyMap<string, Uint8Array>,
  frameState: RenderFrameState,
  camera: CameraSnapshot,
  temporalView: TemporalView,
  targetH: number,
  sun: FrameSunInput | undefined,
  viewProjection: ArrayLike<number> | undefined,
): Map<string, Uint8Array> | undefined {
  if (camera.lightShafts !== undefined && sun !== undefined && viewProjection !== undefined) {
    own ??= new Map(borrowed);
    setLightShaftsParams(
      own,
      frameState,
      camera,
      camera.lightShafts,
      sun,
      viewProjection,
      temporalView,
    );
  }
  if (camera.depthOfField !== undefined) {
    own ??= new Map(borrowed);
    setDepthOfFieldParams(own, camera, camera.depthOfField, {
      width: temporalView.input.width,
      height: targetH,
    });
  }
  if (camera.lensFlare !== undefined) {
    own ??= new Map(borrowed);
    const lensFlareParams = packLensFlareParams(
      camera.lensFlare,
      standardBloomAdmitted(camera) ? camera.bloomIntensity : 0,
    );
    for (const program of LENS_FLARE_PROGRAMS) {
      if (program.params !== undefined) own.set(program.name, lensFlareParams);
    }
  }
  return own;
}

/**
 * Camera-owned temporal controls are projected into the per-frame
 * post-process parameter map at record time. The extracted ECS map only
 * carries explicit PostProcessParams components; without this bridge the
 * builtin motion-blur pass receives its all-zero registration default.
 */
export function buildFramePostProcessParams(
  internals: RenderSystemInternals,
  frameState: RenderFrameState,
  camera: CameraSnapshot,
  postProcessParams: ReadonlyMap<string, Uint8Array>,
  motionBlurDemand: boolean,
  deltaSeconds: number,
  temporalView: TemporalView,
  targetH: number,
  barrelMapping: ReturnType<typeof resolveSubmittedBarrelMapping>,
  featureEffects: ReadonlyMap<string, PostProcessShaderEntry>,
  nativeDisplayGrade = false,
  sun?: FrameSunInput,
  viewProjection?: ArrayLike<number>,
): ReadonlyMap<string, Uint8Array> {
  // Native display issues lens, white balance and output gamut from its current camera UBO.
  // Explicit and feature-owned bytes remain addressable by other fullscreen readers.
  // Declared and legacy graphs retain a detached writable projection for camera overrides.
  let own = nativeDisplayGrade ? undefined : new Map(postProcessParams);
  for (const [id, effect] of featureEffects) {
    if (effect.frameParams !== undefined && !postProcessParams.has(id)) {
      own ??= new Map(postProcessParams);
      own.set(id, effect.frameParams);
    }
  }
  if (!nativeDisplayGrade || camera.postProcessing !== false)
    own = bindOpticalParams(
      own,
      postProcessParams,
      frameState,
      camera,
      temporalView,
      targetH,
      sun,
      viewProjection,
    );
  if (camera.motionBlur !== undefined && motionBlurDemand) {
    own ??= new Map(postProcessParams);
    own.set(
      'forgeax.motion-blur',
      packMotionBlurParams(
        camera.motionBlur,
        camera.motionBlur.targetFps ?? DEFAULT_MOTION_BLUR_PARAMS.targetFps,
        deltaSeconds,
        !temporalView.historyValid,
      ),
    );
  }
  if (barrelMapping !== undefined && barrelMapping.strength > 0) {
    own ??= new Map(postProcessParams);
    own.set(BARREL_DISTORTION_POST_PROCESS_ID, packBarrelDistortionParams(barrelMapping));
  }
  if (nativeDisplayGrade) return own ?? postProcessParams;
  const params = own ?? new Map(postProcessParams);
  stampOutputGamut(internals, postProcessParams, params);
  if (
    camera.lensEffects !== undefined ||
    internals.getPostProcessParamsBuffer?.(LENS_EFFECTS_POST_PROCESS_ID) !== undefined
  ) {
    params.set(
      LENS_EFFECTS_POST_PROCESS_ID,
      packLensEffectsParams(camera.lensEffects, frameState.frameNumber),
    );
    params.set(
      CHROMATIC_ABERRATION_POST_PROCESS_ID,
      packChromaticAberrationParams(camera.lensEffects),
    );
  }
  return params;
}
