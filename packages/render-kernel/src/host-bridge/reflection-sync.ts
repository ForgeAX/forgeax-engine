// Automatic ECS `PlanarReflection`, `CubeCamera`, and `ReflectionProbe` runtime capture
// synchronization onto `KernelRenderHost` + inline Group 2 bindings / `PlanarReflectionKernelFeature`.
//
// - PlanarReflection: computes exact Reverse-Z/Forward-Z [0, 1] reflected camera + Lengyel
//   oblique near-plane clip, renders the mirrored scene into a host-owned linear HDR 2D target
//   with current-frame lights/shadows on the configured frame cadence, generates raster mip
//   chains, and binds inline Group 2 slots 26..27 (`t_planar_reflection` + `u_planar_reflection`).
// - CubeCamera & ReflectionProbe: allocates persistent `rgba16float` 6-layer cubemaps, captures
//   faces with `tonemap: 'none'` directly into each cubemap layer (zero CPU readback), and runs
//   100% GPU raster progressive 512-sample GGX VNDF PMREM (`ibl-prefilter.wgsl` + `ibl-pmrem.wgsl`)
//   into CubeUV atlases (`width = 3 * max(cubeSize, 112)`, `height = 4 * cubeSize`) at
//   `PMREM_FACES_PER_STEP = 2` faces per step with ping-pong `previousLevels` (WebGL2 safe).

import {
  type BufferId,
  type KernelAssetApi,
  type KernelError,
  type KernelOwnedAssetApi,
  type KernelReadbackResult,
  type KernelStandardCameraInput,
  type KernelStandardFogInput,
  type KernelStandardLightInput,
  type KernelStandardSkyboxInput,
  type KernelStandardSkylightInput,
  kernelMat4Invert,
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Perspective,
  type PlanarReflectionKernelFeatureHandle,
  type PlanarReflectionKernelFeatureOptions,
  type RenderKernelExecutionTarget,
  type Result,
  TEXTURE_FORMAT_RGBA8_UNORM,
  TEXTURE_FORMAT_RGBA16_FLOAT,
  type TextureId,
} from '../core-index.js';
import {
  CUBE_CAMERA_FACE_ORDER,
  type CubeCameraFace,
  extractClippingPlanes,
  REFLECTION_PROBE_UPDATE_ON_CHANGE,
} from './contracts/camera-and-components.js';
import {
  GPU_TEXTURE_USAGE_COPY_DST,
  GPU_TEXTURE_USAGE_COPY_SRC,
  GPU_TEXTURE_USAGE_RENDER_ATTACHMENT,
  GPU_TEXTURE_USAGE_TEXTURE_BINDING,
} from './contracts/gpu-texture-usage.js';
import type { EcsEnvFrameBinding } from './env-sync.js';
import {
  createKernelPmremJobState,
  type KernelPmremJobState,
  KernelPmremPrefilterRunner,
  pmremExtent,
} from './pmrem.js';
import { buildReflectionProbeTable, type ReflectionProbeTable } from './reflection/gpu-table.js';
import type { PmremArrayPoolInspection } from './reflection/pmrem-array.js';
import { DEFAULT_REFLECTION_PROBE_LIMITS } from './reflection/projection.js';
import {
  type ActiveSceneReflectionProbe,
  ReflectionProbeRecordOwner,
} from './reflection/record-owner.js';
import { writeKernelPoseMatrixAt as writePoseMatrixAt } from './scene-helpers.js';

const CUBE_CAMERA_UPDATE_ON_DEMAND = 1;
const CUBE_CAMERA_UPDATE_CONTINUOUS = 2;
const REFLECTION_PROBE_UPDATE_CONTINUOUS = 2;
const GPU_BUFFER_USAGE_COPY_DST = 0x0008;
const GPU_BUFFER_USAGE_UNIFORM = 0x0040;

interface ReflCompToken<T = unknown> {
  readonly name: string;
  readonly __reflRowType?: T;
}
interface ReflCameraRow {
  readonly aspect: number;
  readonly fov: number;
  readonly near: number;
  readonly far: number;
}
interface ReflPlanarRow {
  readonly target: number;
  readonly normal: readonly [number, number, number] | Float32Array;
  readonly distance: number;
  readonly clipBias: number;
  readonly captureCullMask: number;
  readonly captureExtraFovDegrees: number;
  readonly resolutionScale: number;
  readonly generateMipmaps: boolean;
  readonly updateIntervalFrames: number;
  readonly requestVersion: number;
  readonly distortion: number;
  readonly prefilterRoughness?: number | undefined;
  readonly prefilterRoughnessDistance?: number | undefined;
  readonly distanceFadeStartM: number;
  readonly distanceFadeEndM: number;
  readonly angleFadeStartDegrees: number;
  readonly angleFadeEndDegrees: number;
}
interface ReflCubeCameraRow {
  readonly target: number;
  readonly near: number;
  readonly far: number;
  readonly faceBudget: number;
  readonly updateIntent: number;
  readonly requestVersion: number;
}
interface ReflProbeRow {
  readonly resolution: number;
  readonly halfExtents: ArrayLike<number>;
  readonly priority: number;
  readonly intensity: number;
  readonly boxProjection: boolean;
  readonly updateIntent: number;
  readonly invalidationVersion: number;
}
export interface ReflectionComponentTokens {
  readonly Camera: ReflCompToken<ReflCameraRow>;
  readonly PlanarReflection: ReflCompToken<ReflPlanarRow>;
  readonly CubeCamera: ReflCompToken<ReflCubeCameraRow>;
  readonly ReflectionProbe: ReflCompToken<ReflProbeRow>;
  readonly Transform: ReflCompToken<{
    readonly pos: ArrayLike<number>;
    readonly quat: ArrayLike<number>;
    readonly scale: ArrayLike<number>;
  }>;
  readonly GlobalTransform: ReflCompToken<{
    readonly world?: ArrayLike<number> | Float32Array;
  }>;
  readonly ClippingPlanes: ReflCompToken<Parameters<typeof extractClippingPlanes>[0]>;
}

type World = {
  query(spec: unknown): {
    readonly ok: boolean;
    readonly value: {
      forEach(fn: (row: { readonly entity: number; get<T>(c: ReflCompToken<T>): T }) => void): void;
    };
  };
};

const GPU_TEX_USAGE_PLANAR_CAPTURE =
  GPU_TEXTURE_USAGE_RENDER_ATTACHMENT |
  GPU_TEXTURE_USAGE_TEXTURE_BINDING |
  GPU_TEXTURE_USAGE_COPY_DST |
  GPU_TEXTURE_USAGE_COPY_SRC;
/** Persistent 6-layer HDR cubemap usage: `RENDER_ATTACHMENT | TEXTURE_BINDING | COPY_SRC`. */
const GPU_TEX_USAGE_CUBE_CAPTURE =
  GPU_TEXTURE_USAGE_RENDER_ATTACHMENT |
  GPU_TEXTURE_USAGE_TEXTURE_BINDING |
  GPU_TEXTURE_USAGE_COPY_SRC;
const GPU_TEX_USAGE_PMREM_ATLAS =
  GPU_TEXTURE_USAGE_RENDER_ATTACHMENT |
  GPU_TEXTURE_USAGE_TEXTURE_BINDING |
  GPU_TEXTURE_USAGE_COPY_SRC |
  GPU_TEXTURE_USAGE_COPY_DST;
const GPU_TEX_USAGE_PMREM_PREVIOUS = GPU_TEXTURE_USAGE_TEXTURE_BINDING | GPU_TEXTURE_USAGE_COPY_DST;
const MAX_PROBE_FACE_SIZE = DEFAULT_REFLECTION_PROBE_LIMITS.maxResolution;
const DEFAULT_CUBE_FACE_SIZE = 64;

function translateReflectionPlane(
  plane: readonly [number, number, number, number],
  pvt: readonly [number, number, number] | undefined,
): readonly [number, number, number, number] {
  if (pvt === undefined) return plane;
  return [
    plane[0],
    plane[1],
    plane[2],
    plane[3] - (plane[0] * pvt[0] + plane[1] * pvt[1] + plane[2] * pvt[2]),
  ];
}

function applyPreViewToWorldMatrix(
  worldMat: Float32Array,
  pvt: readonly [number, number, number] | undefined,
): void {
  if (pvt === undefined) return;
  worldMat[12] = (worldMat[12] ?? 0) + pvt[0];
  worldMat[13] = (worldMat[13] ?? 0) + pvt[1];
  worldMat[14] = (worldMat[14] ?? 0) + pvt[2];
}

function translatePointByPreView(
  pos: readonly [number, number, number],
  pvt: readonly [number, number, number] | undefined,
): readonly [number, number, number] {
  if (pvt === undefined) return [pos[0], pos[1], pos[2]];
  return [pos[0] + pvt[0], pos[1] + pvt[1], pos[2] + pvt[2]];
}

function propagateTransmissionCameraFields(
  source: KernelStandardCameraInput,
): Pick<
  KernelStandardCameraInput,
  | 'hasTransmission'
  | 'hasRoughTransmission'
  | 'transparentQueueCount'
  | 'transmissionPreEnd'
  | 'transmissionBackEnd'
> {
  if (source.hasTransmission !== true) return {};
  return {
    hasTransmission: true,
    ...(source.hasRoughTransmission === undefined
      ? {}
      : { hasRoughTransmission: source.hasRoughTransmission }),
    ...(source.transparentQueueCount === undefined
      ? {}
      : { transparentQueueCount: source.transparentQueueCount }),
    ...(source.transmissionPreEnd === undefined
      ? {}
      : { transmissionPreEnd: source.transmissionPreEnd }),
    ...(source.transmissionBackEnd === undefined
      ? {}
      : { transmissionBackEnd: source.transmissionBackEnd }),
  };
}

function buildCubeFaceCaptureCamera(
  kind: CubeCaptureEntry['kind'],
  sourceCamera: KernelStandardCameraInput,
  faceView: {
    readonly viewProj: Float32Array;
    readonly view: Float32Array;
    readonly projection: Float32Array;
  },
  cubePos: readonly [number, number, number],
  pvt: readonly [number, number, number] | undefined,
  clearColor: KernelStandardCameraInput['clearColor'],
): KernelStandardCameraInput {
  return {
    viewProj: faceView.viewProj,
    view: faceView.view,
    proj: faceView.projection,
    position: cubePos,
    ...(pvt === undefined ? {} : { preViewTranslation: pvt }),
    clearColor,
    exposure: 1,
    tonemap: 'none',
    fxaa: false,
    ...(kind === 'reflection-probe'
      ? { skipTransparent: true }
      : propagateTransmissionCameraFields(sourceCamera)),
  };
}

/** Byte size of `PlanarReflectionUniform` (`mat4x4` 64B + 3 * `vec4` 48B = 112B). */
export const PLANAR_REFLECTION_UNIFORM_BYTES = 112;

export interface ForwardZPlanarViewInput {
  readonly world: Float32Array;
  readonly projection: Float32Array;
  readonly plane: readonly [number, number, number, number];
  readonly clipBias: number;
  readonly extraFovDegrees?: number | undefined;
}

export interface ForwardZPlanarView {
  readonly position: readonly [number, number, number];
  readonly view: Float32Array;
  readonly projection: Float32Array;
  readonly viewProj: Float32Array;
  readonly planeNormal: readonly [number, number, number];
  readonly planeDistance: number;
}

export interface ForwardZCubeFaceView {
  readonly faceIndex: number;
  readonly face: CubeCameraFace;
  readonly view: Float32Array;
  readonly projection: Float32Array;
  readonly viewProj: Float32Array;
}

export interface ReflectionCaptureFrameContext {
  readonly comps: ReflectionComponentTokens;
  readonly width: number;
  readonly height: number;
  readonly camera: KernelStandardCameraInput;
  readonly cameraEntity?: number | undefined;
  readonly activeCameraEntity?: number | undefined;
  readonly activeViewEntity?: number | undefined;
  readonly lights: readonly KernelStandardLightInput[];
  readonly skylight?: KernelStandardSkylightInput | undefined;
  readonly fog?: KernelStandardFogInput | undefined;
  readonly skybox?: KernelStandardSkyboxInput | undefined;
  readonly envBinding: EcsEnvFrameBinding;
  readonly frameNumber: number;
  readonly shadowCastersRevision?: number | undefined;
  readonly immediatePmrem?: boolean | undefined;
  readonly deferGpuProbeCapture?: boolean | undefined;
  readonly deltaSeconds?: number | undefined;
  readonly elapsedSeconds?: number | undefined;
}

export interface ResolvedReflectionRenderTarget {
  readonly textureId: TextureId;
  readonly width: number;
  readonly height: number;
  readonly format: GPUTextureFormat;
}

export interface ReflectionHostAdapter {
  readonly hdrFormat: GPUTextureFormat;
  readonly outputFormat?: GPUTextureFormat | undefined;
  readonly kernel?: RenderKernelExecutionTarget | undefined;
  readonly getIblPmremWgsl?: (() => string | undefined) | undefined;
  /** When `true`, inline Group 2 slots 26..27 handle planar shading (retires HDR copy overlay). */
  readonly inlinePlanarReflection?: boolean | undefined;
  setScenePlanarReflection?(reflectionTexId: TextureId | 0, uniformBufId: BufferId | 0): void;
  resolveRenderTarget?(
    world: World,
    sharedRefId: number,
  ): ResolvedReflectionRenderTarget | undefined;
  enablePlanarReflection(
    options?: PlanarReflectionKernelFeatureOptions,
  ): Result<PlanarReflectionKernelFeatureHandle, KernelError>;
  setFeatureEnabled(name: string, enabled: boolean): boolean;
  snapshotAtmosphere?(): unknown;
  pushAtmosphereOverride?(snapshot: unknown): void;
  popAtmosphereOverride?(): void;
  renderCaptureView(input: {
    readonly width: number;
    readonly height: number;
    readonly camera: KernelStandardCameraInput;
    readonly lights: readonly KernelStandardLightInput[];
    readonly skylight?: KernelStandardSkylightInput | undefined;
    readonly fog?: KernelStandardFogInput | undefined;
    readonly skybox?: KernelStandardSkyboxInput | undefined;
    readonly envBinding: EcsEnvFrameBinding;
    readonly outputTextureId?: TextureId | undefined;
    readonly outputTextureFormats?: readonly GPUTextureFormat[] | undefined;
    readonly outputColorLayer?: number | undefined;
    readonly postMipGenTextureIds?: readonly TextureId[] | undefined;
    readonly postPrefilterMipGens?:
      | readonly {
          readonly textureId: TextureId;
          readonly mipLevelCount: number;
          readonly format?: GPUTextureFormat | undefined;
        }[]
      | undefined;
    readonly shadowCastersRevision?: number | undefined;
    readonly readbackTicketId?: number | undefined;
    readonly deltaSeconds?: number | undefined;
    readonly elapsedSeconds?: number | undefined;
  }): Result<unknown, KernelError>;
  /** @deprecated CubeCamera uses 100% GPU raster PMREM with zero CPU readback. */
  readbackTicket?(ticketId: number): Promise<Result<KernelReadbackResult, KernelError>>;
}

export interface ActivePlanarReflectionBinding {
  readonly textureId: TextureId;
  readonly uniformBufferId?: BufferId | undefined;
  readonly viewProjection: Float32Array;
  readonly plane: readonly [number, number, number, number];
  readonly capture: readonly [number, number, number, number];
  readonly receiverFade: readonly [number, number, number, number];
}

export interface ReflectionSyncStatus {
  readonly planarActive: boolean;
  readonly planarCaptureCount: number;
  readonly planarCapturedFacesThisFrame: number;
  readonly planarWidth: number;
  readonly planarHeight: number;
  readonly planarTextureId: TextureId | undefined;
  readonly planarUniformBufferId?: BufferId | undefined;
  readonly cubeCaptures: readonly {
    readonly entity: number;
    readonly kind: 'cube-camera' | 'reflection-probe';
    readonly faceSize: number;
    readonly capturedFaceMask: number;
    readonly completedGeneration: number;
    readonly textureId: TextureId | undefined;
    readonly rawCubeTextureId?: TextureId | undefined;
    readonly pmremAtlasWidth?: number | undefined;
    readonly pmremAtlasHeight?: number | undefined;
    readonly pmremArrayLayer?: number | undefined;
    readonly boxProjection?: boolean | undefined;
  }[];
  readonly activeProbeTextureId: TextureId | undefined;
  readonly activeProbeCount: number;
  readonly pmremArrays?: PmremArrayPoolInspection | undefined;
  readonly probeTable: ReflectionProbeTable;
}

const CUBE_FACE_BASES: readonly {
  readonly dir: readonly [number, number, number];
  readonly up: readonly [number, number, number];
}[] = [
  { dir: [1, 0, 0], up: [0, 1, 0] },
  { dir: [-1, 0, 0], up: [0, 1, 0] },
  { dir: [0, 1, 0], up: [0, 0, -1] },
  { dir: [0, -1, 0], up: [0, 0, 1] },
  { dir: [0, 0, 1], up: [0, 1, 0] },
  { dir: [0, 0, -1], up: [0, 1, 0] },
];

/**
 * Packs an `ActivePlanarReflectionBinding` into the 28-float (112-byte) `PlanarReflectionUniform`
 * matching `packages/shader/src/planar-reflection.wgsl` and Rust `PLANAR_REFLECTION_UNIFORM_BYTES`.
 */
export function packPlanarReflectionUniform(
  binding: ActivePlanarReflectionBinding | undefined,
  outF32: Float32Array = new Float32Array(PLANAR_REFLECTION_UNIFORM_BYTES / 4),
): Float32Array {
  outF32.fill(0);
  if (binding === undefined) return outF32;
  outF32.set(binding.viewProjection, 0);
  outF32[16] = binding.plane[0];
  outF32[17] = binding.plane[1];
  outF32[18] = binding.plane[2];
  outF32[19] = binding.plane[3];
  outF32[20] = binding.capture[0];
  outF32[21] = binding.capture[1];
  outF32[22] = binding.capture[2];
  outF32[23] = binding.capture[3];
  outF32[24] = binding.receiverFade[0];
  outF32[25] = binding.receiverFade[1];
  outF32[26] = binding.receiverFade[2];
  outF32[27] = binding.receiverFade[3];
  return outF32;
}

function widenPerspectiveProjection(source: Float32Array, extraFovDegrees: number): Float32Array {
  const proj = new Float32Array(source);
  if (!(extraFovDegrees > 0 && extraFovDegrees < 90) || proj[11] === 0) return proj;
  const p5 = proj[5] ?? 1;
  if (Math.abs(p5) < 1e-6) return proj;
  const tanHalf = 1 / p5;
  const halfFov = Math.atan(tanHalf);
  const widened = Math.min(halfFov + (extraFovDegrees * Math.PI) / 180, Math.PI * 0.495);
  const scale = tanHalf / Math.tan(widened);
  proj[0] = (proj[0] ?? 0) * scale;
  proj[5] = p5 * scale;
  proj[8] = (proj[8] ?? 0) * scale;
  proj[9] = (proj[9] ?? 0) * scale;
  return proj;
}

function reflectVec3(
  vx: number,
  vy: number,
  vz: number,
  nx: number,
  ny: number,
  nz: number,
): readonly [number, number, number] {
  const dot = nx * vx + ny * vy + nz * vz;
  return [vx - 2 * dot * nx, vy - 2 * dot * ny, vz - 2 * dot * nz];
}

/**
 * Computes a Forward-Z / Reverse-Z [0, 1] reflected camera view with standard perspective
 * projection matching `KernelStandardSceneRenderer`'s right-handed WebGPU [0, 1] NDC convention.
 *
 * Aligns with UE 5.9 `PlanarReflectionRendering.cpp:506-581`: reflection geometry below the mirror
 * plane is clipped via `captureCam.clippingPlane` (`View->GlobalClippingPlane`), keeping the
 * projection matrix free of oblique near-plane distortion so `inverseViewProj` ray reconstruction
 * in `SkyAtmosphere` and `VolumetricCloudLayer` remains physically exact.
 */
export function buildForwardZPlanarReflectionView(
  input: ForwardZPlanarViewInput,
): ForwardZPlanarView | undefined {
  const [px, py, pz, pd] = input.plane;
  const nLen = Math.hypot(px, py, pz);
  if (!Number.isFinite(nLen) || nLen < 1e-8 || !Number.isFinite(pd)) return undefined;
  const nx = px / nLen;
  const ny = py / nLen;
  const nz = pz / nLen;
  const d = pd / nLen;

  const w = input.world;
  const eyeX = Number(w[12]);
  const eyeY = Number(w[13]);
  const eyeZ = Number(w[14]);
  const signedDist = nx * eyeX + ny * eyeY + nz * eyeZ + d;
  if (signedDist <= 1e-6) return undefined;

  const reflPos: readonly [number, number, number] = [
    eyeX - 2 * signedDist * nx,
    eyeY - 2 * signedDist * ny,
    eyeZ - 2 * signedDist * nz,
  ];
  const rFwd = reflectVec3(-Number(w[8]), -Number(w[9]), -Number(w[10]), nx, ny, nz);
  const rUp = reflectVec3(Number(w[4]), Number(w[5]), Number(w[6]), nx, ny, nz);

  const view = kernelMat4LookAt(
    reflPos,
    [reflPos[0] + rFwd[0], reflPos[1] + rFwd[1], reflPos[2] + rFwd[2]],
    rUp,
    new Float32Array(16),
  );
  const projection = widenPerspectiveProjection(input.projection, input.extraFovDegrees ?? 0);
  const viewProj = kernelMat4Multiply(projection, view, new Float32Array(16));
  return {
    position: reflPos,
    view,
    projection,
    viewProj,
    planeNormal: [nx, ny, nz],
    planeDistance: d,
  };
}

/**
 * Strips aerial-perspective distance scaling and the analytic solar disk for reflection probe
 * atmosphere overrides (UE 5.9 `bRenderSunDisk = false` during reflection capture, matching
 * Skylight IBL capture in `atmosphere-sky-feature.ts` so PMREM mips never double-count the sun).
 */
export function withoutProbeAerialPerspective(snapshot: unknown): unknown {
  if (snapshot === null || typeof snapshot !== 'object') return snapshot;
  const record = snapshot as {
    readonly params?: Record<string, unknown> | undefined;
    readonly aerial?: unknown;
  };
  return {
    ...record,
    params:
      record.params === undefined
        ? { aerialPerspectiveDistanceScale: 0, sunAngularRadius: 0 }
        : { ...record.params, aerialPerspectiveDistanceScale: 0, sunAngularRadius: 0 },
    aerial: undefined,
  };
}

function resolveProbeCaptureEnvBinding(
  kind: CubeCaptureEntry['kind'],
  envBinding: EcsEnvFrameBinding,
): EcsEnvFrameBinding {
  if (
    kind !== 'reflection-probe' ||
    envBinding.backgroundCubeTextureId !== undefined ||
    envBinding.envCubeTextureId === undefined ||
    (envBinding.envCubeIntensity ?? 1) <= 0
  ) {
    return envBinding;
  }
  const er = envBinding.envCubeRotation;
  const [qx, qy, qz, qw] =
    er !== undefined && er.length >= 4 ? [er[0], er[1], er[2], er[3]] : [0, 0, 0, 1];
  return {
    ...envBinding,
    backgroundCubeTextureId: envBinding.envCubeTextureId,
    backgroundCubeMipCount: envBinding.envCubeMipCount,
    backgroundCubePrefiltered: envBinding.envCubePrefiltered,
    backgroundRotationRows: [
      1 - 2 * (qy * qy + qz * qz),
      2 * (qx * qy + qz * qw),
      2 * (qx * qz - qy * qw),
      2 * (qx * qy - qz * qw),
      1 - 2 * (qx * qx + qz * qz),
      2 * (qy * qz + qx * qw),
      2 * (qx * qz + qy * qw),
      2 * (qy * qz - qx * qw),
      1 - 2 * (qx * qx + qy * qy),
    ],
  };
}

/** Builds the 6 Forward-Z / Reverse-Z [0, 1] cubemap face camera matrices (+X, -X, +Y, -Y, +Z, -Z). */
export function buildForwardZCubeFaceViews(
  position: readonly [number, number, number],
  near: number,
  far: number,
): readonly ForwardZCubeFaceView[] {
  const safeNear = Number.isFinite(near) && near > 0 ? near : 0.1;
  const safeFar = Number.isFinite(far) && far > safeNear ? far : safeNear + 100;
  const projTemplate = kernelMat4Perspective(
    Math.PI * 0.5,
    1,
    safeNear,
    safeFar,
    new Float32Array(16),
  );
  const views: ForwardZCubeFaceView[] = [];
  for (let i = 0; i < 6; i++) {
    const basis = CUBE_FACE_BASES[i];
    const face = CUBE_CAMERA_FACE_ORDER[i];
    if (basis === undefined || face === undefined) continue;
    const target: readonly [number, number, number] = [
      position[0] + basis.dir[0],
      position[1] + basis.dir[1],
      position[2] + basis.dir[2],
    ];
    const view = kernelMat4LookAt(position, target, basis.up, new Float32Array(16));
    const projection = i === 0 ? projTemplate : new Float32Array(projTemplate);
    const viewProj = kernelMat4Multiply(projection, view, new Float32Array(16));
    views.push({ faceIndex: i, face, view, projection, viewProj });
  }
  return views;
}

function unprojectNdcCornerToPlaneSide(
  invVp: Float32Array,
  xi: number,
  yi: number,
  zi: number,
  nx: number,
  ny: number,
  nz: number,
  d: number,
): boolean {
  const wx =
    Number(invVp[0]) * xi + Number(invVp[4]) * yi + Number(invVp[8]) * zi + Number(invVp[12]);
  const wy =
    Number(invVp[1]) * xi + Number(invVp[5]) * yi + Number(invVp[9]) * zi + Number(invVp[13]);
  const wz =
    Number(invVp[2]) * xi + Number(invVp[6]) * yi + Number(invVp[10]) * zi + Number(invVp[14]);
  const ww =
    Number(invVp[3]) * xi + Number(invVp[7]) * yi + Number(invVp[11]) * zi + Number(invVp[15]);
  if (!Number.isFinite(ww) || Math.abs(ww) <= 1e-6) return true;
  const invW = 1 / ww;
  return nx * wx * invW + ny * wy * invW + nz * wz * invW + d <= 1e-4;
}

function isPlaneVisibleInCameraFrustum(
  camWorld: Float32Array,
  projection: Float32Array,
  nx: number,
  ny: number,
  nz: number,
  d: number,
): boolean {
  const camView = kernelMat4Invert(camWorld, new Float32Array(16));
  const vp = kernelMat4Multiply(projection, camView, new Float32Array(16));
  const invVp = kernelMat4Invert(vp, new Float32Array(16));
  for (let zi = 0; zi <= 1; zi++) {
    for (let yi = -1; yi <= 1; yi += 2) {
      for (let xi = -1; xi <= 1; xi += 2) {
        if (unprojectNdcCornerToPlaneSide(invVp, xi, yi, zi, nx, ny, nz, d)) return true;
      }
    }
  }
  return false;
}

function finalizeCompletedCubeCapture(
  entry: CubeCaptureEntry,
  textureId: TextureId,
  hasCallerTarget: boolean,
  headlessNoKernel: boolean,
): void {
  entry.pinned = undefined;
  if (
    (hasCallerTarget && entry.kind === 'cube-camera') ||
    (entry.kind === 'reflection-probe' && headlessNoKernel)
  ) {
    entry.cubemapTextureId = textureId;
    entry.completedGeneration += 1;
  } else {
    entry.needsPmremFilter = true;
    entry.pmremJobState = undefined;
  }
}

function cloneEnvBinding(envBinding: EcsEnvFrameBinding): EcsEnvFrameBinding {
  return {
    ...envBinding,
    ...(envBinding.envCubeRotation === undefined
      ? {}
      : {
          envCubeRotation: [
            envBinding.envCubeRotation[0],
            envBinding.envCubeRotation[1],
            envBinding.envCubeRotation[2],
            envBinding.envCubeRotation[3],
          ] as const,
        }),
    ...(envBinding.envSkySh === undefined
      ? {}
      : { envSkySh: new Float32Array(envBinding.envSkySh) }),
    ...(envBinding.backgroundRotationRows === undefined
      ? {}
      : {
          backgroundRotationRows: [
            envBinding.backgroundRotationRows[0],
            envBinding.backgroundRotationRows[1],
            envBinding.backgroundRotationRows[2],
            envBinding.backgroundRotationRows[3],
            envBinding.backgroundRotationRows[4],
            envBinding.backgroundRotationRows[5],
            envBinding.backgroundRotationRows[6],
            envBinding.backgroundRotationRows[7],
            envBinding.backgroundRotationRows[8],
          ] as const,
        }),
  };
}

function matchesAnyTextureId(
  id: TextureId | undefined,
  ex0: TextureId,
  ex1: TextureId | undefined,
  ex2: TextureId | undefined,
  ex3: TextureId | undefined,
): boolean {
  return id !== undefined && (id === ex0 || id === ex1 || id === ex2 || id === ex3);
}

/**
 * Strips any texture binding that aliases the cube/probe capture target itself to avoid WebGPU
 * read-write hazards, while returning the original binding unchanged on the common non-aliasing path.
 */
export function stripSelfAliasingEnvBinding(
  envBinding: EcsEnvFrameBinding,
  ex0: TextureId,
  ex1?: TextureId | undefined,
  ex2?: TextureId | undefined,
  ex3?: TextureId | undefined,
): EcsEnvFrameBinding {
  const dropEnvCube = matchesAnyTextureId(envBinding.envCubeTextureId, ex0, ex1, ex2, ex3);
  const dropPrefilter2d = matchesAnyTextureId(
    envBinding.envPrefilter2dTextureId,
    ex0,
    ex1,
    ex2,
    ex3,
  );
  const dropBackgroundCube = matchesAnyTextureId(
    envBinding.backgroundCubeTextureId,
    ex0,
    ex1,
    ex2,
    ex3,
  );
  if (!dropEnvCube && !dropPrefilter2d && !dropBackgroundCube) return envBinding;
  const out: Record<string, unknown> = { ...envBinding };
  if (dropEnvCube) {
    delete out.envCubeTextureId;
    delete out.envCubeIntensity;
    delete out.envCubeMipCount;
    delete out.envCubePrefiltered;
    delete out.envCubeYInverted;
    delete out.envCubeRotation;
  }
  if (dropPrefilter2d) delete out.envPrefilter2dTextureId;
  if (dropBackgroundCube) {
    delete out.backgroundCubeTextureId;
    delete out.backgroundCubeMipCount;
    delete out.backgroundCubePrefiltered;
    delete out.backgroundRotationRows;
  }
  return out as EcsEnvFrameBinding;
}

function resolveCubeCaptureEnvironment(
  entry: CubeCaptureEntry,
  host: ReflectionHostAdapter,
  ctx: ReflectionCaptureFrameContext,
) {
  if (entry.capturedFaceMask === 0 && entry.pinned === undefined) {
    entry.pinned = capturePinnedState(host, ctx);
  }
  const pinned = entry.pinned;
  return {
    pinned,
    captureLights: pinned?.lights ?? ctx.lights,
    captureSkylight: pinned !== undefined ? pinned.skylight : ctx.skylight,
    captureFog: pinned !== undefined ? pinned.fog : ctx.fog,
    captureSkybox: pinned !== undefined ? pinned.skybox : ctx.skybox,
    captureEnvBinding: pinned?.envBinding ?? ctx.envBinding,
  };
}

function buildActivePlanarBinding(
  pr: {
    readonly distortion: number;
    readonly prefilterRoughness?: number | undefined;
    readonly prefilterRoughnessDistance?: number | undefined;
    readonly distanceFadeStartM: number;
    readonly distanceFadeEndM: number;
    readonly angleFadeStartDegrees: number;
    readonly angleFadeEndDegrees: number;
  },
  reflView: ForwardZPlanarView,
  texId: TextureId,
  mipLevelCount: number,
  uniformBufferId: BufferId | undefined,
): ActivePlanarReflectionBinding {
  const distStart = Number.isFinite(pr.distanceFadeStartM)
    ? Math.max(0, pr.distanceFadeStartM)
    : 0.6;
  const distEnd = Number.isFinite(pr.distanceFadeEndM)
    ? Math.max(distStart + 1e-4, pr.distanceFadeEndM)
    : Math.max(distStart + 1e-4, 1);
  const distScale = 1 / (distEnd - distStart);
  const distBias = -distStart * distScale;

  const deg2Rad = Math.PI / 180;
  const angleStart = Number.isFinite(pr.angleFadeStartDegrees) ? pr.angleFadeStartDegrees : 20;
  const angleEnd = Number.isFinite(pr.angleFadeEndDegrees)
    ? Math.max(angleStart + 0.1, pr.angleFadeEndDegrees)
    : Math.max(angleStart + 0.1, 30);
  const cosStart = Math.cos(angleStart * deg2Rad);
  const cosEnd = Math.cos(angleEnd * deg2Rad);
  const angleScale = 1 / Math.max(cosStart - cosEnd, 1e-4);
  const angleBias = -cosEnd * angleScale;

  return {
    textureId: texId,
    ...(uniformBufferId === undefined ? {} : { uniformBufferId }),
    viewProjection: new Float32Array(reflView.viewProj),
    plane: [
      reflView.planeNormal[0],
      reflView.planeNormal[1],
      reflView.planeNormal[2],
      reflView.planeDistance,
    ],
    capture: [1, Number.isFinite(pr.distortion) ? Math.max(0, pr.distortion) : 0, mipLevelCount, 0],
    receiverFade: [distScale, distBias, angleScale, angleBias],
  };
}

interface ExplicitPlanarTargetState {
  textureId: TextureId;
  width: number;
  height: number;
  lastCaptureFrame: number;
  lastRequestVersion: number;
  lastClipSig: string;
  lastViewHistoryKey: string | undefined;
  lastHistoryVersion: number | undefined;
  wasVisible: boolean;
}

interface PlanarTargetState {
  textureId: TextureId | undefined;
  width: number;
  height: number;
  mipLevelCount: number;
  lastCaptureFrame: number;
  lastRequestVersion: number;
  lastViewHistoryKey: string | undefined;
  lastHistoryVersion: number | undefined;
  captureCount: number;
  active: boolean;
}

interface PinnedCubeCaptureState {
  readonly lights: readonly KernelStandardLightInput[];
  readonly skylight?: KernelStandardSkylightInput | undefined;
  readonly fog?: KernelStandardFogInput | undefined;
  readonly skybox?: KernelStandardSkyboxInput | undefined;
  readonly envBinding: EcsEnvFrameBinding;
  readonly atmosphereSnapshot?: unknown;
}

interface CubeCaptureEntry {
  readonly entity: number;
  readonly kind: 'cube-camera' | 'reflection-probe';
  faceSize: number;
  readonly position: [number, number, number];
  readonly halfExtents: [number, number, number];
  priority: number;
  intensity: number;
  boxProjection: boolean;
  lastVersion: number;
  pendingMask: number;
  capturedFaceMask: number;
  nextFaceCursor: number;
  completedGeneration: number;
  needsPmremFilter: boolean;
  pmremArrayLayer: number | undefined;
  rawCubeTextureId: TextureId | undefined;
  pmremAtlasTextureId: TextureId | undefined;
  pmremPreviousLevelsTextureId: TextureId | undefined;
  pmremJobState: KernelPmremJobState | undefined;
  cubemapTextureId: TextureId | undefined;
  pinned: PinnedCubeCaptureState | undefined;
}

function clampCubeResolution(raw: number): number {
  const base = Number.isFinite(raw) && raw > 0 ? Math.round(raw) : DEFAULT_CUBE_FACE_SIZE;
  const clamped = Math.max(16, Math.min(MAX_PROBE_FACE_SIZE, base));
  let p = 16;
  while (p * 2 <= clamped) p *= 2;
  return p;
}

function capturePinnedState(
  host: ReflectionHostAdapter,
  ctx: ReflectionCaptureFrameContext,
): PinnedCubeCaptureState {
  return {
    lights: ctx.lights.map((l) => ({
      ...l,
      color: [l.color[0], l.color[1], l.color[2]],
      ...(l.direction === undefined
        ? {}
        : { direction: [l.direction[0], l.direction[1], l.direction[2]] as const }),
      ...(l.position === undefined
        ? {}
        : { position: [l.position[0], l.position[1], l.position[2]] as const }),
    })),
    skylight:
      ctx.skylight === undefined
        ? undefined
        : {
            ...ctx.skylight,
            skyColor: [
              ctx.skylight.skyColor[0],
              ctx.skylight.skyColor[1],
              ctx.skylight.skyColor[2],
            ],
          },
    fog:
      ctx.fog === undefined
        ? undefined
        : { ...ctx.fog, color: [ctx.fog.color[0], ctx.fog.color[1], ctx.fog.color[2]] },
    skybox: ctx.skybox === undefined ? undefined : { ...ctx.skybox },
    envBinding: cloneEnvBinding(ctx.envBinding),
    atmosphereSnapshot: host.snapshotAtmosphere?.(),
  };
}

function destroyCubeEntryTextures(
  entry: CubeCaptureEntry,
  assets: KernelAssetApi & KernelOwnedAssetApi,
): void {
  const destroyed = new Set<TextureId>();
  const drop = (id: TextureId | undefined) => {
    if (id === undefined || destroyed.has(id)) return;
    destroyed.add(id);
    assets.destroyTexture(id);
  };
  drop(entry.rawCubeTextureId);
  drop(entry.pmremAtlasTextureId);
  drop(entry.pmremPreviousLevelsTextureId);
  drop(entry.cubemapTextureId);
}

/**
 * Runtime capture & synchronization manager for ECS `PlanarReflection`, `CubeCamera`, and
 * `ReflectionProbe` components on `KernelRenderHost`.
 */
export class EcsReflectionSync {
  private planarFeature: PlanarReflectionKernelFeatureHandle | undefined;
  private planarFeatureEnabled = false;
  private planarUniformBufferId: BufferId | undefined;
  private lastPlanarHost: ReflectionHostAdapter | undefined;
  private readonly planarUniformF32 = new Float32Array(PLANAR_REFLECTION_UNIFORM_BYTES / 4);
  private readonly planarUniformBytes = new Uint8Array(this.planarUniformF32.buffer);
  private readonly planar: PlanarTargetState = {
    textureId: undefined,
    width: 0,
    height: 0,
    mipLevelCount: 1,
    lastCaptureFrame: -1,
    lastRequestVersion: -1,
    lastViewHistoryKey: undefined,
    lastHistoryVersion: undefined,
    captureCount: 0,
    active: false,
  };
  private planarCapturedFacesThisFrame = 0;
  private activePlanarBinding: ActivePlanarReflectionBinding | undefined;
  private readonly planarBindingsByCamera = new Map<number, ActivePlanarReflectionBinding>();
  private readonly explicitPlanarStates = new Map<number, ExplicitPlanarTargetState>();
  private readonly cubeEntries = new Map<number, CubeCaptureEntry>();
  private cubePmremRunner: KernelPmremPrefilterRunner | undefined;
  private probeOwner: ReflectionProbeRecordOwner | undefined;
  private lastProbeTable: ReflectionProbeTable = buildReflectionProbeTable([]);
  private readonly matScratch = new Float32Array(16);
  private readonly camWorldScratch = new Float32Array(16);

  /**
   * Synchronizes `PlanarReflection`, `CubeCamera`, and `ReflectionProbe` entities on `world`,
   * executes due offscreen capture passes with current-frame lights/shadows, filters active cubes
   * & probes 100% on GPU via raster progressive PMREM (zero CPU readback), and binds active inline
   * planar reflection & probe tables.
   */
  sync(
    rawWorld: unknown,
    assets: KernelAssetApi & KernelOwnedAssetApi,
    host: ReflectionHostAdapter,
    ctx: ReflectionCaptureFrameContext,
    accumulatePlanarFaces = false,
  ): EcsEnvFrameBinding {
    const world = rawWorld as World;
    this.syncPlanarReflection(world, assets, host, ctx, accumulatePlanarFaces);
    const hasProbeBinding =
      (assets.setReflectionProbes ?? assets.sceneLighting?.setReflectionProbes) !== undefined;
    if (ctx.deferGpuProbeCapture === true && host.kernel !== undefined && hasProbeBinding) {
      // Progressive probes need several faces before the main view can sample
      // them. Give the initial main view priority over cube capture.
      this.syncCubeCameraEntities(world, assets, host, ctx, new Set());
    } else {
      this.syncCubeAndProbeEntities(world, assets, host, ctx);
    }
    return {};
  }

  syncPlanarOnly(
    rawWorld: unknown,
    assets: KernelAssetApi & KernelOwnedAssetApi,
    host: ReflectionHostAdapter,
    ctx: ReflectionCaptureFrameContext,
    accumulatePlanarFaces = true,
  ): void {
    this.syncPlanarReflection(rawWorld as World, assets, host, ctx, accumulatePlanarFaces);
  }

  resetBatchPlanarFaces(): void {
    this.planarCapturedFacesThisFrame = 0;
  }

  private ensurePlanarUniformBuffer(
    assets: KernelAssetApi & KernelOwnedAssetApi,
  ): BufferId | undefined {
    if (this.planarUniformBufferId !== undefined) return this.planarUniformBufferId;
    if (typeof assets.createBuffer !== 'function') return undefined;
    const created = assets.createBuffer(
      {
        size: PLANAR_REFLECTION_UNIFORM_BYTES,
        usage: GPU_BUFFER_USAGE_UNIFORM | GPU_BUFFER_USAGE_COPY_DST,
        label: 'ecs.planar-reflection.uniform',
      },
      this.planarUniformBytes,
    );
    if (!created.ok) return undefined;
    this.planarUniformBufferId = created.value;
    return created.value;
  }

  private publishInlinePlanarBinding(
    assets: KernelAssetApi & KernelOwnedAssetApi,
    host: ReflectionHostAdapter,
    binding: ActivePlanarReflectionBinding | undefined,
  ): void {
    this.lastPlanarHost = host;
    packPlanarReflectionUniform(binding, this.planarUniformF32);
    const bufId =
      binding !== undefined ? this.ensurePlanarUniformBuffer(assets) : this.planarUniformBufferId;
    if (bufId !== undefined && typeof assets.writeBuffer === 'function') {
      assets.writeBuffer(bufId, 0, this.planarUniformBytes);
    }
    if (binding !== undefined && bufId !== undefined) {
      host.setScenePlanarReflection?.(binding.textureId, bufId);
    } else {
      host.setScenePlanarReflection?.(0, 0);
    }
  }

  private ensurePlanarTexture(
    assets: KernelAssetApi & KernelOwnedAssetApi,
    host: ReflectionHostAdapter,
    width: number,
    height: number,
    hdrFormat: GPUTextureFormat,
    generateMipmaps: boolean,
  ): TextureId | undefined {
    this.lastPlanarHost = host;
    const mipLevelCount = generateMipmaps
      ? Math.max(1, Math.floor(Math.log2(Math.max(width, height))) + 1)
      : 1;
    if (
      this.planar.textureId !== undefined &&
      this.planar.width === width &&
      this.planar.height === height &&
      this.planar.mipLevelCount === mipLevelCount
    ) {
      return this.planar.textureId;
    }
    if (this.planar.textureId !== undefined) {
      host.setScenePlanarReflection?.(0, 0);
      assets.destroyTexture(this.planar.textureId);
      this.planar.textureId = undefined;
    }
    const formatCode =
      hdrFormat === 'rgba16float' ? TEXTURE_FORMAT_RGBA16_FLOAT : TEXTURE_FORMAT_RGBA8_UNORM;
    const created = assets.createTexture({
      width,
      height,
      mipLevelCount,
      format: formatCode,
      usage: GPU_TEX_USAGE_PLANAR_CAPTURE,
      label: 'ecs.planar-reflection.capture',
    });
    if (!created.ok) return undefined;
    this.planar.textureId = created.value;
    this.planar.width = width;
    this.planar.height = height;
    this.planar.mipLevelCount = mipLevelCount;
    this.planar.lastCaptureFrame = -1;
    return created.value;
  }

  private disablePlanar(
    assets: KernelAssetApi & KernelOwnedAssetApi,
    host: ReflectionHostAdapter,
  ): void {
    this.planar.active = false;
    this.activePlanarBinding = undefined;
    this.publishInlinePlanarBinding(assets, host, undefined);
    if (this.planarFeature !== undefined) {
      this.planarFeature.setReflection(undefined);
      if (this.planarFeatureEnabled) {
        host.setFeatureEnabled(this.planarFeature.featureName, false);
        this.planarFeatureEnabled = false;
      }
    }
  }

  private ensurePlanarFeatureInstalled(host: ReflectionHostAdapter): void {
    if (this.planarFeature !== undefined) return;
    const reg = host.enablePlanarReflection({
      enabled: true,
      inlineBinding: host.inlinePlanarReflection === true,
    });
    if (reg.ok) {
      this.planarFeature = reg.value;
      this.planarFeatureEnabled = true;
    }
  }

  private buildPlanarDepthPrefilter(
    pr: {
      readonly prefilterRoughness?: number | undefined;
      readonly prefilterRoughnessDistance?: number | undefined;
    },
    reflView: ForwardZPlanarView,
  ): KernelStandardCameraInput['planarPrefilter'] {
    const roughness = pr.prefilterRoughness ?? 0.01;
    if (!Number.isFinite(roughness) || roughness <= 0) return undefined;
    const rawDist = pr.prefilterRoughnessDistance ?? 100;
    const prefilterRoughnessDistance = Number.isFinite(rawDist) && rawDist > 0 ? rawDist : 100;
    return {
      planeNormal: reflView.planeNormal,
      planeDistance: reflView.planeDistance,
      prefilterRoughness: roughness,
      prefilterRoughnessDistance,
    };
  }

  private executePlanarCaptureIfDue(
    pr: {
      readonly updateIntervalFrames: number;
      readonly requestVersion: number;
      readonly captureCullMask: number;
      readonly clipBias: number;
      readonly prefilterRoughness?: number | undefined;
      readonly prefilterRoughnessDistance?: number | undefined;
    },
    reflView: ForwardZPlanarView,
    texId: TextureId,
    capW: number,
    capH: number,
    host: ReflectionHostAdapter,
    ctx: ReflectionCaptureFrameContext,
  ): void {
    const interval = Math.max(1, pr.updateIntervalFrames | 0);
    const viewChanged =
      this.planar.lastViewHistoryKey !== ctx.camera.viewHistoryKey ||
      this.planar.lastHistoryVersion !== ctx.camera.historyVersion;
    const due =
      this.planar.lastCaptureFrame < 0 ||
      this.planar.lastRequestVersion !== pr.requestVersion ||
      viewChanged ||
      ctx.frameNumber - this.planar.lastCaptureFrame >= interval;
    if (!due) return;

    // Unbind inline planar reflection before writing into `texId` to prevent read/write aliasing.
    host.setScenePlanarReflection?.(0, 0);
    if (this.planarFeature !== undefined) {
      this.planarFeature.setReflection(undefined);
    }
    const displayMask = ctx.camera.cullMask ?? 0xffff_ffff;
    const captureMask = (displayMask & pr.captureCullMask) >>> 0 || displayMask;
    const clipOffset = Number.isFinite(pr.clipBias) && pr.clipBias > 0 ? pr.clipBias : 1e-4;
    const planarPrefilter = this.buildPlanarDepthPrefilter(pr, reflView);
    const captureCam: KernelStandardCameraInput = {
      viewProj: reflView.viewProj,
      view: reflView.view,
      proj: reflView.projection,
      position: reflView.position,
      clearColor: [0, 0, 0, 0],
      exposure: ctx.camera.exposure ?? 1,
      tonemap: 'none',
      cullMask: captureMask,
      clippingPlane: [
        reflView.planeNormal[0],
        reflView.planeNormal[1],
        reflView.planeNormal[2],
        reflView.planeDistance - clipOffset,
      ],
      ...(ctx.camera.preViewTranslation === undefined
        ? {}
        : { preViewTranslation: ctx.camera.preViewTranslation }),
      fogStartsAtMirror: true,
      fxaa: false,
      skipAmbientOcclusion: true,
      skipTemporal: true,
      viewHistoryKey: 'ecs.planar-capture:screen',
      ...propagateTransmissionCameraFields(ctx.camera),
      ...(planarPrefilter === undefined ? {} : { planarPrefilter }),
    };
    const capRes = host.renderCaptureView({
      width: capW,
      height: capH,
      camera: captureCam,
      lights: ctx.lights,
      skylight: ctx.skylight,
      fog: ctx.fog,
      skybox: ctx.skybox,
      envBinding: ctx.envBinding,
      outputTextureId: texId,
      outputTextureFormats: [host.hdrFormat],
      ...(this.planar.mipLevelCount > 1
        ? {
            postPrefilterMipGens: [
              {
                textureId: texId,
                mipLevelCount: this.planar.mipLevelCount,
                format: host.hdrFormat,
              },
            ],
          }
        : {}),
      ...(ctx.shadowCastersRevision === undefined
        ? {}
        : { shadowCastersRevision: ctx.shadowCastersRevision }),
      deltaSeconds: ctx.deltaSeconds,
      elapsedSeconds: ctx.elapsedSeconds,
    });
    if (capRes.ok) {
      this.planar.lastCaptureFrame = ctx.frameNumber;
      this.planar.lastRequestVersion = pr.requestVersion;
      this.planar.lastViewHistoryKey = ctx.camera.viewHistoryKey;
      this.planar.lastHistoryVersion = ctx.camera.historyVersion;
      this.planar.captureCount += 1;
      this.planarCapturedFacesThisFrame += 1;
    }
  }

  private captureExplicitPlanarTarget(
    entity: number,
    pr: {
      readonly requestVersion: number;
      readonly captureCullMask: number;
      readonly clipBias: number;
      readonly prefilterRoughness?: number | undefined;
      readonly prefilterRoughnessDistance?: number | undefined;
    },
    reflView: ForwardZPlanarView,
    explicitTarget: ResolvedReflectionRenderTarget,
    userClipPlane: readonly [number, number, number, number] | undefined,
    clipSig: string,
    host: ReflectionHostAdapter,
    ctx: ReflectionCaptureFrameContext,
  ): void {
    host.setScenePlanarReflection?.(0, 0);
    this.ensurePlanarFeatureInstalled(host);
    if (this.planarFeature !== undefined) {
      this.planarFeature.setReflection(undefined);
    }
    const clipOffset = Number.isFinite(pr.clipBias) && pr.clipBias > 0 ? pr.clipBias : 1e-4;
    const displayMask = ctx.camera.cullMask ?? 0xffff_ffff;
    const captureCam: KernelStandardCameraInput = {
      viewProj: reflView.viewProj,
      view: reflView.view,
      proj: reflView.projection,
      position: reflView.position,
      clearColor: [0, 0, 0, 0],
      exposure: explicitTarget.format === 'rgba16float' ? 1 : (ctx.camera.exposure ?? 1),
      tonemap: 'none',
      cullMask: (displayMask & pr.captureCullMask) >>> 0 || displayMask,
      clippingPlane: [
        reflView.planeNormal[0],
        reflView.planeNormal[1],
        reflView.planeNormal[2],
        reflView.planeDistance - clipOffset,
      ],
      ...(userClipPlane === undefined
        ? {}
        : {
            clippingPlane1: translateReflectionPlane(userClipPlane, ctx.camera.preViewTranslation),
          }),
      ...(ctx.camera.preViewTranslation === undefined
        ? {}
        : { preViewTranslation: ctx.camera.preViewTranslation }),
      fogStartsAtMirror: true,
      fxaa: false,
      skipAmbientOcclusion: true,
      skipTemporal: true,
      viewHistoryKey: `ecs.planar-capture:${entity}`,
      ...propagateTransmissionCameraFields(ctx.camera),
    };
    const capRes = host.renderCaptureView({
      width: explicitTarget.width,
      height: explicitTarget.height,
      camera: captureCam,
      lights: ctx.lights,
      skylight: ctx.skylight,
      fog: ctx.fog,
      skybox: ctx.skybox,
      envBinding: ctx.envBinding,
      outputTextureId: explicitTarget.textureId,
      outputTextureFormats: [explicitTarget.format],
      ...(ctx.shadowCastersRevision === undefined
        ? {}
        : { shadowCastersRevision: ctx.shadowCastersRevision }),
      deltaSeconds: ctx.deltaSeconds,
      elapsedSeconds: ctx.elapsedSeconds,
    });
    if (capRes.ok) {
      this.explicitPlanarStates.set(entity, {
        textureId: explicitTarget.textureId,
        width: explicitTarget.width,
        height: explicitTarget.height,
        lastCaptureFrame: ctx.frameNumber,
        lastRequestVersion: pr.requestVersion,
        lastClipSig: clipSig,
        lastViewHistoryKey: ctx.camera.viewHistoryKey,
        lastHistoryVersion: ctx.camera.historyVersion,
        wasVisible: true,
      });
      this.planar.captureCount += 1;
      this.planarCapturedFacesThisFrame += 1;
    }
  }

  private bindPlanarFeature(
    pr: {
      readonly distortion: number;
      readonly prefilterRoughness?: number | undefined;
      readonly prefilterRoughnessDistance?: number | undefined;
      readonly distanceFadeStartM: number;
      readonly distanceFadeEndM: number;
      readonly angleFadeStartDegrees: number;
      readonly angleFadeEndDegrees: number;
    },
    reflView: ForwardZPlanarView,
    texId: TextureId,
    mipLevelCount: number,
    assets: KernelAssetApi & KernelOwnedAssetApi,
    host: ReflectionHostAdapter,
    ctx: ReflectionCaptureFrameContext,
    binding: ActivePlanarReflectionBinding,
  ): void {
    this.publishInlinePlanarBinding(assets, host, binding);
    this.ensurePlanarFeatureInstalled(host);
    if (this.planarFeature !== undefined) {
      this.planarFeature.setInlineBinding?.(host.inlinePlanarReflection === true);
      this.planarFeature.setReflection({
        textureId: texId,
        reflectedViewProj: reflView.viewProj,
        planeNormal: reflView.planeNormal,
        planeDistance: reflView.planeDistance,
        distortion: pr.distortion,
        distanceFadeStartM: pr.distanceFadeStartM,
        distanceFadeEndM: pr.distanceFadeEndM,
        angleFadeStartDegrees: pr.angleFadeStartDegrees,
        angleFadeEndDegrees: pr.angleFadeEndDegrees,
        mipLevelCount,
        fog: ctx.fog,
        exposure: ctx.camera.exposure ?? 1,
      });
      if (!this.planarFeatureEnabled) {
        host.setFeatureEnabled(this.planarFeature.featureName, true);
        this.planarFeatureEnabled = true;
      }
    }
    this.planar.active = true;
  }

  private writePlanarCameraWorld(
    ctx: ReflectionCaptureFrameContext,
    rowGlobal: { readonly world?: ArrayLike<number> | Float32Array } | undefined,
    rowLocal:
      | {
          readonly pos: ArrayLike<number>;
          readonly quat: ArrayLike<number>;
          readonly scale: ArrayLike<number>;
        }
      | undefined,
    useActiveCameraView: boolean,
  ): void {
    // Active/observed views already carry the exact pre-view-translated world-to-view
    // matrix on `ctx.camera.view` (UE PlanarReflectionRendering.cpp reflects from the
    // rendered view, never a stale owner Transform).
    if (useActiveCameraView && ctx.camera.view !== undefined && ctx.camera.view.length >= 16) {
      kernelMat4Invert(ctx.camera.view, this.camWorldScratch);
      return;
    }
    writePoseMatrixAt(rowGlobal, rowLocal, this.camWorldScratch, 0);
    applyPreViewToWorldMatrix(this.camWorldScratch, ctx.camera.preViewTranslation);
  }

  private syncPlanarReflection(
    world: World,
    assets: KernelAssetApi & KernelOwnedAssetApi,
    host: ReflectionHostAdapter,
    ctx: ReflectionCaptureFrameContext,
    accumulatePlanarFaces = false,
  ): void {
    if (!accumulatePlanarFaces) {
      this.planarCapturedFacesThisFrame = 0;
      if (this.planarBindingsByCamera.size > 0) this.planarBindingsByCamera.clear();
    }
    const { Camera, PlanarReflection, Transform, GlobalTransform, ClippingPlanes } = ctx.comps;
    const q = world.query({
      read: [Camera, PlanarReflection],
      optional: [Transform, GlobalTransform, ClippingPlanes],
    });
    if (!q.ok) {
      this.explicitPlanarStates.clear();
      this.disablePlanar(assets, host);
      return;
    }

    let foundScreen = false;
    let seenExplicit: Set<number> | undefined;
    const targetCameraEntity = ctx.cameraEntity;
    const activeCameraEntity =
      targetCameraEntity === undefined ? ctx.activeCameraEntity : undefined;
    const activeViewEntity = targetCameraEntity === undefined ? ctx.activeViewEntity : undefined;
    type ScreenCandidate = {
      readonly entity: number;
      readonly pr: ReflPlanarRow;
      readonly global: { readonly world?: ArrayLike<number> | Float32Array } | undefined;
      readonly local:
        | {
            readonly pos: ArrayLike<number>;
            readonly quat: ArrayLike<number>;
            readonly scale: ArrayLike<number>;
          }
        | undefined;
    };
    let screenExact: ScreenCandidate | undefined;
    let screenFallback: ScreenCandidate | undefined;

    q.value.forEach((row) => {
      if (targetCameraEntity !== undefined && row.entity !== targetCameraEntity) {
        return;
      }
      const pr = row.get(PlanarReflection);
      const cam = row.get(Camera);
      const clipParsed = extractClippingPlanes(row.get(ClippingPlanes));
      const userClipPlane = clipParsed?.planes[0];
      const clipSig =
        userClipPlane === undefined
          ? ''
          : `${userClipPlane[0]},${userClipPlane[1]},${userClipPlane[2]},${userClipPlane[3]}`;
      const explicitTarget =
        pr.target > 0 ? host.resolveRenderTarget?.(world, pr.target) : undefined;
      const pvt = ctx.camera.preViewTranslation;
      const isActiveViewRow =
        targetCameraEntity !== undefined
          ? row.entity === targetCameraEntity
          : activeCameraEntity === undefined ||
            row.entity === activeCameraEntity ||
            row.entity === activeViewEntity;
      if (explicitTarget !== undefined) {
        seenExplicit ??= new Set<number>();
        seenExplicit.add(row.entity);
        const isObservedViewOwner =
          activeViewEntity !== undefined &&
          row.entity === activeViewEntity &&
          activeCameraEntity !== undefined &&
          activeCameraEntity !== row.entity;
        this.writePlanarCameraWorld(
          ctx,
          row.get(GlobalTransform),
          row.get(Transform),
          isActiveViewRow,
        );
        foundScreen = this.syncExplicitPlanarTargetRow(
          row.entity,
          pr,
          cam,
          explicitTarget,
          userClipPlane,
          clipSig,
          pvt,
          foundScreen,
          isActiveViewRow,
          isObservedViewOwner,
          assets,
          host,
          ctx,
        );
        return;
      }
      if (activeCameraEntity !== undefined) {
        if (row.entity === activeCameraEntity) {
          screenExact = {
            entity: row.entity,
            pr,
            global: row.get(GlobalTransform),
            local: row.get(Transform),
          };
        } else if (row.entity === activeViewEntity && screenFallback === undefined) {
          screenFallback = {
            entity: row.entity,
            pr,
            global: row.get(GlobalTransform),
            local: row.get(Transform),
          };
        }
        return;
      }
      if (screenFallback === undefined) {
        screenFallback = {
          entity: row.entity,
          pr,
          global: row.get(GlobalTransform),
          local: row.get(Transform),
        };
      }
    });

    const chosenScreen = screenExact ?? screenFallback;
    if (!foundScreen && chosenScreen !== undefined) {
      foundScreen = this.syncScreenPlanarRow(chosenScreen, assets, host, ctx);
    }

    if (targetCameraEntity === undefined && this.explicitPlanarStates.size > 0) {
      for (const entity of this.explicitPlanarStates.keys()) {
        if (!seenExplicit?.has(entity)) this.explicitPlanarStates.delete(entity);
      }
    }

    if (!foundScreen) {
      this.disablePlanar(assets, host);
    }
  }

  private syncScreenPlanarRow(
    row: {
      readonly entity: number;
      readonly pr: ReflPlanarRow;
      readonly global: { readonly world?: ArrayLike<number> | Float32Array } | undefined;
      readonly local:
        | {
            readonly pos: ArrayLike<number>;
            readonly quat: ArrayLike<number>;
            readonly scale: ArrayLike<number>;
          }
        | undefined;
    },
    assets: KernelAssetApi & KernelOwnedAssetApi,
    host: ReflectionHostAdapter,
    ctx: ReflectionCaptureFrameContext,
  ): boolean {
    const { pr } = row;
    const pvt = ctx.camera.preViewTranslation;
    this.writePlanarCameraWorld(ctx, row.global, row.local, true);
    const proj = ctx.camera.proj;
    if (proj === undefined || proj.length < 16) return false;
    const reflView = buildForwardZPlanarReflectionView({
      world: this.camWorldScratch,
      projection: proj,
      plane: translateReflectionPlane(
        [Number(pr.normal[0]), Number(pr.normal[1]), Number(pr.normal[2]), pr.distance],
        pvt,
      ),
      clipBias: pr.clipBias,
      extraFovDegrees: pr.captureExtraFovDegrees,
    });
    if (reflView === undefined) return false;
    if (
      !isPlaneVisibleInCameraFrustum(
        this.camWorldScratch,
        proj,
        reflView.planeNormal[0],
        reflView.planeNormal[1],
        reflView.planeNormal[2],
        reflView.planeDistance,
      )
    ) {
      return false;
    }

    const scale =
      Number.isFinite(pr.resolutionScale) && pr.resolutionScale > 0
        ? Math.min(1, pr.resolutionScale)
        : 1;
    const capW = Math.max(1, Math.round(ctx.width * scale));
    const capH = Math.max(1, Math.round(ctx.height * scale));
    const texId = this.ensurePlanarTexture(
      assets,
      host,
      capW,
      capH,
      host.hdrFormat,
      pr.generateMipmaps === true,
    );
    if (texId === undefined) return false;

    this.ensurePlanarFeatureInstalled(host);
    this.executePlanarCaptureIfDue(pr, reflView, texId, capW, capH, host, ctx);
    const uniformBufId = this.ensurePlanarUniformBuffer(assets);
    const binding = buildActivePlanarBinding(
      pr,
      reflView,
      texId,
      this.planar.mipLevelCount,
      uniformBufId,
    );
    this.activePlanarBinding = binding;
    this.planarBindingsByCamera.set(row.entity, binding);
    this.bindPlanarFeature(
      pr,
      reflView,
      texId,
      this.planar.mipLevelCount,
      assets,
      host,
      ctx,
      binding,
    );
    return true;
  }

  private isExplicitPlanarCaptureDue(
    prev: ExplicitPlanarTargetState | undefined,
    planeVisible: boolean,
    explicitTarget: ResolvedReflectionRenderTarget,
    pr: { readonly updateIntervalFrames: number; readonly requestVersion: number },
    clipSig: string,
    ctx: ReflectionCaptureFrameContext,
  ): boolean {
    if (!planeVisible) return false;
    if (prev === undefined || !prev.wasVisible) return true;
    const interval = Math.max(1, pr.updateIntervalFrames | 0);
    return (
      prev.textureId !== explicitTarget.textureId ||
      prev.width !== explicitTarget.width ||
      prev.height !== explicitTarget.height ||
      prev.lastRequestVersion !== pr.requestVersion ||
      prev.lastClipSig !== clipSig ||
      prev.lastViewHistoryKey !== ctx.camera.viewHistoryKey ||
      prev.lastHistoryVersion !== ctx.camera.historyVersion ||
      ctx.frameNumber - prev.lastCaptureFrame >= interval
    );
  }

  private buildExplicitPlanarProjection(
    cam: {
      readonly aspect: number;
      readonly fov: number;
      readonly near: number;
      readonly far: number;
    },
    explicitTarget: ResolvedReflectionRenderTarget,
    ctx: ReflectionCaptureFrameContext,
    useObservedLens: boolean,
  ): Float32Array {
    const aspect =
      cam.aspect > 0 ? cam.aspect : explicitTarget.width / Math.max(1, explicitTarget.height);
    const obsP5 = useObservedLens ? Number(ctx.camera.proj?.[5]) : 0;
    const fov =
      obsP5 > 1e-6 && Number.isFinite(obsP5)
        ? 2 * Math.atan(1 / obsP5)
        : cam.fov > 0
          ? cam.fov
          : Math.PI / 3;
    const obsNear = useObservedLens ? ctx.camera.near : undefined;
    const obsFar = useObservedLens ? ctx.camera.far : undefined;
    const near =
      obsNear !== undefined && Number.isFinite(obsNear) && obsNear > 0
        ? obsNear
        : cam.near > 0
          ? cam.near
          : 0.1;
    const far =
      obsFar !== undefined && Number.isFinite(obsFar) && obsFar > near
        ? obsFar
        : cam.far > near
          ? cam.far
          : near + 100;
    return kernelMat4Perspective(fov, aspect, near, far, new Float32Array(16));
  }

  private syncExplicitPlanarTargetRow(
    entity: number,
    pr: Parameters<EcsReflectionSync['captureExplicitPlanarTarget']>[1] &
      Parameters<typeof buildActivePlanarBinding>[0] & {
        readonly normal: readonly [number, number, number] | Float32Array;
        readonly distance: number;
        readonly clipBias: number;
        readonly captureExtraFovDegrees: number;
        readonly updateIntervalFrames: number;
        readonly requestVersion: number;
      },
    cam: {
      readonly aspect: number;
      readonly fov: number;
      readonly near: number;
      readonly far: number;
    },
    explicitTarget: ResolvedReflectionRenderTarget,
    userClipPlane: readonly [number, number, number, number] | undefined,
    clipSig: string,
    pvt: readonly [number, number, number] | undefined,
    foundScreen: boolean,
    bindsToActiveView: boolean,
    useObservedLens: boolean,
    assets: KernelAssetApi & KernelOwnedAssetApi,
    host: ReflectionHostAdapter,
    ctx: ReflectionCaptureFrameContext,
  ): boolean {
    const proj = this.buildExplicitPlanarProjection(cam, explicitTarget, ctx, useObservedLens);
    const reflView = buildForwardZPlanarReflectionView({
      world: this.camWorldScratch,
      projection: proj,
      plane: translateReflectionPlane(
        [Number(pr.normal[0]), Number(pr.normal[1]), Number(pr.normal[2]), pr.distance],
        pvt,
      ),
      clipBias: pr.clipBias,
      extraFovDegrees: pr.captureExtraFovDegrees,
    });
    const prev = this.explicitPlanarStates.get(entity);
    if (reflView === undefined) {
      if (prev !== undefined) prev.wasVisible = false;
      return foundScreen;
    }
    const planeVisible = isPlaneVisibleInCameraFrustum(
      this.camWorldScratch,
      proj,
      reflView.planeNormal[0],
      reflView.planeNormal[1],
      reflView.planeNormal[2],
      reflView.planeDistance,
    );
    if (!planeVisible && prev !== undefined) prev.wasVisible = false;
    if (this.isExplicitPlanarCaptureDue(prev, planeVisible, explicitTarget, pr, clipSig, ctx)) {
      this.captureExplicitPlanarTarget(
        entity,
        pr,
        reflView,
        explicitTarget,
        userClipPlane,
        clipSig,
        host,
        ctx,
      );
    }
    const binding = buildActivePlanarBinding(
      pr,
      reflView,
      explicitTarget.textureId,
      1,
      this.ensurePlanarUniformBuffer(assets),
    );
    this.planarBindingsByCamera.set(entity, binding);
    if (!foundScreen && bindsToActiveView) {
      this.activePlanarBinding = binding;
      this.bindPlanarFeature(pr, reflView, explicitTarget.textureId, 1, assets, host, ctx, binding);
      return true;
    }
    return foundScreen;
  }

  private getOrCreateCubeEntry(
    entity: number,
    kind: 'cube-camera' | 'reflection-probe',
    faceSize: number,
    assets: KernelAssetApi & KernelOwnedAssetApi,
  ): CubeCaptureEntry {
    const existing = this.cubeEntries.get(entity);
    if (existing !== undefined && existing.kind === kind && existing.faceSize === faceSize) {
      return existing;
    }
    if (existing !== undefined) {
      destroyCubeEntryTextures(existing, assets);
      if (kind === 'reflection-probe') {
        this.probeOwner?.releaseProbe(entity);
      }
    }
    const created: CubeCaptureEntry = {
      entity,
      kind,
      faceSize,
      position: [0, 0, 0],
      halfExtents: [1, 1, 1],
      priority: 0,
      intensity: 1,
      boxProjection: false,
      lastVersion: -1,
      pendingMask: 0x3f,
      capturedFaceMask: 0,
      nextFaceCursor: 0,
      completedGeneration: 0,
      needsPmremFilter: false,
      pmremArrayLayer: undefined,
      rawCubeTextureId: undefined,
      pmremAtlasTextureId: undefined,
      pmremPreviousLevelsTextureId: undefined,
      pmremJobState: undefined,
      cubemapTextureId: undefined,
      pinned: undefined,
    };
    this.cubeEntries.set(entity, created);
    return created;
  }

  private ensureRawCubeTexture(
    entry: CubeCaptureEntry,
    assets: KernelAssetApi & KernelOwnedAssetApi,
    hdrFormat: GPUTextureFormat,
  ): ResolvedReflectionRenderTarget | undefined {
    const format: GPUTextureFormat = hdrFormat === 'rgba16float' ? 'rgba16float' : 'rgba8unorm';
    if (entry.rawCubeTextureId === undefined) {
      const created = assets.createTexture({
        width: entry.faceSize,
        height: entry.faceSize,
        arrayLayerCount: 6,
        textureBindingViewDimension: 'cube',
        format: format === 'rgba16float' ? TEXTURE_FORMAT_RGBA16_FLOAT : TEXTURE_FORMAT_RGBA8_UNORM,
        usage: GPU_TEX_USAGE_CUBE_CAPTURE,
        label: `ecs.${entry.kind}.raw-cube.${entry.entity}`,
      });
      if (!created.ok) return undefined;
      entry.rawCubeTextureId = created.value;
    }
    return {
      textureId: entry.rawCubeTextureId,
      width: entry.faceSize,
      height: entry.faceSize,
      format,
    };
  }

  private ensureCubePmremResources(
    entry: CubeCaptureEntry,
    assets: KernelAssetApi & KernelOwnedAssetApi,
    host: ReflectionHostAdapter,
  ): boolean {
    if (host.kernel === undefined) return false;
    if (this.cubePmremRunner === undefined) {
      const iblWgsl = host.getIblPmremWgsl?.();
      if (iblWgsl === undefined) return false;
      this.cubePmremRunner = new KernelPmremPrefilterRunner(
        host.kernel,
        assets,
        host.hdrFormat,
        'ecs.cube-camera.pmrem',
        iblWgsl,
      );
    }
    if (!this.cubePmremRunner.ready) return false;
    const ext = pmremExtent(entry.faceSize);
    const fmtCode =
      host.hdrFormat === 'rgba16float' ? TEXTURE_FORMAT_RGBA16_FLOAT : TEXTURE_FORMAT_RGBA8_UNORM;
    if (entry.pmremAtlasTextureId === undefined) {
      const atlasRes = assets.createTexture({
        width: ext.width,
        height: ext.height,
        arrayLayerCount: 1,
        format: fmtCode,
        usage: GPU_TEX_USAGE_PMREM_ATLAS,
        label: `ecs.cube-camera.pmrem-atlas.${entry.entity}`,
      });
      if (!atlasRes.ok) return false;
      entry.pmremAtlasTextureId = atlasRes.value;
    }
    if (entry.pmremPreviousLevelsTextureId === undefined) {
      const prevRes = assets.createTexture({
        width: ext.width,
        height: ext.height,
        arrayLayerCount: 1,
        format: fmtCode,
        usage: GPU_TEX_USAGE_PMREM_PREVIOUS,
        label: `ecs.cube-camera.pmrem-prev.${entry.entity}`,
      });
      if (!prevRes.ok) return false;
      entry.pmremPreviousLevelsTextureId = prevRes.value;
    }
    return true;
  }

  private stepCubeCameraPmrem(
    entry: CubeCaptureEntry,
    assets: KernelAssetApi & KernelOwnedAssetApi,
    host: ReflectionHostAdapter,
    immediate: boolean,
  ): void {
    if (
      !entry.needsPmremFilter ||
      entry.rawCubeTextureId === undefined ||
      entry.capturedFaceMask !== 0x3f
    ) {
      return;
    }
    if (host.kernel === undefined) {
      entry.cubemapTextureId = entry.rawCubeTextureId;
      entry.completedGeneration += 1;
      entry.needsPmremFilter = false;
      entry.pmremJobState = undefined;
      return;
    }
    if (!this.ensureCubePmremResources(entry, assets, host) || this.cubePmremRunner === undefined) {
      entry.cubemapTextureId = entry.rawCubeTextureId;
      entry.completedGeneration += 1;
      entry.needsPmremFilter = false;
      entry.pmremJobState = undefined;
      return;
    }
    if (
      entry.pmremAtlasTextureId === undefined ||
      entry.pmremPreviousLevelsTextureId === undefined
    ) {
      return;
    }
    entry.pmremJobState ??= createKernelPmremJobState(entry.faceSize);
    const res = this.cubePmremRunner.stepJob(
      {
        rawCubeTextureId: entry.rawCubeTextureId,
        targetTextureId: entry.pmremAtlasTextureId,
        previousLevelsTextureId: entry.pmremPreviousLevelsTextureId,
        cubeSize: entry.faceSize,
        sourceIsCameraCube: true,
        immediate,
      },
      entry.pmremJobState,
    );
    if (res.status === 'complete') {
      entry.cubemapTextureId = entry.pmremAtlasTextureId;
      entry.completedGeneration += 1;
      entry.needsPmremFilter = false;
      entry.pmremJobState = undefined;
    } else if (res.status === 'failed') {
      entry.needsPmremFilter = false;
      entry.pmremJobState = undefined;
    }
  }

  private scheduleCubeFaces(
    entry: CubeCaptureEntry,
    near: number,
    far: number,
    faceBudget: number,
    assets: KernelAssetApi & KernelOwnedAssetApi,
    host: ReflectionHostAdapter,
    ctx: ReflectionCaptureFrameContext,
    explicitTarget?: ResolvedReflectionRenderTarget | undefined,
  ): void {
    if (entry.pendingMask === 0) return;
    const hasCallerTarget = explicitTarget !== undefined;
    const captureTarget =
      explicitTarget ?? this.ensureRawCubeTexture(entry, assets, host.hdrFormat);
    if (captureTarget === undefined) return;

    const { pinned, captureLights, captureSkylight, captureFog, captureSkybox, captureEnvBinding } =
      resolveCubeCaptureEnvironment(entry, host, ctx);
    // Strip self-aliasing targets BEFORE promoting `envCubeTextureId` as probe backdrop so a
    // self-referencing capture texture can never be promoted into `backgroundCubeTextureId`.
    const safeEnvBinding = resolveProbeCaptureEnvBinding(
      entry.kind,
      stripSelfAliasingEnvBinding(
        captureEnvBinding,
        captureTarget.textureId,
        entry.rawCubeTextureId,
        entry.pmremAtlasTextureId,
        entry.cubemapTextureId,
      ),
    );
    const budget =
      hasCallerTarget && entry.kind === 'cube-camera'
        ? 1
        : Math.max(1, Math.min(6, faceBudget | 0));
    const pvt = ctx.camera.preViewTranslation;
    const cubePos = translatePointByPreView(entry.position, pvt);
    const views = buildForwardZCubeFaceViews(cubePos, near, far);
    let rendered = 0;

    const startCursor = entry.nextFaceCursor;
    for (let step = 0; step < 6 && rendered < budget; step++) {
      const faceIdx = (startCursor + step) % 6;
      const bit = 1 << faceIdx;
      if ((entry.pendingMask & bit) === 0) continue;
      const faceView = views[faceIdx];
      if (faceView === undefined) continue;

      // HDR linear cubemap capture: `tonemap: 'none'` preserves radiance > 1.0, zero CPU readback.
      const faceCam = buildCubeFaceCaptureCamera(
        entry.kind,
        ctx.camera,
        faceView,
        cubePos,
        pvt,
        ctx.camera.clearColor,
      );
      let capRes: Result<unknown, KernelError>;
      // Unbind scene reflection probes during reflection-probe capture so re-capturing probes
      // never self-sample stale PMREM layers, while preserving Skylight IBL/SH via `ctx.envBinding`
      // (matching UE 5.9 reflection capture views and PlanarReflection captures).
      const setReflectionProbes =
        entry.kind === 'reflection-probe'
          ? (assets.setReflectionProbes ?? assets.sceneLighting?.setReflectionProbes)
          : undefined;
      if (setReflectionProbes !== undefined) {
        setReflectionProbes(undefined);
      }
      if (pinned?.atmosphereSnapshot !== undefined) {
        host.pushAtmosphereOverride?.(
          entry.kind === 'reflection-probe'
            ? withoutProbeAerialPerspective(pinned.atmosphereSnapshot)
            : pinned.atmosphereSnapshot,
        );
      }
      try {
        capRes = host.renderCaptureView({
          width: captureTarget.width,
          height: captureTarget.height,
          camera: faceCam,
          lights: captureLights,
          skylight: captureSkylight,
          fog: captureFog,
          skybox: captureSkybox,
          envBinding: safeEnvBinding,
          outputTextureId: captureTarget.textureId,
          outputColorLayer: faceIdx,
          outputTextureFormats: [captureTarget.format],
          ...(ctx.shadowCastersRevision === undefined
            ? {}
            : { shadowCastersRevision: ctx.shadowCastersRevision }),
          deltaSeconds: ctx.deltaSeconds,
          elapsedSeconds: ctx.elapsedSeconds,
        });
      } finally {
        if (pinned?.atmosphereSnapshot !== undefined) {
          host.popAtmosphereOverride?.();
        }
      }
      if (!capRes.ok) break;
      entry.pendingMask &= ~bit;
      entry.capturedFaceMask |= bit;
      entry.nextFaceCursor = (faceIdx + 1) % 6;
      rendered += 1;
      if (entry.capturedFaceMask === 0x3f) {
        finalizeCompletedCubeCapture(
          entry,
          captureTarget.textureId,
          hasCallerTarget,
          host.kernel === undefined,
        );
      }
    }
  }

  private syncCubeCameraEntities(
    world: World,
    assets: KernelAssetApi & KernelOwnedAssetApi,
    host: ReflectionHostAdapter,
    ctx: ReflectionCaptureFrameContext,
    live: Set<number> | undefined,
  ): Set<number> | undefined {
    const { CubeCamera, Transform, GlobalTransform } = ctx.comps;
    const cubeQ = world.query({ read: [CubeCamera, Transform], optional: [GlobalTransform] });
    if (!cubeQ.ok) return live;
    cubeQ.value.forEach((row) => {
      const entity = Number(row.entity);
      live ??= new Set<number>();
      live.add(entity);
      const cc = row.get(CubeCamera);
      const explicitTarget =
        cc.target > 0 ? host.resolveRenderTarget?.(world, cc.target) : undefined;
      const entry = this.getOrCreateCubeEntry(
        entity,
        'cube-camera',
        explicitTarget?.width ?? DEFAULT_CUBE_FACE_SIZE,
        assets,
      );
      writePoseMatrixAt(row.get(GlobalTransform), row.get(Transform), this.matScratch, 0);
      entry.position[0] = this.matScratch[12] ?? 0;
      entry.position[1] = this.matScratch[13] ?? 0;
      entry.position[2] = this.matScratch[14] ?? 0;
      const versionChanged = entry.lastVersion !== cc.requestVersion;
      if (cc.updateIntent === CUBE_CAMERA_UPDATE_ON_DEMAND && versionChanged) {
        entry.pendingMask = 0x3f;
        entry.capturedFaceMask = 0;
        entry.nextFaceCursor = 0;
        entry.needsPmremFilter = false;
        entry.pmremJobState = undefined;
        entry.pinned = undefined;
      } else if (
        cc.updateIntent === CUBE_CAMERA_UPDATE_CONTINUOUS &&
        entry.pendingMask === 0 &&
        !entry.needsPmremFilter
      ) {
        entry.pendingMask = 0x3f;
        entry.capturedFaceMask = 0;
        entry.pinned = undefined;
      }
      entry.lastVersion = cc.requestVersion;
      this.scheduleCubeFaces(
        entry,
        cc.near,
        cc.far,
        cc.faceBudget,
        assets,
        host,
        ctx,
        explicitTarget,
      );
      if (explicitTarget === undefined && entry.needsPmremFilter) {
        this.stepCubeCameraPmrem(entry, assets, host, ctx.immediatePmrem === true);
      }
    });
    return live;
  }

  private ensureReflectionProbeOwner(
    assets: KernelAssetApi & KernelOwnedAssetApi,
    host: ReflectionHostAdapter,
    hasAnyProbe: boolean,
  ):
    | { readonly setReflectionProbes: NonNullable<KernelAssetApi['setReflectionProbes']> }
    | undefined {
    const setReflectionProbes =
      assets.setReflectionProbes ?? assets.sceneLighting?.setReflectionProbes;
    const gpuProbes = setReflectionProbes !== undefined ? { setReflectionProbes } : undefined;
    if (
      host.kernel !== undefined &&
      gpuProbes !== undefined &&
      this.probeOwner === undefined &&
      hasAnyProbe
    ) {
      const iblWgsl = host.getIblPmremWgsl?.();
      if (iblWgsl !== undefined) {
        this.probeOwner = new ReflectionProbeRecordOwner(
          host.kernel,
          assets,
          gpuProbes,
          host.hdrFormat,
          iblWgsl,
        );
      }
    }
    return gpuProbes;
  }

  private stepReflectionProbeWork(
    probeRows: readonly { readonly entry: CubeCaptureEntry; readonly faceSize: number }[],
    hasGpuProbes: boolean,
    assets: KernelAssetApi & KernelOwnedAssetApi,
    host: ReflectionHostAdapter,
    ctx: ReflectionCaptureFrameContext,
  ): void {
    if (!this.probeOwner?.ready || !hasGpuProbes) {
      for (const { entry } of probeRows) {
        this.scheduleCubeFaces(entry, 0.1, 200, 6, assets, host, ctx);
      }
      return;
    }
    let probeWorkBudget = this.stepPendingProbePmremFilters(probeRows, 1);
    for (const { entry } of probeRows) {
      if (probeWorkBudget <= 0) break;
      if (entry.pendingMask === 0) continue;
      const target = this.ensureRawCubeTexture(entry, assets, host.hdrFormat);
      if (target !== undefined) {
        const beforeMask = entry.pendingMask;
        this.scheduleCubeFaces(entry, 0.1, 200, 1, assets, host, ctx, target);
        if (entry.pendingMask !== beforeMask) probeWorkBudget -= 1;
      }
    }
  }

  private stepPendingProbePmremFilters(
    probeRows: readonly { readonly entry: CubeCaptureEntry; readonly faceSize: number }[],
    initialBudget: number,
  ): number {
    let budget = initialBudget;
    if (!this.probeOwner) return budget;
    for (const { entry, faceSize } of probeRows) {
      if (budget <= 0) break;
      if (
        entry.rawCubeTextureId === undefined ||
        !entry.needsPmremFilter ||
        entry.capturedFaceMask !== 0x3f
      ) {
        continue;
      }
      const coldStart = entry.completedGeneration === 0;
      const maxSteps = coldStart ? 64 : 1;
      let progressed = false;
      for (let i = 0; i < maxSteps; i++) {
        const step = this.probeOwner.stepFilterProbeFromRawCube(
          entry.entity,
          entry.rawCubeTextureId,
          faceSize,
          probeRows.length,
          entry.completedGeneration + 1,
        );
        if (step.status === 'busy') break;
        progressed = true;
        if (step.status === 'complete') {
          entry.pmremArrayLayer = step.layer.baseArrayLayer;
          entry.cubemapTextureId = entry.rawCubeTextureId;
          entry.completedGeneration += 1;
          entry.needsPmremFilter = false;
          break;
        }
        if (step.status === 'failed') {
          entry.needsPmremFilter = false;
          break;
        }
      }
      if (progressed) budget -= 1;
    }
    return budget;
  }

  private syncCubeAndProbeEntities(
    world: World,
    assets: KernelAssetApi & KernelOwnedAssetApi,
    host: ReflectionHostAdapter,
    ctx: ReflectionCaptureFrameContext,
  ): void {
    let live = this.syncCubeCameraEntities(world, assets, host, ctx, undefined);

    const { ReflectionProbe, Transform, GlobalTransform } = ctx.comps;
    const probeQ = world.query({ read: [ReflectionProbe, Transform], optional: [GlobalTransform] });
    let gpuProbes:
      | { readonly setReflectionProbes: NonNullable<KernelAssetApi['setReflectionProbes']> }
      | undefined;
    let probesSupported = false;
    let probeOwnerChecked = false;
    let probeRows: { readonly entry: CubeCaptureEntry; readonly faceSize: number }[] | undefined;
    if (probeQ.ok) {
      probeQ.value.forEach((row) => {
        if (!probeOwnerChecked) {
          probeOwnerChecked = true;
          gpuProbes = this.ensureReflectionProbeOwner(assets, host, true);
          // Only admit reflection-probe capture entries when the device supports GPU probe binding
          // (or in headless/unit paths without a kernel execution target); otherwise unsupported devices
          // would capture raw faces without PMREM and leave `pendingReflectionProbes` stuck forever.
          probesSupported = host.kernel === undefined || gpuProbes !== undefined;
        }
        if (!probesSupported) return;
        const entity = Number(row.entity);
        live ??= new Set<number>();
        live.add(entity);
        const rp = row.get(ReflectionProbe);
        const faceSize = clampCubeResolution(rp.resolution);
        const entry = this.getOrCreateCubeEntry(entity, 'reflection-probe', faceSize, assets);
        writePoseMatrixAt(row.get(GlobalTransform), row.get(Transform), this.matScratch, 0);
        entry.position[0] = this.matScratch[12] ?? 0;
        entry.position[1] = this.matScratch[13] ?? 0;
        entry.position[2] = this.matScratch[14] ?? 0;
        entry.halfExtents[0] = Math.max(0.01, rp.halfExtents[0] ?? 1);
        entry.halfExtents[1] = Math.max(0.01, rp.halfExtents[1] ?? 1);
        entry.halfExtents[2] = Math.max(0.01, rp.halfExtents[2] ?? 1);
        entry.priority = rp.priority;
        entry.intensity = Number.isFinite(rp.intensity) ? Math.max(0, rp.intensity) : 1;
        entry.boxProjection = rp.boxProjection === true;
        const versionChanged = entry.lastVersion !== rp.invalidationVersion;
        if (rp.updateIntent === REFLECTION_PROBE_UPDATE_ON_CHANGE && versionChanged) {
          this.probeOwner?.cancelActiveFilter(entity);
          entry.pendingMask = 0x3f;
          entry.capturedFaceMask = 0;
          entry.nextFaceCursor = 0;
          entry.needsPmremFilter = false;
          entry.pinned = undefined;
        } else if (
          rp.updateIntent === REFLECTION_PROBE_UPDATE_CONTINUOUS &&
          entry.pendingMask === 0 &&
          !entry.needsPmremFilter
        ) {
          entry.pendingMask = 0x3f;
          entry.capturedFaceMask = 0;
          entry.nextFaceCursor = 0;
          entry.pinned = undefined;
        }
        entry.lastVersion = rp.invalidationVersion;
        probeRows ??= [];
        probeRows.push({ entry, faceSize });
      });
    }

    if (probeRows !== undefined) {
      this.stepReflectionProbeWork(probeRows, gpuProbes !== undefined, assets, host, ctx);
    }

    if (this.cubeEntries.size > 0) {
      for (const [entity, entry] of this.cubeEntries) {
        if (!live?.has(entity)) {
          if (entry.kind === 'reflection-probe') {
            this.probeOwner?.releaseProbe(entity);
          }
          destroyCubeEntryTextures(entry, assets);
          this.cubeEntries.delete(entity);
        }
      }
    }

    this.publishProbeTable(ctx.camera.preViewTranslation);
  }

  private publishProbeTable(pvt?: readonly [number, number, number]): void {
    if (
      this.cubeEntries.size === 0 &&
      this.probeOwner === undefined &&
      this.lastProbeTable.rows.length === 0
    ) {
      return;
    }
    const px = pvt?.[0] ?? 0;
    const py = pvt?.[1] ?? 0;
    const pz = pvt?.[2] ?? 0;
    if (this.probeOwner !== undefined) {
      const activeProbes: ActiveSceneReflectionProbe[] = [];
      for (const entry of this.cubeEntries.values()) {
        if (entry.kind !== 'reflection-probe' || entry.completedGeneration === 0) continue;
        activeProbes.push({
          entityKey: entry.entity,
          center: [entry.position[0] + px, entry.position[1] + py, entry.position[2] + pz],
          halfExtents: [entry.halfExtents[0], entry.halfExtents[1], entry.halfExtents[2]],
          intensity: entry.intensity,
          priority: entry.priority,
          boxProjection: entry.boxProjection,
          generation: entry.completedGeneration,
        });
      }
      this.lastProbeTable = this.probeOwner.publishActiveProbes(activeProbes);
      return;
    }
    const fallbackRows = [];
    let idx = 0;
    const sorted = [...this.cubeEntries.values()]
      .filter((e) => e.kind === 'reflection-probe' && e.completedGeneration > 0)
      .sort((a, b) => (b.priority !== a.priority ? b.priority - a.priority : a.entity - b.entity));
    for (const entry of sorted) {
      fallbackRows.push({
        index: idx++,
        entityKey: entry.entity,
        center: [entry.position[0] + px, entry.position[1] + py, entry.position[2] + pz] as const,
        halfExtents: [entry.halfExtents[0], entry.halfExtents[1], entry.halfExtents[2]] as const,
        intensity: entry.intensity,
        boxProjection: entry.boxProjection,
        generation: entry.completedGeneration,
      });
    }
    this.lastProbeTable = buildReflectionProbeTable(fallbackRows);
  }

  getProbeTable(): ReflectionProbeTable {
    return this.lastProbeTable;
  }

  /**
   * Returns the active inline planar reflection binding (`textureId`, 112B `uniformBufferId`,
   * mirrored `viewProjection`, plane equation, capture metadata, and receiver fade) for Group 2
   * slots 26..27 (`t_planar_reflection` + `u_planar_reflection`).
   */
  getActivePlanarReflectionBinding(
    cameraEntity?: number,
  ): ActivePlanarReflectionBinding | undefined {
    if (cameraEntity !== undefined) {
      return this.planarBindingsByCamera.get(cameraEntity) ?? this.activePlanarBinding;
    }
    return this.activePlanarBinding;
  }

  getActivePlanarBinding(cameraEntity?: number): ActivePlanarReflectionBinding | undefined {
    return this.getActivePlanarReflectionBinding(cameraEntity);
  }

  getStatus(): ReflectionSyncStatus {
    let activeProbeTextureId: TextureId | undefined;
    let activeProbeCount = 0;
    const cubeCaptures: ReflectionSyncStatus['cubeCaptures'][number][] = [];
    for (const entry of this.cubeEntries.values()) {
      const ext = entry.pmremAtlasTextureId !== undefined ? pmremExtent(entry.faceSize) : undefined;
      cubeCaptures.push({
        entity: entry.entity,
        kind: entry.kind,
        faceSize: entry.faceSize,
        capturedFaceMask: entry.capturedFaceMask,
        completedGeneration: entry.completedGeneration,
        textureId: entry.cubemapTextureId,
        ...(entry.rawCubeTextureId === undefined
          ? {}
          : { rawCubeTextureId: entry.rawCubeTextureId }),
        ...(ext === undefined ? {} : { pmremAtlasWidth: ext.width, pmremAtlasHeight: ext.height }),
        ...(entry.pmremArrayLayer === undefined ? {} : { pmremArrayLayer: entry.pmremArrayLayer }),
        ...(entry.kind === 'reflection-probe' ? { boxProjection: entry.boxProjection } : {}),
      });
      if (entry.kind === 'reflection-probe' && entry.completedGeneration > 0) {
        activeProbeCount += 1;
        activeProbeTextureId = entry.cubemapTextureId;
      }
    }
    return {
      planarActive: this.planar.active,
      planarCaptureCount: this.planar.captureCount,
      planarCapturedFacesThisFrame: this.planarCapturedFacesThisFrame,
      planarWidth: this.planar.width,
      planarHeight: this.planar.height,
      planarTextureId: this.planar.textureId,
      ...(this.planarUniformBufferId === undefined
        ? {}
        : { planarUniformBufferId: this.planarUniformBufferId }),
      cubeCaptures,
      activeProbeTextureId,
      activeProbeCount,
      ...(this.probeOwner === undefined ? {} : { pmremArrays: this.probeOwner.inspectArrays() }),
      probeTable: this.lastProbeTable,
    };
  }

  dispose(assets: KernelAssetApi & KernelOwnedAssetApi, host?: ReflectionHostAdapter): void {
    this.cubePmremRunner?.dispose();
    this.cubePmremRunner = undefined;
    this.probeOwner?.dispose();
    this.probeOwner = undefined;
    this.lastProbeTable = buildReflectionProbeTable([]);
    if (this.planar.textureId !== undefined || this.planarUniformBufferId !== undefined) {
      (host ?? this.lastPlanarHost)?.setScenePlanarReflection?.(0, 0);
    }
    this.lastPlanarHost = undefined;
    if (this.planar.textureId !== undefined) {
      assets.destroyTexture(this.planar.textureId);
      this.planar.textureId = undefined;
    }
    if (this.planarUniformBufferId !== undefined) {
      if (typeof assets.destroyBuffer === 'function') {
        assets.destroyBuffer(this.planarUniformBufferId);
      }
      this.planarUniformBufferId = undefined;
    }
    this.planar.active = false;
    this.planar.width = 0;
    this.planar.height = 0;
    this.planar.lastCaptureFrame = -1;
    this.planarCapturedFacesThisFrame = 0;
    this.activePlanarBinding = undefined;
    this.planarBindingsByCamera.clear();
    this.explicitPlanarStates.clear();
    this.planarFeature = undefined;
    this.planarFeatureEnabled = false;
    for (const entry of this.cubeEntries.values()) {
      destroyCubeEntryTextures(entry, assets);
    }
    this.cubeEntries.clear();
  }
}

export { EcsReflectionSync as KernelReflectionSync };
export type KernelReflectionHostAdapter = ReflectionHostAdapter;
export type KernelReflectionSyncContext = ReflectionCaptureFrameContext;
export type KernelActivePlanarReflectionBinding = ActivePlanarReflectionBinding;
export type ResolvedKernelRenderTarget = ResolvedReflectionRenderTarget;
