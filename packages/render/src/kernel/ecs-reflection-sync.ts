// Automatic ECS `PlanarReflection`, `CubeCamera`, and `ReflectionProbe` runtime capture
// synchronization onto `KernelRenderHost` + `PlanarReflectionKernelFeature`.
//
// - PlanarReflection: computes exact Forward-Z [0, 1] reflected camera + Lengyel oblique
//   near-plane clip, renders the mirrored scene into a host-owned linear HDR 2D target on
//   the configured frame cadence, and binds it to `PlanarReflectionKernelFeature`.
// - CubeCamera & ReflectionProbe: schedules 6-face captures respecting updateIntent,
//   requestVersion/invalidationVersion, and per-frame faceBudget, asynchronously reads back
//   completed faces, builds GGX-prefiltered PMREM cubemaps, and binds active probe IBL.

import type { World } from '@forgeax/engine-ecs';
import {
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
  prefilterEnvironmentCubemapRgb32f,
  type RenderKernelExecutionTarget,
  type Result,
  TEXTURE_FORMAT_RGBA8_UNORM,
  TEXTURE_FORMAT_RGBA16_FLOAT,
  type TextureId,
} from '@forgeax/engine-render-kernel';
import { GlobalTransform, Transform } from '@forgeax/engine-scene';
import { Camera } from '../components/camera';
import { ClippingPlanes, extractClippingPlanes } from '../components/clipping-planes';
import {
  CUBE_CAMERA_FACE_ORDER,
  CUBE_CAMERA_UPDATE_CONTINUOUS,
  CUBE_CAMERA_UPDATE_ON_DEMAND,
  CubeCamera,
  type CubeCameraFace,
} from '../components/cube-camera';
import { PlanarReflection } from '../components/planar-reflection';
import {
  REFLECTION_PROBE_UPDATE_CONTINUOUS,
  REFLECTION_PROBE_UPDATE_ON_CHANGE,
  ReflectionProbe,
} from '../components/reflection-probe';
import { buildReflectionProbeTable, type ReflectionProbeTable } from '../reflection/gpu-table';
import type { PmremArrayPoolInspection } from '../reflection/pmrem-array';
import { DEFAULT_REFLECTION_PROBE_LIMITS } from '../reflection/projection';
import {
  type ActiveSceneReflectionProbe,
  ReflectionProbeRecordOwner,
} from '../reflection/record-owner';
import type { EcsEnvFrameBinding } from './ecs-env-sync';
import { writePoseMatrixAt } from './ecs-extract';

const GPU_TEX_USAGE_RENDER_SAMPLE = 0x10 | 0x04 | 0x02 | 0x01;
const GPU_TEX_USAGE_SAMPLE_COPY_DST = 0x04 | 0x02;
const CUBE_READBACK_TICKET_BASE = 0x5200_0000;
const MAX_PROBE_FACE_SIZE = DEFAULT_REFLECTION_PROBE_LIMITS.maxResolution;
const DEFAULT_CUBE_FACE_SIZE = 64;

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
  readonly width: number;
  readonly height: number;
  readonly camera: KernelStandardCameraInput;
  readonly cameraEntity?: number | undefined;
  readonly lights: readonly KernelStandardLightInput[];
  readonly skylight?: KernelStandardSkylightInput | undefined;
  readonly fog?: KernelStandardFogInput | undefined;
  readonly skybox?: KernelStandardSkyboxInput | undefined;
  readonly envBinding: EcsEnvFrameBinding;
  readonly frameNumber: number;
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
    readonly readbackTicketId?: number | undefined;
    readonly deltaSeconds?: number | undefined;
    readonly elapsedSeconds?: number | undefined;
  }): Result<unknown, KernelError>;
  readbackTicket(ticketId: number): Promise<Result<KernelReadbackResult, KernelError>>;
}

export interface ActivePlanarReflectionBinding {
  readonly textureId: TextureId;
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
  readonly cubeCaptures: readonly {
    readonly entity: number;
    readonly kind: 'cube-camera' | 'reflection-probe';
    readonly faceSize: number;
    readonly capturedFaceMask: number;
    readonly completedGeneration: number;
    readonly textureId: TextureId | undefined;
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

let srgbToLinearLut: Float32Array | undefined;

function getSrgbLut(): Float32Array {
  if (srgbToLinearLut !== undefined) return srgbToLinearLut;
  const lut = new Float32Array(256);
  for (let i = 0; i < 256; i++) {
    const c = i / 255;
    lut[i] = c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }
  srgbToLinearLut = lut;
  return lut;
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

function applyForwardZObliqueClip(
  projection: Float32Array,
  reflWorld: Float32Array,
  nx: number,
  ny: number,
  nz: number,
  biasedD: number,
): boolean {
  const isReverseZ = (projection[14] ?? 0) > 0;
  const invProj = kernelMat4Invert(projection, new Float32Array(16));
  const clip = new Float64Array(4);
  for (let col = 0; col < 4; col++) {
    const o = col * 4;
    clip[col] =
      nx * Number(reflWorld[o]) +
      ny * Number(reflWorld[o + 1]) +
      nz * Number(reflWorld[o + 2]) +
      biasedD * Number(reflWorld[o + 3]);
  }
  const c0 = clip[0] as number;
  const c1 = clip[1] as number;
  const cx = Math.sign(c0) || 1;
  const cy = Math.sign(c1) || 1;
  // Far-plane corner in clip space: z_ndc = 0 for Reverse-Z, z_ndc = 1 for Forward-Z.
  const farNdcZ = isReverseZ ? 0 : 1;
  let denom = 0;
  for (let row = 0; row < 4; row++) {
    const qRow =
      cx * Number(invProj[row]) +
      cy * Number(invProj[4 + row]) +
      farNdcZ * Number(invProj[8 + row]) +
      Number(invProj[12 + row]);
    denom += (clip[row] as number) * qRow;
  }
  if (!Number.isFinite(denom) || denom <= 1e-8) return false;
  const invDenom = 1 / denom;
  if (isReverseZ) {
    // Reverse-Z WebGPU [0, 1]: near clip plane is z_clip = w_clip (z_ndc = 1) on C·P = 0,
    // far plane is z_clip = 0 (z_ndc = 0) at Q, and geometry below the mirror (C·P < 0)
    // maps to z_ndc > 1 and is clipped by hardware.
    for (let col = 0; col < 4; col++) {
      projection[col * 4 + 2] = Number(projection[col * 4 + 3]) - (clip[col] as number) * invDenom;
    }
  } else {
    for (let col = 0; col < 4; col++) {
      projection[col * 4 + 2] = (clip[col] as number) * invDenom;
    }
  }
  return true;
}

/**
 * Computes a Forward-Z [0, 1] reflected camera view and Lengyel oblique near-plane projection
 * matching `KernelStandardSceneRenderer`'s right-handed WebGPU [0, 1] NDC convention.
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
  const clipBias = Number.isFinite(input.clipBias) && input.clipBias >= 0 ? input.clipBias : 0.001;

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
  const reflWorld = kernelMat4Invert(view, new Float32Array(16));
  const projection = widenPerspectiveProjection(input.projection, input.extraFovDegrees ?? 0);
  if (!applyForwardZObliqueClip(projection, reflWorld, nx, ny, nz, d - clipBias)) {
    return undefined;
  }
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

/** Strips aerial-perspective distance scaling for reflection probe atmosphere overrides. */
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
        ? { aerialPerspectiveDistanceScale: 0 }
        : { ...record.params, aerialPerspectiveDistanceScale: 0 },
    aerial: undefined,
  };
}

/** Builds the 6 Forward-Z [0, 1] cubemap face camera matrices (+X, -X, +Y, -Y, +Z, -Z). */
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
        const wx =
          (invVp[0] ?? 0) * xi + (invVp[4] ?? 0) * yi + (invVp[8] ?? 0) * zi + (invVp[12] ?? 0);
        const wy =
          (invVp[1] ?? 0) * xi + (invVp[5] ?? 0) * yi + (invVp[9] ?? 0) * zi + (invVp[13] ?? 0);
        const wz =
          (invVp[2] ?? 0) * xi + (invVp[6] ?? 0) * yi + (invVp[10] ?? 0) * zi + (invVp[14] ?? 0);
        const ww =
          (invVp[3] ?? 0) * xi + (invVp[7] ?? 0) * yi + (invVp[11] ?? 0) * zi + (invVp[15] ?? 0);
        if (!Number.isFinite(ww) || Math.abs(ww) <= 1e-6) return true;
        const invW = 1 / ww;
        if (nx * wx * invW + ny * wy * invW + nz * wz * invW + d <= 1e-4) {
          return true;
        }
      }
    }
  }
  return false;
}

function buildActivePlanarBinding(
  pr: {
    readonly distortion: number;
    readonly distanceFadeStartM: number;
    readonly distanceFadeEndM: number;
    readonly angleFadeStartDegrees: number;
    readonly angleFadeEndDegrees: number;
  },
  reflView: ForwardZPlanarView,
  texId: TextureId,
  mipLevelCount: number,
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
  wasVisible: boolean;
}

interface PlanarTargetState {
  textureId: TextureId | undefined;
  width: number;
  height: number;
  mipLevelCount: number;
  lastCaptureFrame: number;
  lastRequestVersion: number;
  captureCount: number;
  active: boolean;
}

interface PinnedCubeCaptureState {
  readonly lights: readonly KernelStandardLightInput[];
  readonly skylight?: KernelStandardSkylightInput | undefined;
  readonly fog?: KernelStandardFogInput | undefined;
  readonly skybox?: KernelStandardSkyboxInput | undefined;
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
  stagingRgb: Float32Array;
  cubemapTextureId: TextureId | undefined;
  cubemapMipCount: number;
  pendingFaceCount: number;
  pinned: PinnedCubeCaptureState | undefined;
}

function clampCubeResolution(raw: number): number {
  const base = Number.isFinite(raw) && raw > 0 ? Math.round(raw) : DEFAULT_CUBE_FACE_SIZE;
  const clamped = Math.max(16, Math.min(MAX_PROBE_FACE_SIZE, base));
  // Snap to power of two for clean PMREM mip chains.
  let p = 16;
  while (p * 2 <= clamped) p *= 2;
  return p;
}

function writeFaceRgbaToCubeRgb32f(
  rgba: Uint8Array,
  faceIndex: number,
  faceSize: number,
  dstRgb: Float32Array,
): void {
  const lut = getSrgbLut();
  const faceOffset = faceIndex * faceSize * faceSize * 3;
  for (let y = 0; y < faceSize; y++) {
    const srcRow = y * faceSize;
    const dstRow = faceOffset + y * faceSize * 3;
    for (let x = 0; x < faceSize; x++) {
      // Flip X to convert right-handed lookAt screen space into WebGPU texture_cube face UV.
      const srcIdx = (srcRow + (faceSize - 1 - x)) * 4;
      const dstIdx = dstRow + x * 3;
      dstRgb[dstIdx] = lut[(rgba[srcIdx] ?? 0) & 0xff] ?? 0;
      dstRgb[dstIdx + 1] = lut[(rgba[srcIdx + 1] ?? 0) & 0xff] ?? 0;
      dstRgb[dstIdx + 2] = lut[(rgba[srcIdx + 2] ?? 0) & 0xff] ?? 0;
    }
  }
}

/**
 * Runtime capture & synchronization manager for ECS `PlanarReflection`, `CubeCamera`, and
 * `ReflectionProbe` components on `KernelRenderHost`.
 */
export class EcsReflectionSync {
  private planarFeature: PlanarReflectionKernelFeatureHandle | undefined;
  private planarFeatureEnabled = false;
  private readonly planar: PlanarTargetState = {
    textureId: undefined,
    width: 0,
    height: 0,
    mipLevelCount: 1,
    lastCaptureFrame: -1,
    lastRequestVersion: -1,
    captureCount: 0,
    active: false,
  };
  private planarCapturedFacesThisFrame = 0;
  private activePlanarBinding: ActivePlanarReflectionBinding | undefined;
  private readonly planarBindingsByCamera = new Map<number, ActivePlanarReflectionBinding>();
  private readonly explicitPlanarStates = new Map<number, ExplicitPlanarTargetState>();
  private readonly cubeEntries = new Map<number, CubeCaptureEntry>();
  private probeOwner: ReflectionProbeRecordOwner | undefined;
  private lastProbeTable: ReflectionProbeTable = buildReflectionProbeTable([]);
  private readonly matScratch = new Float32Array(16);
  private readonly camWorldScratch = new Float32Array(16);
  private nextTicketId = CUBE_READBACK_TICKET_BASE;
  private disposed = false;

  /**
   * Synchronizes `PlanarReflection`, `CubeCamera`, and `ReflectionProbe` entities on `world`,
   * executes due offscreen capture passes, filters active probes on GPU into the PMREM 2D array,
   * and binds all active probes into `@group(2) @binding(18..19)` without overriding Skylight IBL.
   */
  sync(
    world: World,
    assets: KernelAssetApi & KernelOwnedAssetApi,
    host: ReflectionHostAdapter,
    ctx: ReflectionCaptureFrameContext,
    accumulatePlanarFaces = false,
  ): EcsEnvFrameBinding {
    this.syncPlanarReflection(world, assets, host, ctx, accumulatePlanarFaces);
    this.syncCubeAndProbeEntities(world, assets, host, ctx);
    return {};
  }

  syncPlanarOnly(
    world: World,
    assets: KernelAssetApi & KernelOwnedAssetApi,
    host: ReflectionHostAdapter,
    ctx: ReflectionCaptureFrameContext,
    accumulatePlanarFaces = true,
  ): void {
    this.syncPlanarReflection(world, assets, host, ctx, accumulatePlanarFaces);
  }

  resetBatchPlanarFaces(): void {
    this.planarCapturedFacesThisFrame = 0;
  }

  private ensurePlanarTexture(
    assets: KernelAssetApi & KernelOwnedAssetApi,
    width: number,
    height: number,
    hdrFormat: GPUTextureFormat,
    generateMipmaps: boolean,
  ): TextureId | undefined {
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
      usage: GPU_TEX_USAGE_RENDER_SAMPLE,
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

  private disablePlanar(host: ReflectionHostAdapter): void {
    this.planar.active = false;
    this.activePlanarBinding = undefined;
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
    const reg = host.enablePlanarReflection({ enabled: true });
    if (reg.ok) {
      this.planarFeature = reg.value;
      this.planarFeatureEnabled = true;
    }
  }

  private executePlanarCaptureIfDue(
    pr: {
      readonly updateIntervalFrames: number;
      readonly requestVersion: number;
      readonly captureCullMask: number;
      readonly clipBias: number;
    },
    reflView: ForwardZPlanarView,
    texId: TextureId,
    capW: number,
    capH: number,
    host: ReflectionHostAdapter,
    ctx: ReflectionCaptureFrameContext,
  ): void {
    const interval = Math.max(1, pr.updateIntervalFrames | 0);
    const due =
      this.planar.lastCaptureFrame < 0 ||
      this.planar.lastRequestVersion !== pr.requestVersion ||
      ctx.frameNumber - this.planar.lastCaptureFrame >= interval;
    if (!due) return;

    if (this.planarFeature !== undefined) {
      this.planarFeature.setReflection(undefined);
    }
    const displayMask = ctx.camera.cullMask ?? 0xffff_ffff;
    const captureMask = (displayMask & pr.captureCullMask) >>> 0 || displayMask;
    const clipOffset = Number.isFinite(pr.clipBias) && pr.clipBias > 0 ? pr.clipBias : 1e-4;
    const captureCam: KernelStandardCameraInput = {
      viewProj: reflView.viewProj,
      view: reflView.view,
      proj: reflView.projection,
      position: reflView.position,
      clearColor: ctx.camera.clearColor,
      exposure: ctx.camera.exposure ?? 1,
      tonemap: 'none',
      cullMask: captureMask,
      clippingPlane: [
        reflView.planeNormal[0],
        reflView.planeNormal[1],
        reflView.planeNormal[2],
        reflView.planeDistance - clipOffset,
      ],
      fogStartsAtMirror: true,
      fxaa: false,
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
      ...(this.planar.mipLevelCount > 1 ? { postMipGenTextureIds: [texId] } : {}),
      deltaSeconds: ctx.deltaSeconds,
      elapsedSeconds: ctx.elapsedSeconds,
    });
    if (capRes.ok) {
      this.planar.lastCaptureFrame = ctx.frameNumber;
      this.planar.lastRequestVersion = pr.requestVersion;
      this.planar.captureCount += 1;
      this.planarCapturedFacesThisFrame += 1;
    }
  }

  private bindPlanarFeature(
    pr: {
      readonly distortion: number;
      readonly distanceFadeStartM: number;
      readonly distanceFadeEndM: number;
      readonly angleFadeStartDegrees: number;
      readonly angleFadeEndDegrees: number;
    },
    reflView: ForwardZPlanarView,
    texId: TextureId,
    mipLevelCount: number,
    host: ReflectionHostAdapter,
    ctx: ReflectionCaptureFrameContext,
  ): void {
    if (this.planarFeature === undefined) {
      const reg = host.enablePlanarReflection({ enabled: true });
      if (reg.ok) {
        this.planarFeature = reg.value;
        this.planarFeatureEnabled = true;
      }
    }
    if (this.planarFeature === undefined) return;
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
    this.planar.active = true;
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
      this.planarBindingsByCamera.clear();
    }
    const q = world.query({
      read: [Camera, PlanarReflection],
      optional: [Transform, GlobalTransform, ClippingPlanes],
    });
    if (!q.ok) {
      this.explicitPlanarStates.clear();
      this.disablePlanar(host);
      return;
    }

    let foundScreen = false;
    const seenExplicit = new Set<number>();
    const targetCameraEntity = ctx.cameraEntity;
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
      if (explicitTarget !== undefined) {
        seenExplicit.add(row.entity);
        writePoseMatrixAt(row.get(GlobalTransform), row.get(Transform), this.camWorldScratch, 0);
        const aspect =
          cam.aspect > 0 ? cam.aspect : explicitTarget.width / Math.max(1, explicitTarget.height);
        const fov = cam.fov > 0 ? cam.fov : Math.PI / 3;
        const near = cam.near > 0 ? cam.near : 0.1;
        const far = cam.far > near ? cam.far : near + 100;
        const proj = kernelMat4Perspective(fov, aspect, near, far, new Float32Array(16));
        const reflView = buildForwardZPlanarReflectionView({
          world: this.camWorldScratch,
          projection: proj,
          plane: [Number(pr.normal[0]), Number(pr.normal[1]), Number(pr.normal[2]), pr.distance],
          clipBias: pr.clipBias,
          extraFovDegrees: pr.captureExtraFovDegrees,
        });
        const prev = this.explicitPlanarStates.get(row.entity);
        if (reflView === undefined) {
          if (prev !== undefined) prev.wasVisible = false;
          return;
        }
        const planeVisible = isPlaneVisibleInCameraFrustum(
          this.camWorldScratch,
          proj,
          reflView.planeNormal[0],
          reflView.planeNormal[1],
          reflView.planeNormal[2],
          reflView.planeDistance,
        );
        const interval = Math.max(1, pr.updateIntervalFrames | 0);
        const due =
          planeVisible &&
          (prev === undefined ||
            !prev.wasVisible ||
            prev.textureId !== explicitTarget.textureId ||
            prev.width !== explicitTarget.width ||
            prev.height !== explicitTarget.height ||
            prev.lastRequestVersion !== pr.requestVersion ||
            prev.lastClipSig !== clipSig ||
            ctx.frameNumber - prev.lastCaptureFrame >= interval);
        if (!planeVisible && prev !== undefined) {
          prev.wasVisible = false;
        }
        if (due) {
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
            clearColor: ctx.camera.clearColor,
            exposure: explicitTarget.format === 'rgba16float' ? 1 : (ctx.camera.exposure ?? 1),
            tonemap: 'none',
            cullMask: (displayMask & pr.captureCullMask) >>> 0 || displayMask,
            clippingPlane: [
              reflView.planeNormal[0],
              reflView.planeNormal[1],
              reflView.planeNormal[2],
              reflView.planeDistance - clipOffset,
            ],
            ...(userClipPlane === undefined ? {} : { clippingPlane1: userClipPlane }),
            fogStartsAtMirror: true,
            fxaa: false,
            skipAmbientOcclusion: true,
            skipTemporal: true,
            viewHistoryKey: `ecs.planar-capture:${row.entity}`,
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
            // Always pass explicit outputTextureFormats so external cubemap face captures take
            // the same direct-to-layer single-pass path regardless of whether host.outputFormat
            // matches explicitTarget.format (e.g. Linux rgba8unorm vs macOS bgra8unorm).
            outputTextureFormats: [explicitTarget.format],
            deltaSeconds: ctx.deltaSeconds,
            elapsedSeconds: ctx.elapsedSeconds,
          });
          if (capRes.ok) {
            this.explicitPlanarStates.set(row.entity, {
              textureId: explicitTarget.textureId,
              width: explicitTarget.width,
              height: explicitTarget.height,
              lastCaptureFrame: ctx.frameNumber,
              lastRequestVersion: pr.requestVersion,
              lastClipSig: clipSig,
              wasVisible: true,
            });
            this.planar.captureCount += 1;
            this.planarCapturedFacesThisFrame += 1;
          }
        }
        const binding = buildActivePlanarBinding(pr, reflView, explicitTarget.textureId, 1);
        this.planarBindingsByCamera.set(row.entity, binding);
        if (!foundScreen) {
          foundScreen = true;
          this.activePlanarBinding = binding;
          this.bindPlanarFeature(pr, reflView, explicitTarget.textureId, 1, host, ctx);
        }
        return;
      }
      if (foundScreen) return;
      foundScreen = true;
      writePoseMatrixAt(row.get(GlobalTransform), row.get(Transform), this.camWorldScratch, 0);
      const proj = ctx.camera.proj;
      if (proj === undefined || proj.length < 16) {
        this.disablePlanar(host);
        return;
      }
      const reflView = buildForwardZPlanarReflectionView({
        world: this.camWorldScratch,
        projection: proj,
        plane: [Number(pr.normal[0]), Number(pr.normal[1]), Number(pr.normal[2]), pr.distance],
        clipBias: pr.clipBias,
        extraFovDegrees: pr.captureExtraFovDegrees,
      });
      if (reflView === undefined) {
        this.disablePlanar(host);
        return;
      }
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
        this.disablePlanar(host);
        return;
      }

      const scale =
        Number.isFinite(pr.resolutionScale) && pr.resolutionScale > 0
          ? Math.min(1, pr.resolutionScale)
          : 1;
      const capW = Math.max(1, Math.round(ctx.width * scale));
      const capH = Math.max(1, Math.round(ctx.height * scale));
      const texId = this.ensurePlanarTexture(
        assets,
        capW,
        capH,
        host.hdrFormat,
        pr.generateMipmaps === true,
      );
      if (texId === undefined) {
        this.disablePlanar(host);
        return;
      }

      this.ensurePlanarFeatureInstalled(host);
      this.executePlanarCaptureIfDue(pr, reflView, texId, capW, capH, host, ctx);
      const binding = buildActivePlanarBinding(pr, reflView, texId, this.planar.mipLevelCount);
      this.activePlanarBinding = binding;
      this.planarBindingsByCamera.set(row.entity, binding);
      this.bindPlanarFeature(pr, reflView, texId, this.planar.mipLevelCount, host, ctx);
    });

    if (targetCameraEntity === undefined) {
      for (const entity of this.explicitPlanarStates.keys()) {
        if (!seenExplicit.has(entity)) this.explicitPlanarStates.delete(entity);
      }
    }

    if (!foundScreen) {
      this.disablePlanar(host);
    }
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
    if (existing?.rawCubeTextureId !== undefined) {
      assets.destroyTexture(existing.rawCubeTextureId);
    }
    if (
      existing?.cubemapTextureId !== undefined &&
      existing.cubemapTextureId !== existing.rawCubeTextureId
    ) {
      assets.destroyTexture(existing.cubemapTextureId);
    }
    if (existing !== undefined && kind === 'reflection-probe') {
      this.probeOwner?.releaseProbe(entity);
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
      stagingRgb:
        kind === 'cube-camera'
          ? new Float32Array(6 * faceSize * faceSize * 3)
          : new Float32Array(0),
      cubemapTextureId: undefined,
      cubemapMipCount: 1,
      pendingFaceCount: 0,
      pinned: undefined,
    };
    this.cubeEntries.set(entity, created);
    return created;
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
    if (entry.pendingMask === 0 || (explicitTarget === undefined && entry.pendingFaceCount > 0)) {
      return;
    }
    if (entry.capturedFaceMask === 0 && entry.pinned === undefined) {
      entry.pinned = {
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
        atmosphereSnapshot: host.snapshotAtmosphere?.(),
      };
    }
    const pinned = entry.pinned;
    const captureLights = pinned?.lights ?? ctx.lights;
    const captureSkylight = pinned !== undefined ? pinned.skylight : ctx.skylight;
    const captureFog = pinned !== undefined ? pinned.fog : ctx.fog;
    const captureSkybox = pinned !== undefined ? pinned.skybox : ctx.skybox;
    const budget =
      explicitTarget !== undefined && entry.kind === 'cube-camera'
        ? 1
        : Math.max(1, Math.min(6, faceBudget | 0));
    const views = buildForwardZCubeFaceViews(entry.position, near, far);
    let rendered = 0;

    const startCursor = entry.nextFaceCursor;
    for (let step = 0; step < 6 && rendered < budget; step++) {
      const faceIdx = (startCursor + step) % 6;
      const bit = 1 << faceIdx;
      if ((entry.pendingMask & bit) === 0) continue;
      const faceView = views[faceIdx];
      if (faceView === undefined) continue;

      const faceCam: KernelStandardCameraInput = {
        viewProj: faceView.viewProj,
        view: faceView.view,
        proj: faceView.projection,
        position: [entry.position[0], entry.position[1], entry.position[2]],
        clearColor: ctx.camera.clearColor,
        exposure: 1,
        tonemap: explicitTarget?.format === 'rgba16float' ? 'none' : 'aces',
        fxaa: false,
      };
      if (explicitTarget !== undefined) {
        let capRes: Result<unknown, KernelError>;
        if (pinned?.atmosphereSnapshot !== undefined) {
          host.pushAtmosphereOverride?.(
            entry.kind === 'reflection-probe'
              ? withoutProbeAerialPerspective(pinned.atmosphereSnapshot)
              : pinned.atmosphereSnapshot,
          );
        }
        try {
          capRes = host.renderCaptureView({
            width: explicitTarget.width,
            height: explicitTarget.height,
            camera: faceCam,
            lights: captureLights,
            skylight: captureSkylight,
            fog: captureFog,
            skybox: captureSkybox,
            envBinding: {},
            outputTextureId: explicitTarget.textureId,
            outputColorLayer: faceIdx,
            // Always pass explicit outputTextureFormats so external cubemap face captures take
            // the same direct-to-layer single-pass path regardless of whether host.outputFormat
            // matches explicitTarget.format (e.g. Linux rgba8unorm vs macOS bgra8unorm).
            outputTextureFormats: [explicitTarget.format],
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
          if (entry.kind === 'reflection-probe') {
            entry.needsPmremFilter = true;
          } else {
            entry.completedGeneration += 1;
          }
          entry.pinned = undefined;
        }
        continue;
      }

      const ticketId = this.nextTicketId++;
      let capRes: Result<unknown, KernelError>;
      if (pinned?.atmosphereSnapshot !== undefined) {
        host.pushAtmosphereOverride?.(
          entry.kind === 'reflection-probe'
            ? withoutProbeAerialPerspective(pinned.atmosphereSnapshot)
            : pinned.atmosphereSnapshot,
        );
      }
      try {
        capRes = host.renderCaptureView({
          width: entry.faceSize,
          height: entry.faceSize,
          camera: faceCam,
          lights: captureLights,
          skylight: captureSkylight,
          fog: captureFog,
          skybox: captureSkybox,
          envBinding: {},
          readbackTicketId: ticketId,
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
      entry.nextFaceCursor = (faceIdx + 1) % 6;
      entry.pendingFaceCount += 1;
      rendered += 1;

      const expectedSize = entry.faceSize;
      void host.readbackTicket(ticketId).then((rb) => {
        entry.pendingFaceCount = Math.max(0, entry.pendingFaceCount - 1);
        if (this.disposed || !rb.ok || entry.faceSize !== expectedSize) return;
        if (rb.value.width !== expectedSize || rb.value.height !== expectedSize) return;
        writeFaceRgbaToCubeRgb32f(rb.value.pixels, faceIdx, expectedSize, entry.stagingRgb);
        entry.capturedFaceMask |= bit;
        if (entry.capturedFaceMask === 0x3f) {
          this.promoteCubePmrem(entry, assets);
        }
      });
    }
  }

  private promoteCubePmrem(
    entry: CubeCaptureEntry,
    assets: KernelAssetApi & KernelOwnedAssetApi,
  ): void {
    const pmrem = prefilterEnvironmentCubemapRgb32f(entry.stagingRgb, entry.faceSize);
    const texRes = assets.createTexture(
      {
        width: pmrem.faceSize,
        height: pmrem.faceSize,
        format: TEXTURE_FORMAT_RGBA16_FLOAT,
        usage: GPU_TEX_USAGE_SAMPLE_COPY_DST,
        mipLevelCount: pmrem.mipCount,
        arrayLayerCount: 6,
        label: `ecs.${entry.kind}.pmrem.${entry.entity}`,
      },
      pmrem.data,
    );
    if (!texRes.ok) return;
    if (entry.cubemapTextureId !== undefined) {
      assets.destroyTexture(entry.cubemapTextureId);
    }
    entry.cubemapTextureId = texRes.value;
    entry.cubemapMipCount = pmrem.mipCount;
    entry.completedGeneration += 1;
  }

  private syncCubeAndProbeEntities(
    world: World,
    assets: KernelAssetApi & KernelOwnedAssetApi,
    host: ReflectionHostAdapter,
    ctx: ReflectionCaptureFrameContext,
  ): void {
    const live = new Set<number>();

    const cubeQ = world.query({ read: [CubeCamera, Transform], optional: [GlobalTransform] });
    if (cubeQ.ok) {
      cubeQ.value.forEach((row) => {
        const entity = Number(row.entity);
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
          entry.pinned = undefined;
        } else if (cc.updateIntent === CUBE_CAMERA_UPDATE_CONTINUOUS && entry.pendingMask === 0) {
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
      });
    }

    const probeQ = world.query({ read: [ReflectionProbe, Transform], optional: [GlobalTransform] });
    const gpuProbes = assets.sceneLighting;
    if (
      host.kernel !== undefined &&
      gpuProbes?.setReflectionProbes !== undefined &&
      this.probeOwner === undefined &&
      probeQ.ok
    ) {
      let hasAnyProbe = false;
      probeQ.value.forEach(() => {
        hasAnyProbe = true;
      });
      if (hasAnyProbe) {
        this.probeOwner = new ReflectionProbeRecordOwner(
          host.kernel,
          assets,
          gpuProbes,
          host.hdrFormat,
        );
      }
    }
    const probeRows: { readonly entry: CubeCaptureEntry; readonly faceSize: number }[] = [];
    if (probeQ.ok) {
      probeQ.value.forEach((row) => {
        const entity = Number(row.entity);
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
        probeRows.push({ entry, faceSize });
      });
    }

    // GPU-direct ReflectionProbe capture (zero CPU readback) + bounded GPU PMREM array prefiltering.
    // Each frame completes at most one probe unit of work (either one raw face capture or one
    // PMREM filter step of PMREM_FACES_PER_STEP faces) so Frame 0 never stalls software Vulkan.
    if (this.probeOwner?.ready && gpuProbes !== undefined) {
      let probeWorkBudget = 1;
      for (const { entry, faceSize } of probeRows) {
        if (probeWorkBudget <= 0) break;
        if (
          entry.rawCubeTextureId === undefined ||
          !entry.needsPmremFilter ||
          entry.capturedFaceMask !== 0x3f
        ) {
          continue;
        }
        const step = this.probeOwner.stepFilterProbeFromRawCube(
          entry.entity,
          entry.rawCubeTextureId,
          faceSize,
          probeRows.length,
          entry.completedGeneration + 1,
        );
        if (step.status === 'busy') continue;
        probeWorkBudget -= 1;
        if (step.status === 'complete') {
          entry.pmremArrayLayer = step.layer.baseArrayLayer;
          entry.cubemapTextureId = entry.rawCubeTextureId;
          entry.completedGeneration += 1;
          entry.needsPmremFilter = false;
        } else if (step.status === 'failed') {
          entry.needsPmremFilter = false;
        }
      }
      for (const { entry, faceSize } of probeRows) {
        if (probeWorkBudget <= 0) break;
        if (entry.pendingMask === 0) continue;
        if (entry.rawCubeTextureId === undefined) {
          const fmtCode =
            host.hdrFormat === 'rgba16float'
              ? TEXTURE_FORMAT_RGBA16_FLOAT
              : TEXTURE_FORMAT_RGBA8_UNORM;
          const created = assets.createTexture({
            width: faceSize,
            height: faceSize,
            arrayLayerCount: 6,
            format: fmtCode,
            usage: GPU_TEX_USAGE_RENDER_SAMPLE,
            label: `ecs.reflection-probe.raw.${entry.entity}`,
          });
          if (created.ok) {
            entry.rawCubeTextureId = created.value;
          }
        }
        if (entry.rawCubeTextureId !== undefined) {
          const beforeMask = entry.pendingMask;
          this.scheduleCubeFaces(entry, 0.1, 200, 1, assets, host, ctx, {
            textureId: entry.rawCubeTextureId,
            width: faceSize,
            height: faceSize,
            format: host.hdrFormat,
          });
          if (entry.pendingMask !== beforeMask) {
            probeWorkBudget -= 1;
          }
        }
      }
    } else {
      // Headless mock-asset path (no RHI device): track 6-face captures without GPU PMREM array.
      for (const { entry, faceSize } of probeRows) {
        if (entry.stagingRgb.length !== 6 * faceSize * faceSize * 3) {
          entry.stagingRgb = new Float32Array(6 * faceSize * faceSize * 3);
        }
        this.scheduleCubeFaces(entry, 0.1, 200, 6, assets, host, ctx);
      }
    }

    for (const [entity, entry] of this.cubeEntries) {
      if (!live.has(entity)) {
        if (entry.kind === 'reflection-probe') {
          this.probeOwner?.releaseProbe(entity);
        }
        if (entry.rawCubeTextureId !== undefined) {
          assets.destroyTexture(entry.rawCubeTextureId);
        }
        if (
          entry.cubemapTextureId !== undefined &&
          entry.cubemapTextureId !== entry.rawCubeTextureId
        ) {
          assets.destroyTexture(entry.cubemapTextureId);
        }
        this.cubeEntries.delete(entity);
      }
    }

    if (this.probeOwner !== undefined) {
      const activeProbes: ActiveSceneReflectionProbe[] = [];
      for (const entry of this.cubeEntries.values()) {
        if (entry.kind !== 'reflection-probe' || entry.completedGeneration === 0) continue;
        activeProbes.push({
          entityKey: entry.entity,
          center: [entry.position[0], entry.position[1], entry.position[2]],
          halfExtents: [entry.halfExtents[0], entry.halfExtents[1], entry.halfExtents[2]],
          intensity: entry.intensity,
          priority: entry.priority,
          boxProjection: entry.boxProjection,
          generation: entry.completedGeneration,
        });
      }
      this.lastProbeTable = this.probeOwner.publishActiveProbes(activeProbes);
    } else {
      const fallbackRows = [];
      let idx = 0;
      const sorted = [...this.cubeEntries.values()]
        .filter((e) => e.kind === 'reflection-probe' && e.completedGeneration > 0)
        .sort((a, b) =>
          b.priority !== a.priority ? b.priority - a.priority : a.entity - b.entity,
        );
      for (const entry of sorted) {
        fallbackRows.push({
          index: idx++,
          entityKey: entry.entity,
          center: [entry.position[0], entry.position[1], entry.position[2]] as const,
          halfExtents: [entry.halfExtents[0], entry.halfExtents[1], entry.halfExtents[2]] as const,
          intensity: entry.intensity,
          boxProjection: entry.boxProjection,
          generation: entry.completedGeneration,
        });
      }
      this.lastProbeTable = buildReflectionProbeTable(fallbackRows);
    }
  }

  getProbeTable(): ReflectionProbeTable {
    return this.lastProbeTable;
  }

  getActivePlanarBinding(cameraEntity?: number): ActivePlanarReflectionBinding | undefined {
    if (cameraEntity !== undefined) {
      return this.planarBindingsByCamera.get(cameraEntity) ?? this.activePlanarBinding;
    }
    return this.activePlanarBinding;
  }

  getStatus(): ReflectionSyncStatus {
    let activeProbeTextureId: TextureId | undefined;
    let activeProbeCount = 0;
    const cubeCaptures: ReflectionSyncStatus['cubeCaptures'][number][] = [];
    for (const entry of this.cubeEntries.values()) {
      cubeCaptures.push({
        entity: entry.entity,
        kind: entry.kind,
        faceSize: entry.faceSize,
        capturedFaceMask: entry.capturedFaceMask,
        completedGeneration: entry.completedGeneration,
        textureId: entry.cubemapTextureId,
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
      cubeCaptures,
      activeProbeTextureId,
      activeProbeCount,
      ...(this.probeOwner === undefined ? {} : { pmremArrays: this.probeOwner.inspectArrays() }),
      probeTable: this.lastProbeTable,
    };
  }

  dispose(assets: KernelAssetApi & KernelOwnedAssetApi): void {
    this.disposed = true;
    this.probeOwner?.dispose();
    this.probeOwner = undefined;
    this.lastProbeTable = buildReflectionProbeTable([]);
    if (this.planar.textureId !== undefined) {
      assets.destroyTexture(this.planar.textureId);
      this.planar.textureId = undefined;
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
      if (entry.rawCubeTextureId !== undefined) {
        assets.destroyTexture(entry.rawCubeTextureId);
      }
      if (
        entry.cubemapTextureId !== undefined &&
        entry.cubemapTextureId !== entry.rawCubeTextureId
      ) {
        assets.destroyTexture(entry.cubemapTextureId);
      }
    }
    this.cubeEntries.clear();
  }
}
