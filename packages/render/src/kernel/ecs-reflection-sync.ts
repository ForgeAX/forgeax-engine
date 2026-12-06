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
  type Result,
  TEXTURE_FORMAT_RGBA8_UNORM,
  TEXTURE_FORMAT_RGBA16_FLOAT,
  type TextureId,
} from '@forgeax/engine-render-kernel';
import { GlobalTransform, Transform } from '@forgeax/engine-scene';
import { Camera } from '../components/camera';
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
import type { EcsEnvFrameBinding } from './ecs-env-sync';
import { writePoseMatrixAt } from './ecs-extract';

const GPU_TEX_USAGE_RENDER_SAMPLE = 0x10 | 0x04 | 0x02 | 0x01;
const GPU_TEX_USAGE_SAMPLE_COPY_DST = 0x04 | 0x02;
const CUBE_READBACK_TICKET_BASE = 0x5200_0000;
const MAX_PROBE_FACE_SIZE = 128;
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
  readonly lights: readonly KernelStandardLightInput[];
  readonly skylight?: KernelStandardSkylightInput | undefined;
  readonly fog?: KernelStandardFogInput | undefined;
  readonly skybox?: KernelStandardSkyboxInput | undefined;
  readonly envBinding: EcsEnvFrameBinding;
  readonly frameNumber: number;
  readonly deltaSeconds?: number | undefined;
  readonly elapsedSeconds?: number | undefined;
}

export interface ReflectionHostAdapter {
  readonly hdrFormat: GPUTextureFormat;
  enablePlanarReflection(
    options?: PlanarReflectionKernelFeatureOptions,
  ): Result<PlanarReflectionKernelFeatureHandle, KernelError>;
  setFeatureEnabled(name: string, enabled: boolean): boolean;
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
    readonly postMipGenTextureIds?: readonly TextureId[] | undefined;
    readonly readbackTicketId?: number | undefined;
    readonly deltaSeconds?: number | undefined;
    readonly elapsedSeconds?: number | undefined;
  }): Result<unknown, KernelError>;
  readbackTicket(ticketId: number): Promise<Result<KernelReadbackResult, KernelError>>;
}

export interface ReflectionSyncStatus {
  readonly planarActive: boolean;
  readonly planarCaptureCount: number;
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
  }[];
  readonly activeProbeTextureId: TextureId | undefined;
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
  let denom = 0;
  for (let row = 0; row < 4; row++) {
    const qRow =
      cx * Number(invProj[row]) +
      cy * Number(invProj[4 + row]) +
      Number(invProj[8 + row]) +
      Number(invProj[12 + row]);
    denom += (clip[row] as number) * qRow;
  }
  if (!Number.isFinite(denom) || denom <= 1e-8) return false;
  const invDenom = 1 / denom;
  for (let col = 0; col < 4; col++) {
    projection[col * 4 + 2] = (clip[col] as number) * invDenom;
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

interface CubeCaptureEntry {
  readonly entity: number;
  readonly kind: 'cube-camera' | 'reflection-probe';
  faceSize: number;
  readonly position: [number, number, number];
  readonly halfExtents: [number, number, number];
  priority: number;
  intensity: number;
  lastVersion: number;
  pendingMask: number;
  capturedFaceMask: number;
  nextFaceCursor: number;
  completedGeneration: number;
  stagingRgb: Float32Array;
  cubemapTextureId: TextureId | undefined;
  cubemapMipCount: number;
  pendingFaceCount: number;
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
  private readonly cubeEntries = new Map<number, CubeCaptureEntry>();
  private readonly matScratch = new Float32Array(16);
  private readonly camWorldScratch = new Float32Array(16);
  private nextTicketId = CUBE_READBACK_TICKET_BASE;
  private disposed = false;

  /**
   * Synchronizes `PlanarReflection`, `CubeCamera`, and `ReflectionProbe` entities on `world`,
   * executes due offscreen capture passes, and returns the highest-priority probe IBL binding
   * (if any probe covers the display camera).
   */
  sync(
    world: World,
    assets: KernelAssetApi & KernelOwnedAssetApi,
    host: ReflectionHostAdapter,
    ctx: ReflectionCaptureFrameContext,
  ): EcsEnvFrameBinding {
    this.syncPlanarReflection(world, assets, host, ctx);
    this.syncCubeAndProbeEntities(world, assets, host, ctx);
    return this.selectActiveProbeBinding(ctx.camera.position);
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
    if (this.planarFeature !== undefined) {
      this.planarFeature.setReflection(undefined);
      if (this.planarFeatureEnabled) {
        host.setFeatureEnabled(this.planarFeature.featureName, false);
        this.planarFeatureEnabled = false;
      }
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

    if (this.planarFeature !== undefined && this.planarFeatureEnabled) {
      host.setFeatureEnabled(this.planarFeature.featureName, false);
      this.planarFeatureEnabled = false;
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
      mipLevelCount: this.planar.mipLevelCount,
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
  ): void {
    const q = world.query({
      read: [Camera, PlanarReflection],
      optional: [Transform, GlobalTransform],
    });
    if (!q.ok) {
      this.disablePlanar(host);
      return;
    }

    let found = false;
    q.value.forEach((row) => {
      if (found) return;
      const pr = row.get(PlanarReflection);
      found = true;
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

      this.executePlanarCaptureIfDue(pr, reflView, texId, capW, capH, host, ctx);
      this.bindPlanarFeature(pr, reflView, texId, host, ctx);
    });

    if (!found) {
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
    if (existing?.cubemapTextureId !== undefined) {
      assets.destroyTexture(existing.cubemapTextureId);
    }
    const created: CubeCaptureEntry = {
      entity,
      kind,
      faceSize,
      position: [0, 0, 0],
      halfExtents: [1, 1, 1],
      priority: 0,
      intensity: 1,
      lastVersion: -1,
      pendingMask: 0x3f,
      capturedFaceMask: 0,
      nextFaceCursor: 0,
      completedGeneration: 0,
      stagingRgb: new Float32Array(6 * faceSize * faceSize * 3),
      cubemapTextureId: undefined,
      cubemapMipCount: 1,
      pendingFaceCount: 0,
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
  ): void {
    if (entry.pendingMask === 0 || entry.pendingFaceCount > 0) return;
    const budget = Math.max(1, Math.min(6, faceBudget | 0));
    const views = buildForwardZCubeFaceViews(entry.position, near, far);
    let rendered = 0;

    const startCursor = entry.nextFaceCursor;
    for (let step = 0; step < 6 && rendered < budget; step++) {
      const faceIdx = (startCursor + step) % 6;
      const bit = 1 << faceIdx;
      if ((entry.pendingMask & bit) === 0) continue;
      const faceView = views[faceIdx];
      if (faceView === undefined) continue;

      const ticketId = this.nextTicketId++;
      const faceCam: KernelStandardCameraInput = {
        viewProj: faceView.viewProj,
        view: faceView.view,
        proj: faceView.projection,
        position: [entry.position[0], entry.position[1], entry.position[2]],
        clearColor: ctx.camera.clearColor,
        exposure: 1,
        tonemap: 'aces',
        fxaa: false,
      };
      const capRes = host.renderCaptureView({
        width: entry.faceSize,
        height: entry.faceSize,
        camera: faceCam,
        lights: ctx.lights,
        skylight: ctx.skylight,
        fog: ctx.fog,
        skybox: ctx.skybox,
        envBinding: {},
        readbackTicketId: ticketId,
        deltaSeconds: ctx.deltaSeconds,
        elapsedSeconds: ctx.elapsedSeconds,
      });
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
        const entry = this.getOrCreateCubeEntry(
          entity,
          'cube-camera',
          DEFAULT_CUBE_FACE_SIZE,
          assets,
        );
        writePoseMatrixAt(row.get(GlobalTransform), row.get(Transform), this.matScratch, 0);
        entry.position[0] = this.matScratch[12] ?? 0;
        entry.position[1] = this.matScratch[13] ?? 0;
        entry.position[2] = this.matScratch[14] ?? 0;
        const versionChanged = entry.lastVersion !== cc.requestVersion;
        if (
          cc.updateIntent === CUBE_CAMERA_UPDATE_CONTINUOUS ||
          (cc.updateIntent === CUBE_CAMERA_UPDATE_ON_DEMAND && versionChanged)
        ) {
          if (entry.pendingMask === 0) {
            entry.pendingMask = 0x3f;
          }
        }
        entry.lastVersion = cc.requestVersion;
        this.scheduleCubeFaces(entry, cc.near, cc.far, cc.faceBudget, assets, host, ctx);
      });
    }

    const probeQ = world.query({ read: [ReflectionProbe, Transform], optional: [GlobalTransform] });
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
        const versionChanged = entry.lastVersion !== rp.invalidationVersion;
        if (
          rp.updateIntent === REFLECTION_PROBE_UPDATE_CONTINUOUS ||
          (rp.updateIntent === REFLECTION_PROBE_UPDATE_ON_CHANGE && versionChanged)
        ) {
          if (entry.pendingMask === 0) {
            entry.pendingMask = 0x3f;
          }
        }
        entry.lastVersion = rp.invalidationVersion;
        this.scheduleCubeFaces(entry, 0.1, 200, 6, assets, host, ctx);
      });
    }

    for (const [entity, entry] of this.cubeEntries) {
      if (!live.has(entity)) {
        if (entry.cubemapTextureId !== undefined) {
          assets.destroyTexture(entry.cubemapTextureId);
        }
        this.cubeEntries.delete(entity);
      }
    }
  }

  private selectActiveProbeBinding(camPos: readonly [number, number, number]): EcsEnvFrameBinding {
    let best: CubeCaptureEntry | undefined;
    for (const entry of this.cubeEntries.values()) {
      if (entry.kind !== 'reflection-probe' || entry.cubemapTextureId === undefined) continue;
      const dx = Math.abs(camPos[0] - entry.position[0]);
      const dy = Math.abs(camPos[1] - entry.position[1]);
      const dz = Math.abs(camPos[2] - entry.position[2]);
      if (dx > entry.halfExtents[0] || dy > entry.halfExtents[1] || dz > entry.halfExtents[2]) {
        continue;
      }
      if (best === undefined || entry.priority > best.priority) {
        best = entry;
      }
    }
    if (best === undefined || best.cubemapTextureId === undefined) return {};
    return {
      envCubeTextureId: best.cubemapTextureId,
      envCubeIntensity: best.intensity,
      envCubeMipCount: best.cubemapMipCount,
      envCubePrefiltered: true,
    };
  }

  getStatus(): ReflectionSyncStatus {
    let activeProbeTextureId: TextureId | undefined;
    const cubeCaptures: ReflectionSyncStatus['cubeCaptures'][number][] = [];
    for (const entry of this.cubeEntries.values()) {
      cubeCaptures.push({
        entity: entry.entity,
        kind: entry.kind,
        faceSize: entry.faceSize,
        capturedFaceMask: entry.capturedFaceMask,
        completedGeneration: entry.completedGeneration,
        textureId: entry.cubemapTextureId,
      });
      if (entry.kind === 'reflection-probe' && entry.cubemapTextureId !== undefined) {
        activeProbeTextureId = entry.cubemapTextureId;
      }
    }
    return {
      planarActive: this.planar.active,
      planarCaptureCount: this.planar.captureCount,
      planarWidth: this.planar.width,
      planarHeight: this.planar.height,
      planarTextureId: this.planar.textureId,
      cubeCaptures,
      activeProbeTextureId,
    };
  }

  dispose(assets: KernelAssetApi & KernelOwnedAssetApi): void {
    this.disposed = true;
    if (this.planar.textureId !== undefined) {
      assets.destroyTexture(this.planar.textureId);
      this.planar.textureId = undefined;
    }
    this.planar.active = false;
    this.planar.width = 0;
    this.planar.height = 0;
    this.planar.lastCaptureFrame = -1;
    this.planarFeature = undefined;
    this.planarFeatureEnabled = false;
    for (const entry of this.cubeEntries.values()) {
      if (entry.cubemapTextureId !== undefined) {
        assets.destroyTexture(entry.cubemapTextureId);
      }
    }
    this.cubeEntries.clear();
  }
}
