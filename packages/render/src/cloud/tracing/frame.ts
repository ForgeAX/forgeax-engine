import { type KernelStandardPipelineFrame, kernelMat4Invert } from '@forgeax/engine-render-kernel';
import { isStandardCameraOrtho } from '@forgeax/engine-shader/kernel-srp';
import type { CloudKernelLayer } from '../kernel-types';
import { cloudRayBudget, cloudTraceControls } from './policy';
import type { CloudExtent, CloudViewLayout } from './view';

type Point = readonly [number, number, number];

export interface CloudCameraState {
  readonly eye: Point;
  readonly projection: Float32Array;
  readonly preExposure: number;
  readonly historyVersion: number;
}

export interface CloudFrameState {
  readonly camera: CloudCameraState;
  readonly layout: CloudViewLayout;
  readonly offset: CloudExtent;
  readonly noiseFrame: number;
  readonly previous: CloudCameraState | undefined;
  readonly previousSize: CloudExtent | undefined;
  readonly forward: boolean;
  readonly emptySpace: boolean;
}

export function cloudEye(frame: KernelStandardPipelineFrame): Point {
  const { preViewTranslation, position } = frame.camera;
  return preViewTranslation
    ? [
        position[0] - preViewTranslation[0],
        position[1] - preViewTranslation[1],
        position[2] - preViewTranslation[2],
      ]
    : position;
}

// Convert the camera-relative origin into the space of the supplied projection.
// Only the fourth column changes. Evaluate the translation at JS double precision.
export function translatedProjection(
  source: Float32Array,
  x: number,
  y: number,
  z: number,
  target: Float32Array,
) {
  target.set(source);
  for (let row = 0; row < 4; row++) {
    target[12 + row] =
      (source[12 + row] ?? 0) +
      x * (source[row] ?? 0) +
      y * (source[row + 4] ?? 0) +
      z * (source[row + 8] ?? 0);
  }
}

export function captureCloudCamera(
  frame: KernelStandardPipelineFrame,
  projection: Float32Array,
): CloudCameraState {
  const { camera } = frame;
  const [x, y, z] = camera.position;
  translatedProjection(camera.unjitteredViewProj ?? camera.viewProj, x, y, z, projection);
  if (!camera.unjitteredViewProj && camera.jitterNdc) {
    const [dx, dy] = camera.jitterNdc;
    for (let i = 0; i < 16; i += 4) {
      projection[i] = (projection[i] ?? 0) - dx * (projection[i + 3] ?? 0);
      projection[i + 1] = (projection[i + 1] ?? 0) - dy * (projection[i + 3] ?? 0);
    }
  }
  const eye = cloudEye(frame);
  return {
    eye: [eye[0], eye[1], eye[2]],
    projection,
    preExposure: frame.preExposure ?? 1,
    historyVersion: camera.historyVersion ?? 0,
  };
}

// CloudFrame in shader/src/cloud/frame.wgsl. Three matrices and 19 vec4 rows.
export class CloudFrameUniform {
  private readonly data = new Float32Array(48 + 19 * 4);
  private readonly inverse = this.data.subarray(0, 16);
  private readonly inverseScene = this.data.subarray(16, 32);
  private readonly prior = this.data.subarray(32, 48);
  private readonly scene = new Float32Array(16);
  readonly bytes = new Uint8Array(this.data.buffer);

  private row(index: number, x: number, y: number, z: number, w: number): void {
    const offset = 48 + index * 4;
    this.data[offset] = x;
    this.data[offset + 1] = y;
    this.data[offset + 2] = z;
    this.data[offset + 3] = w;
  }

  private extent(index: number, size: CloudExtent): void {
    this.row(index, size[0], size[1], 1 / size[0], 1 / size[1]);
  }

  private writeCommon(
    frame: KernelStandardPipelineFrame,
    layer: CloudKernelLayer,
    eye: Point,
    reflection: boolean,
    capture: boolean,
    controls: ReturnType<typeof cloudTraceControls>,
    preExposure: number,
  ): void {
    const policy = layer.rendering;
    const radius = layer.lighting.planetRadiusMeters ?? layer.planetRadiusMeters;
    const budget = cloudRayBudget(layer, policy, reflection);
    this.row(0, eye[0], eye[1], eye[2], controls.timeSeconds);
    this.row(1, 0, -radius, 0, radius);
    this.row(
      2,
      layer.bottomMeters,
      layer.thicknessMeters,
      layer.entryLimitMeters,
      layer.traceLimitMeters,
    );
    this.row(
      3,
      layer.startDistanceMeters,
      layer.traceLimitMode,
      Math.max(100, layer.shadowDistanceMeters),
      layer.stopTransmittance,
    );
    this.row(
      4,
      policy.sampleMinCount,
      budget.sampleCountMax,
      policy.sampleClampCount,
      1 / controls.distanceToMaxSamplesMeters,
    );
    this.row(
      5,
      budget.shadowSampleCountMax,
      controls.stepSizeOnZeroConservativeDensity,
      controls.emptySpaceSkippingVolumeDepthMeters / 64,
      policy.emptySpaceSkippingStartTracingSliceBias,
    );
    this.row(
      6,
      layer.groundAlbedo[0] ?? 0,
      layer.groundAlbedo[1] ?? 0,
      layer.groundAlbedo[2] ?? 0,
      1 - layer.skyLightCloudBottomOcclusion,
    );
    this.row(
      16,
      +policy.enableAtmosphericLightsSampling,
      +policy.enableDistantSkyLightSampling,
      +policy.enableLocalLightsSampling,
      +policy.sampleAtmosphericLightShadowmap,
    );
    this.row(
      17,
      +policy.enableAerialPerspectiveSampling,
      +controls.applyFogLate,
      +policy.applyFogOnAllPixel,
      +(!capture && layer.holdout),
    );
    this.row(
      18,
      preExposure,
      1 / preExposure,
      +policy.emptySpaceSkippingSampleCorners,
      frame.camera.near ?? 0,
    );
  }

  /** Shadow maps and cubemap probes use the same shell and material in absolute space. */
  auxiliary(
    frame: KernelStandardPipelineFrame,
    layer: CloudKernelLayer,
    view: 'shadow' | 'capture',
    position?: Point,
  ): void {
    this.data.fill(0);
    const capture = view === 'capture';
    this.writeCommon(
      frame,
      layer,
      position ?? cloudEye(frame),
      capture,
      true,
      cloudTraceControls(layer.rendering, undefined, false, frame.elapsedSeconds),
      capture ? 1 / 256 : (frame.preExposure ?? 1),
    );
    this.row(11, -1, 0, +!capture, +capture);
  }

  write(
    frame: KernelStandardPipelineFrame,
    layer: CloudKernelLayer,
    state: CloudFrameState,
    controls = cloudTraceControls(
      layer.rendering,
      state.layout,
      state.emptySpace,
      frame.elapsedSeconds,
    ),
  ): boolean {
    const { camera, previous, previousSize, layout, offset } = state;
    const { projection, eye, preExposure } = camera;
    const { mode, trace, scene, reconstruct } = layout;
    const policy = layer.rendering;
    const reflection = frame.camera.skipTemporal === true;
    const direct = mode === 'direct';
    const [x, y, z] = frame.camera.position;
    translatedProjection(frame.camera.viewProj, x, y, z, this.scene);
    kernelMat4Invert(this.scene, this.inverseScene);
    if (direct) this.inverse.set(this.inverseScene);
    else kernelMat4Invert(projection, this.inverse);
    if (previous) {
      translatedProjection(
        previous.projection,
        eye[0] - previous.eye[0],
        eye[1] - previous.eye[1],
        eye[2] - previous.eye[2],
        this.prior,
      );
    } else {
      this.prior.set(projection);
    }

    this.writeCommon(frame, layer, eye, reflection, false, controls, preExposure);
    this.extent(7, scene);
    this.extent(8, trace);
    this.extent(9, reconstruct ?? trace);
    this.row(10, offset[0], offset[1], layout.traceFactor, layout.fullFactor);
    this.row(
      11,
      direct ? -1 : mode,
      layout.upsamplingMode ?? 0,
      +isStandardCameraOrtho(frame.camera),
      +reflection,
    );

    // VolumetricRenderTarget.cpp:688-695 uses the *reconstruction* downsample
    // factor for the projection center, including the 4x4 pattern in mode 2.
    const center = mode === 0 ? 1 : 0.5;
    this.row(
      12,
      reconstruct ? (offset[0] + 0.5 - center) / reconstruct[0] : 0,
      reconstruct ? (offset[1] + 0.5 - center) / reconstruct[1] : 0,
      state.noiseFrame & 7,
      +(layer.blueNoise !== undefined),
    );
    this.row(
      13,
      +!!previous,
      previous ? preExposure / previous.preExposure : 1,
      previousSize?.[0] ?? 1,
      previousSize?.[1] ?? 1,
    );
    this.row(
      14,
      policy.minimumDistanceToEnableReprojectionMeters * 0.001,
      policy.minimumDistanceToDisableDisocclusionMeters * 0.001,
      +policy.reprojectionBoxConstraint,
      +state.forward,
    );
    const divisor = mode === 0 || mode === 1 ? 2 : 1;
    this.row(15, controls.scale / divisor, controls.scale * divisor, 0, 0);
    return this.data.every(Number.isFinite);
  }
}
