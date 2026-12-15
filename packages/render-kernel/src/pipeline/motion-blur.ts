import { PIPELINE_WGSL_ASSETS } from '@forgeax/engine-shader';
// Camera-reprojection + moving-object velocity Motion Blur pass on KernelRenderGraph.
// Executes in linear HDR immediately after TAA/TSR resolve and before post-scene-color-half / Bloom / Tonemap,
// using per-frame uniform ring writes so steady-state frames allocate zero GPU resources.
// Compute tile-summary + reconstruct is gated strictly on `supportsCompute && supportsStorageTexture`;
// WebGL2 / non-compute runs the 3-pass raster fragment tile-max -> neighbor-max -> gather pipeline.

import { MOTION_BLUR_COMPUTE_SCENE_VELOCITY_WGSL } from '@forgeax/engine-shader';
import { COLOR_DOMAIN_LINEAR_HDR } from '../command-stream.js';
import type { KernelAssetApi } from '../contract.js';
import { type KernelError, ok, type Result } from '../errors.js';
import type {
  KernelGraphTextureHandle,
  KernelGraphTextureRef,
  KernelRenderGraphBuilderLike,
  MutableKernelPipelineTargets,
} from '../graph/types.js';
import type { BindingSetId, BufferId, ShaderProgramId } from '../handles.js';
import {
  SCENE_VELOCITY_DEPTH_EXTRA_KEY,
  SCENE_VELOCITY_EXTRA_KEY,
} from './features/scene-velocity-feature.js';
import { kernelMat4Invert } from './math.js';
import type {
  KernelStandardCameraInput,
  KernelStandardMotionBlurInput,
  KernelStandardPipelineFrame,
} from './types.js';

export const MOTION_BLUR_MAX_OBJECTS = 32;
export const MOTION_BLUR_TILE_GRID_DIM = 16;
export const MOTION_BLUR_TILE_COUNT = MOTION_BLUR_TILE_GRID_DIM * MOTION_BLUR_TILE_GRID_DIM;
// inv_curr_vp(16) + prev_vp(16) + params(4) + screen(4) + obj_bounds(32*4) + obj_vel_depth(32*4) + tile_masks(64*4 u32) + depth_params(4)
const MOTION_BLUR_TILE_MASKS_OFFSET_U32 = 40 + MOTION_BLUR_MAX_OBJECTS * 8;
export const MOTION_BLUR_DEPTH_PARAMS_OFFSET_F32 =
  MOTION_BLUR_TILE_MASKS_OFFSET_U32 + MOTION_BLUR_TILE_COUNT;
export const MOTION_BLUR_UBO_FLOATS = MOTION_BLUR_DEPTH_PARAMS_OFFSET_F32 + 4;
export const MOTION_BLUR_UBO_BYTES = MOTION_BLUR_UBO_FLOATS * 4;

const RASTER_TILE_SCALE = 1 / 16;

export interface MotionBlurCapabilityOptions {
  readonly supportsCompute?: boolean | undefined;
  readonly supportsStorageTexture?: boolean | undefined;
  readonly rg16floatRenderable?: boolean | undefined;
}

const MOTION_BLUR_UNIFORM_HEADER_WGSL = PIPELINE_WGSL_ASSETS['motion_blur/001']
  .replaceAll('__FX_TPL_0__', String(MOTION_BLUR_MAX_OBJECTS))
  .replaceAll('__FX_TPL_1__', String(MOTION_BLUR_MAX_OBJECTS))
  .replaceAll('__FX_TPL_2__', String(MOTION_BLUR_TILE_COUNT / 4));

function buildMotionBlurHelpersWgsl(): string {
  return PIPELINE_WGSL_ASSETS['motion_blur/002']
    .replaceAll('__FX_TPL_0__', String(MOTION_BLUR_TILE_GRID_DIM))
    .replaceAll('__FX_TPL_1__', String(MOTION_BLUR_TILE_GRID_DIM - 1))
    .replaceAll('__FX_TPL_2__', String(MOTION_BLUR_TILE_GRID_DIM));
}

function buildMotionBlurTileMaxWgsl(msaaDepth: boolean): string {
  const depthType = msaaDepth ? 'texture_depth_multisampled_2d' : 'texture_depth_2d';
  const depthDims = msaaDepth
    ? 'vec2<i32>(textureDimensions(t_depth))'
    : 'vec2<i32>(textureDimensions(t_depth, 0))';
  return PIPELINE_WGSL_ASSETS['motion_blur/003']
    .replaceAll('__FX_TPL_0__', String(MOTION_BLUR_UNIFORM_HEADER_WGSL))
    .replaceAll('__FX_TPL_1__', String(depthType))
    .replaceAll('__FX_TPL_2__', String(buildMotionBlurHelpersWgsl()))
    .replaceAll('__FX_TPL_3__', String(depthDims));
}

function buildMotionBlurNeighborMaxWgsl(): string {
  return PIPELINE_WGSL_ASSETS['motion_blur/004'].replaceAll(
    '__FX_TPL_0__',
    String(MOTION_BLUR_UNIFORM_HEADER_WGSL),
  );
}

function buildMotionBlurGatherWgsl(msaaDepth: boolean): string {
  const depthType = msaaDepth ? 'texture_depth_multisampled_2d' : 'texture_depth_2d';
  const depthDims = msaaDepth
    ? 'vec2<i32>(textureDimensions(t_depth))'
    : 'vec2<i32>(textureDimensions(t_depth, 0))';
  return PIPELINE_WGSL_ASSETS['motion_blur/005']
    .replaceAll('__FX_TPL_0__', String(MOTION_BLUR_UNIFORM_HEADER_WGSL))
    .replaceAll('__FX_TPL_1__', String(depthType))
    .replaceAll('__FX_TPL_2__', String(buildMotionBlurHelpersWgsl()))
    .replaceAll('__FX_TPL_3__', String(depthDims));
}

export interface MotionBlurFrameHandles {
  readonly shader: ShaderProgramId | 0;
  readonly msaaShader: ShaderProgramId | 0;
  readonly rasterTileMaxShader: ShaderProgramId | 0;
  readonly rasterTileMaxMsaaShader: ShaderProgramId | 0;
  readonly rasterNeighborMaxShader: ShaderProgramId | 0;
  readonly uboBytes: Uint8Array;
  readonly computeTileShader: ShaderProgramId | 0;
  readonly computeReconstructShader: ShaderProgramId | 0;
  readonly computeTileBuf: BufferId | 0;
  readonly computeParamsBytes: Uint8Array;
  readonly velocityViewBytes: Uint8Array | undefined;
}

const EMPTY_UBO_BYTES = new Uint8Array(MOTION_BLUR_UBO_BYTES);
const EMPTY_COMPUTE_PARAMS_BYTES = new Uint8Array(48);

export const EMPTY_MOTION_BLUR_HANDLES: MotionBlurFrameHandles = Object.freeze({
  shader: 0,
  msaaShader: 0,
  rasterTileMaxShader: 0,
  rasterTileMaxMsaaShader: 0,
  rasterNeighborMaxShader: 0,
  uboBytes: EMPTY_UBO_BYTES,
  computeTileShader: 0,
  computeReconstructShader: 0,
  computeTileBuf: 0,
  computeParamsBytes: EMPTY_COMPUTE_PARAMS_BYTES,
  velocityViewBytes: undefined,
});

/**
 * Packs Reverse-Z linearization coefficients for finite Reverse-Z, infinite Reverse-Z
 * (`far === Infinity` or `far <= near` -> `p14 = near, p10 = 0`), and orthographic Reverse-Z.
 */
export function packMotionBlurDepthParams(
  camera: KernelStandardCameraInput,
  outF32: Float32Array,
  offset = MOTION_BLUR_DEPTH_PARAMS_OFFSET_F32,
): void {
  if (outF32.length < offset + 4) return;
  const near =
    camera.near !== undefined && Number.isFinite(camera.near) && camera.near > 0
      ? Math.max(1e-4, camera.near)
      : 0.1;
  if (camera.projection === 'orthographic') {
    const safeFar =
      camera.far !== undefined && Number.isFinite(camera.far) && camera.far > near
        ? camera.far
        : near + 1000;
    outF32[offset] = near;
    outF32[offset + 1] = safeFar;
    outF32[offset + 2] = 1.0;
    outF32[offset + 3] = 0.0;
    return;
  }
  const proj = camera.proj;
  if (
    proj !== undefined &&
    proj.length >= 16 &&
    Math.abs(proj[11] ?? 0) > 0.5 &&
    Number.isFinite(proj[10]) &&
    Number.isFinite(proj[14]) &&
    (proj[14] as number) > 0
  ) {
    outF32[offset] = proj[14] as number;
    outF32[offset + 1] = Math.max(0, proj[10] as number);
    outF32[offset + 2] = 0.0;
    outF32[offset + 3] = 0.0;
    return;
  }
  const far = camera.far;
  if (far === undefined || !Number.isFinite(far) || far <= near) {
    // Infinite Reverse-Z: deviceZ = near / viewZ -> viewZ = near / deviceZ.
    outF32[offset] = near;
    outF32[offset + 1] = 0.0;
    outF32[offset + 2] = 0.0;
    outF32[offset + 3] = 0.0;
    return;
  }
  const invSpan = 1 / (far - near);
  outF32[offset] = far * near * invSpan;
  outF32[offset + 1] = near * invSpan;
  outF32[offset + 2] = 0.0;
  outF32[offset + 3] = 0.0;
}

/** CPU mirror of WGSL `linearize_reverse_z` for deterministic testing of finite/infinite Reverse-Z. */
export function linearizeMotionBlurReverseZ(
  deviceZ: number,
  depthParams: readonly [number, number, number, number],
): number {
  if (deviceZ <= 0) return 1e6;
  if (depthParams[2] > 0.5) {
    const t = deviceZ < 0 ? 0 : deviceZ > 1 ? 1 : deviceZ;
    return depthParams[1] + (depthParams[0] - depthParams[1]) * t;
  }
  return depthParams[0] / Math.max(deviceZ + depthParams[1], 1e-6);
}

function hasViewProjChanged(currVp: Float32Array, prevVp: Float32Array): boolean {
  if (prevVp === currVp) return false;
  for (let i = 0; i < 16; i++) {
    if (Math.abs((prevVp[i] as number) - (currVp[i] as number)) > 1e-6) return true;
  }
  return false;
}

function classifyMovingObjectTiles(
  outF32: Float32Array,
  tileMasks: Uint32Array,
  objs: NonNullable<KernelStandardMotionBlurInput['movingObjects']>,
  safeW: number,
  safeH: number,
  maxRadiusPx: number,
  velocityScale: number,
): void {
  const count = Math.min(objs.length, MOTION_BLUR_MAX_OBJECTS);
  const boundsBase = 40;
  const velBase = boundsBase + MOTION_BLUR_MAX_OBJECTS * 4;
  const padU = maxRadiusPx / safeW;
  const padV = maxRadiusPx / safeH;
  const maxTile = MOTION_BLUR_TILE_GRID_DIM - 1;
  const clampTile = (u: number): number =>
    Math.max(0, Math.min(maxTile, Math.floor(u * MOTION_BLUR_TILE_GRID_DIM)));
  for (let i = 0; i < count; i++) {
    const o = objs[i];
    if (o === undefined) continue;
    const [minU, minV, maxU, maxV] = o.boundsUv;
    const bOff = boundsBase + i * 4;
    outF32[bOff] = minU;
    outF32[bOff + 1] = minV;
    outF32[bOff + 2] = maxU;
    outF32[bOff + 3] = maxV;
    const vOff = velBase + i * 4;
    outF32[vOff] = o.velUv[0];
    outF32[vOff + 1] = o.velUv[1];
    outF32[vOff + 2] = o.depthRange[0];
    outF32[vOff + 3] = o.depthRange[1];
    if (maxU < 0 || maxV < 0 || minU > 1 || minV > 1) continue;
    const speedPx = Math.hypot(o.velUv[0] * safeW, o.velUv[1] * safeH) * velocityScale;
    if (speedPx < 1e-4) continue;
    const tx0 = clampTile(minU - padU);
    const ty0 = clampTile(minV - padV);
    const tx1 = clampTile(maxU + padU);
    const ty1 = clampTile(maxV + padV);
    const bit = (1 << i) >>> 0;
    for (let ty = ty0; ty <= ty1; ty++) {
      const rowOff = ty * MOTION_BLUR_TILE_GRID_DIM;
      for (let tx = tx0; tx <= tx1; tx++) {
        tileMasks[rowOff + tx] = ((tileMasks[rowOff + tx] ?? 0) | bit) >>> 0;
      }
    }
  }
}

export function packMotionBlurUniform(
  camera: KernelStandardCameraInput,
  mb: KernelStandardMotionBlurInput,
  width: number,
  height: number,
  outF32: Float32Array,
  outTileMasksU32?: Uint32Array,
): void {
  outF32.fill(0);
  const currVp = camera.unjitteredViewProj ?? camera.viewProj;
  kernelMat4Invert(currVp, outF32);
  const prevVp =
    mb.prevViewProj !== undefined && mb.prevViewProj.length >= 16 ? mb.prevViewProj : currVp;
  outF32.set(prevVp, 16);
  const cameraMoving = hasViewProjChanged(currVp, prevVp);
  const shutterFrac = Math.max(0, mb.shutterAngle) / 360;
  const targetFps = Math.max(1, mb.targetFps > 0 ? mb.targetFps : 60);
  const dt = Math.max(1 / 240, Math.min(0.1, mb.deltaSeconds > 0 ? mb.deltaSeconds : 1 / 60));
  const velocityScale = Math.min(4, shutterFrac * (1 / Math.max(dt * targetFps, 0.25)));
  const safeW = Math.max(1, width);
  const safeH = Math.max(1, height);
  const maxRadiusPx = Math.max(1, mb.maxRadiusPixels);
  outF32[32] = velocityScale;
  outF32[33] = maxRadiusPx;
  outF32[34] = Math.max(4, Math.min(16, Math.round(mb.sampleCount)));
  outF32[35] = cameraMoving ? 1 : 0;
  outF32[36] = safeW;
  outF32[37] = safeH;
  outF32[38] = 1 / safeW;
  outF32[39] = 1 / safeH;
  const tileMasks =
    outTileMasksU32 ??
    new Uint32Array(
      outF32.buffer,
      outF32.byteOffset + MOTION_BLUR_TILE_MASKS_OFFSET_U32 * 4,
      MOTION_BLUR_TILE_COUNT,
    );
  const objs = mb.movingObjects;
  if (objs !== undefined && objs.length > 0) {
    classifyMovingObjectTiles(outF32, tileMasks, objs, safeW, safeH, maxRadiusPx, velocityScale);
  }
  packMotionBlurDepthParams(camera, outF32, MOTION_BLUR_DEPTH_PARAMS_OFFSET_F32);
}

function packComputeMotionBlurParams(
  camera: KernelStandardCameraInput,
  mb: KernelStandardMotionBlurInput,
  outU32: Uint32Array,
  outF32: Float32Array,
): void {
  const targetFps = Math.max(1, mb.targetFps > 0 ? mb.targetFps : 60);
  const dt = Math.max(1 / 240, Math.min(0.1, mb.deltaSeconds > 0 ? mb.deltaSeconds : 1 / 60));
  const exposureScale = Math.min(4, 1 / Math.max(dt * targetFps, 0.25));
  outU32.fill(0);
  outF32[0] = mb.shutterAngle;
  outF32[1] = Math.max(1, mb.maxRadiusPixels);
  outU32[2] = Math.max(4, Math.min(16, Math.round(mb.sampleCount)));
  outU32[3] = 0; // reset
  outF32[4] = targetFps;
  outF32[5] = exposureScale;
  outF32[6] = dt;
  outU32[7] = 0; // flags
  const jNdc = camera.jitterNdc;
  outF32[8] = jNdc !== undefined ? jNdc[0] * 0.5 : 0;
  outF32[9] = jNdc !== undefined ? -jNdc[1] * 0.5 : 0;
}

export class MotionBlurResources {
  private readonly assets: KernelAssetApi;
  private readonly hdrFormat: GPUTextureFormat;
  private supportsCompute: boolean;
  private supportsStorageTexture: boolean;
  private rg16floatRenderable: boolean;
  private shader: ShaderProgramId | 0 = 0;
  private msaaShader: ShaderProgramId | 0 = 0;
  private rasterTileMaxShader: ShaderProgramId | 0 = 0;
  private rasterTileMaxMsaaShader: ShaderProgramId | 0 = 0;
  private rasterNeighborMaxShader: ShaderProgramId | 0 = 0;
  private rasterTileFormat: GPUTextureFormat | undefined;
  private computeTileShader: ShaderProgramId | 0 = 0;
  private computeReconstructShader: ShaderProgramId | 0 = 0;
  private computeTileBuf: BufferId | 0 = 0;
  private computeTileCapBytes = 0;
  private velocityViewProvider: (() => Uint8Array | undefined) | undefined;
  private readonly uboF32 = new Float32Array(MOTION_BLUR_UBO_FLOATS);
  private readonly uboTileMasksU32 = new Uint32Array(
    this.uboF32.buffer,
    this.uboF32.byteOffset + MOTION_BLUR_TILE_MASKS_OFFSET_U32 * 4,
    MOTION_BLUR_TILE_COUNT,
  );
  private readonly uboBytes = new Uint8Array(this.uboF32.buffer);
  private readonly computeParamsU32 = new Uint32Array(12); // 48 bytes
  private readonly computeParamsF32 = new Float32Array(this.computeParamsU32.buffer);
  private readonly computeParamsBytes = new Uint8Array(this.computeParamsU32.buffer);
  private readonly reusableFrameHandles: {
    shader: ShaderProgramId | 0;
    msaaShader: ShaderProgramId | 0;
    rasterTileMaxShader: ShaderProgramId | 0;
    rasterTileMaxMsaaShader: ShaderProgramId | 0;
    rasterNeighborMaxShader: ShaderProgramId | 0;
    uboBytes: Uint8Array;
    computeTileShader: ShaderProgramId | 0;
    computeReconstructShader: ShaderProgramId | 0;
    computeTileBuf: BufferId | 0;
    computeParamsBytes: Uint8Array;
    velocityViewBytes: Uint8Array | undefined;
  } = {
    shader: 0,
    msaaShader: 0,
    rasterTileMaxShader: 0,
    rasterTileMaxMsaaShader: 0,
    rasterNeighborMaxShader: 0,
    uboBytes: this.uboBytes,
    computeTileShader: 0,
    computeReconstructShader: 0,
    computeTileBuf: 0,
    computeParamsBytes: this.computeParamsBytes,
    velocityViewBytes: undefined,
  };

  constructor(
    assets: KernelAssetApi,
    hdrFormat: GPUTextureFormat,
    capabilities?: MotionBlurCapabilityOptions,
  ) {
    this.assets = assets;
    this.hdrFormat = hdrFormat;
    this.supportsCompute = capabilities?.supportsCompute ?? true;
    this.supportsStorageTexture = capabilities?.supportsStorageTexture ?? this.supportsCompute;
    this.rg16floatRenderable = capabilities?.rg16floatRenderable ?? true;
  }

  setCapabilities(capabilities: MotionBlurCapabilityOptions): void {
    if (capabilities.supportsCompute !== undefined) {
      this.supportsCompute = capabilities.supportsCompute;
    }
    if (capabilities.supportsStorageTexture !== undefined) {
      this.supportsStorageTexture = capabilities.supportsStorageTexture;
    }
    if (capabilities.rg16floatRenderable !== undefined) {
      this.rg16floatRenderable = capabilities.rg16floatRenderable;
    }
  }

  setVelocityViewProvider(provider: (() => Uint8Array | undefined) | undefined): void {
    this.velocityViewProvider = provider;
  }

  private ensureComputeShaders(): void {
    if (this.computeTileShader === 0) {
      const r1 = this.assets.registerShaderProgram({
        code: MOTION_BLUR_COMPUTE_SCENE_VELOCITY_WGSL,
        computeEntryPoint: 'tile_summary',
        layoutFamilyId: 0,
        label: 'standard.motion-blur.tile-summary',
      });
      if (r1.ok) this.computeTileShader = r1.value;
    }
    if (this.computeReconstructShader === 0) {
      const r2 = this.assets.registerShaderProgram({
        code: MOTION_BLUR_COMPUTE_SCENE_VELOCITY_WGSL,
        computeEntryPoint: 'reconstruct',
        layoutFamilyId: 0,
        label: 'standard.motion-blur.reconstruct',
      });
      if (r2.ok) this.computeReconstructShader = r2.value;
    }
  }

  private ensureTileBuffer(width: number, height: number): BufferId | 0 {
    const groupsX = Math.max(1, Math.ceil(width / 16));
    const groupsY = Math.max(1, Math.ceil(height / 16));
    const needed = Math.max(32, groupsX * groupsY * 32);
    if (this.computeTileBuf !== 0 && this.computeTileCapBytes >= needed) {
      return this.computeTileBuf;
    }
    if (this.computeTileBuf !== 0) {
      this.assets.destroyBuffer(this.computeTileBuf);
      this.computeTileBuf = 0;
      this.computeTileCapBytes = 0;
    }
    const res = this.assets.createBuffer({
      size: needed,
      usage: 0x80 | 0x08, // STORAGE | COPY_DST
      label: 'motion-blur-tile-summary',
    });
    if (!res.ok) return 0;
    this.computeTileBuf = res.value;
    this.computeTileCapBytes = needed;
    return res.value;
  }

  private ensureShader(msaa: boolean): ShaderProgramId | 0 {
    if (msaa && this.msaaShader !== 0) return this.msaaShader;
    if (!msaa && this.shader !== 0) return this.shader;
    const res = this.assets.registerShaderProgram({
      code: buildMotionBlurGatherWgsl(msaa),
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_main',
      layoutFamilyId: 0,
      colorFormats: [this.hdrFormat],
      label: msaa ? 'standard.motion-blur.gather.msaa' : 'standard.motion-blur.gather',
    });
    if (!res.ok) return 0;
    if (msaa) this.msaaShader = res.value;
    else this.shader = res.value;
    return res.value;
  }

  private destroyRasterTileShaders(): void {
    if (this.rasterTileMaxShader !== 0) {
      this.assets.destroyShaderProgram(this.rasterTileMaxShader);
      this.rasterTileMaxShader = 0;
    }
    if (this.rasterTileMaxMsaaShader !== 0) {
      this.assets.destroyShaderProgram(this.rasterTileMaxMsaaShader);
      this.rasterTileMaxMsaaShader = 0;
    }
    if (this.rasterNeighborMaxShader !== 0) {
      this.assets.destroyShaderProgram(this.rasterNeighborMaxShader);
      this.rasterNeighborMaxShader = 0;
    }
  }

  private ensureRasterTileShaders(msaa: boolean, tileFormat: GPUTextureFormat): void {
    if (this.rasterTileFormat !== undefined && this.rasterTileFormat !== tileFormat) {
      this.destroyRasterTileShaders();
    }
    this.rasterTileFormat = tileFormat;
    if (msaa && this.rasterTileMaxMsaaShader === 0) {
      const r = this.assets.registerShaderProgram({
        code: buildMotionBlurTileMaxWgsl(true),
        vertexEntryPoint: 'vs_main',
        fragmentEntryPoint: 'fs_main',
        layoutFamilyId: 0,
        colorFormats: [tileFormat],
        label: 'standard.motion-blur.tile-max-raster.msaa',
      });
      if (r.ok) this.rasterTileMaxMsaaShader = r.value;
    } else if (!msaa && this.rasterTileMaxShader === 0) {
      const r = this.assets.registerShaderProgram({
        code: buildMotionBlurTileMaxWgsl(false),
        vertexEntryPoint: 'vs_main',
        fragmentEntryPoint: 'fs_main',
        layoutFamilyId: 0,
        colorFormats: [tileFormat],
        label: 'standard.motion-blur.tile-max-raster',
      });
      if (r.ok) this.rasterTileMaxShader = r.value;
    }
    if (this.rasterNeighborMaxShader === 0) {
      const r = this.assets.registerShaderProgram({
        code: buildMotionBlurNeighborMaxWgsl(),
        vertexEntryPoint: 'vs_main',
        fragmentEntryPoint: 'fs_main',
        layoutFamilyId: 0,
        colorFormats: [tileFormat],
        label: 'standard.motion-blur.neighbor-max-raster',
      });
      if (r.ok) this.rasterNeighborMaxShader = r.value;
    }
  }

  prepareFrame(
    camera: KernelStandardCameraInput,
    width: number,
    height: number,
    msaa: boolean,
    capabilities?: MotionBlurCapabilityOptions,
  ): MotionBlurFrameHandles {
    const mb = camera.motionBlur;
    if (mb === undefined || mb.shutterAngle <= 0 || mb.maxRadiusPixels <= 0) {
      return EMPTY_MOTION_BLUR_HANDLES;
    }
    const allowCompute =
      (capabilities?.supportsCompute ?? this.supportsCompute) &&
      (capabilities?.supportsStorageTexture ?? this.supportsStorageTexture);
    const tileFormat: GPUTextureFormat =
      (capabilities?.rg16floatRenderable ?? this.rg16floatRenderable) ? 'rg16float' : 'rgba16float';

    const shader = this.ensureShader(msaa);
    this.ensureRasterTileShaders(msaa, tileFormat);
    packMotionBlurUniform(camera, mb, width, height, this.uboF32, this.uboTileMasksU32);

    let computeTileBuf: BufferId | 0 = 0;
    const velocityViewBytes = this.velocityViewProvider?.();
    // Strictly gate compute shader compilation and STORAGE tile buffer allocation on
    // `supportsCompute && supportsStorageTexture` so WebGL2 never allocates storage buffers.
    if (allowCompute && velocityViewBytes !== undefined) {
      this.ensureComputeShaders();
      computeTileBuf = this.ensureTileBuffer(width, height);
      packComputeMotionBlurParams(camera, mb, this.computeParamsU32, this.computeParamsF32);
    }

    const handles = this.reusableFrameHandles;
    handles.shader = msaa ? this.shader : shader;
    handles.msaaShader = msaa ? shader : this.msaaShader;
    handles.rasterTileMaxShader = this.rasterTileMaxShader;
    handles.rasterTileMaxMsaaShader = this.rasterTileMaxMsaaShader;
    handles.rasterNeighborMaxShader = this.rasterNeighborMaxShader;
    handles.computeTileShader = allowCompute ? this.computeTileShader : 0;
    handles.computeReconstructShader = allowCompute ? this.computeReconstructShader : 0;
    handles.computeTileBuf = allowCompute ? computeTileBuf : 0;
    handles.velocityViewBytes = velocityViewBytes;
    return handles;
  }

  trim(): void {
    if (this.computeTileBuf !== 0) {
      this.assets.destroyBuffer(this.computeTileBuf);
      this.computeTileBuf = 0;
      this.computeTileCapBytes = 0;
    }
  }

  resetForRecovery(): void {
    this.shader = 0;
    this.msaaShader = 0;
    this.rasterTileMaxShader = 0;
    this.rasterTileMaxMsaaShader = 0;
    this.rasterNeighborMaxShader = 0;
    this.rasterTileFormat = undefined;
    this.computeTileShader = 0;
    this.computeReconstructShader = 0;
    this.computeTileBuf = 0;
    this.computeTileCapBytes = 0;
  }

  dispose(): void {
    if (this.shader !== 0) this.assets.destroyShaderProgram(this.shader);
    if (this.msaaShader !== 0) this.assets.destroyShaderProgram(this.msaaShader);
    this.destroyRasterTileShaders();
    if (this.computeTileShader !== 0) this.assets.destroyShaderProgram(this.computeTileShader);
    if (this.computeReconstructShader !== 0) {
      this.assets.destroyShaderProgram(this.computeReconstructShader);
    }
    if (this.computeTileBuf !== 0) this.assets.destroyBuffer(this.computeTileBuf);
    this.resetForRecovery();
  }
}

function addComputeMotionBlurPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  src: KernelGraphTextureHandle,
  dst: KernelGraphTextureHandle,
  sceneVelTex: KernelGraphTextureHandle,
  computeDepthView: KernelGraphTextureRef,
): Result<void, KernelError> {
  let tileBg: BindingSetId | 0 = 0;
  let reconBg: BindingSetId | 0 = 0;
  const tilePass = builder.addComputePass('motion-blur-tile-summary', {
    textureReads: [src, sceneVelTex, computeDepthView],
    prepare(frame, res) {
      tileBg = 0;
      const mb = frame.motionBlur;
      if (
        mb.computeTileShader === 0 ||
        mb.computeTileBuf === 0 ||
        mb.velocityViewBytes === undefined
      ) {
        return;
      }
      const pSlice = res.writeUniform(mb.computeParamsBytes);
      const vSlice = res.writeUniform(mb.velocityViewBytes);
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, src);
      res.bindTexture(b, 1, sceneVelTex);
      b.bindBuffer(2, mb.computeTileBuf, 0);
      b.bindUniformSlice(4, pSlice.offset, pSlice.length);
      res.bindTexture(b, 5, computeDepthView);
      b.bindUniformSlice(6, vSlice.offset, vSlice.length);
      tileBg = b.finish();
    },
    encode(pass, frame) {
      const mb = frame.motionBlur;
      if (tileBg === 0 || mb.computeTileShader === 0) return;
      pass.dispatch(
        mb.computeTileShader,
        tileBg,
        0,
        0,
        Math.max(1, Math.ceil(frame.width / 16)),
        Math.max(1, Math.ceil(frame.height / 16)),
        1,
      );
    },
  });
  if (!tilePass.ok) return tilePass;

  return builder.addComputePass('motion-blur', {
    textureReads: [src, sceneVelTex, computeDepthView],
    textureWrites: [dst],
    prepare(frame, res) {
      reconBg = 0;
      const mb = frame.motionBlur;
      if (
        mb.computeReconstructShader === 0 ||
        mb.computeTileBuf === 0 ||
        mb.velocityViewBytes === undefined
      ) {
        return;
      }
      const pSlice = res.writeUniform(mb.computeParamsBytes);
      const vSlice = res.writeUniform(mb.velocityViewBytes);
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, src);
      res.bindTexture(b, 1, sceneVelTex);
      b.bindBuffer(2, mb.computeTileBuf, 0);
      res.bindTexture(b, 3, dst);
      b.bindUniformSlice(4, pSlice.offset, pSlice.length);
      res.bindTexture(b, 5, computeDepthView);
      b.bindUniformSlice(6, vSlice.offset, vSlice.length);
      reconBg = b.finish();
    },
    encode(pass, frame) {
      const mb = frame.motionBlur;
      if (reconBg === 0 || mb.computeReconstructShader === 0) return;
      pass.dispatch(
        mb.computeReconstructShader,
        reconBg,
        0,
        0,
        Math.max(1, Math.ceil(frame.width / 8)),
        Math.max(1, Math.ceil(frame.height / 8)),
        1,
      );
    },
  });
}

function addRasterMotionBlurPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  src: KernelGraphTextureHandle,
  dst: KernelGraphTextureHandle,
  depthView: KernelGraphTextureRef,
  tileFormat: GPUTextureFormat,
  useMsaaDepth: boolean | undefined,
  gatherPassName: string,
): Result<void, KernelError> {
  const tileMaxRes = builder.createTexture('motion-blur-tile-max', {
    format: tileFormat,
    scale: RASTER_TILE_SCALE,
  });
  if (!tileMaxRes.ok) return tileMaxRes;
  const neighborMaxRes = builder.createTexture('motion-blur-neighbor-max', {
    format: tileFormat,
    scale: RASTER_TILE_SCALE,
  });
  if (!neighborMaxRes.ok) return neighborMaxRes;

  let tileMaxBg: BindingSetId | 0 = 0;
  let uboSlice = { offset: 0, length: 0 };
  const tileMaxPass = builder.addRasterPass('motion-blur-tile-max-raster', {
    reads: [depthView],
    colorAttachments: [
      { target: tileMaxRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
    ],
    prepare(frame, res) {
      uboSlice = res.writeUniform(frame.motionBlur.uboBytes);
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, uboSlice.offset, uboSlice.length);
      res.bindTexture(b, 1, depthView);
      tileMaxBg = b.finish();
    },
    encode(pass, frame) {
      const isMsaa = useMsaaDepth ?? frame.sampleCount === 4;
      const shader = isMsaa
        ? frame.motionBlur.rasterTileMaxMsaaShader
        : frame.motionBlur.rasterTileMaxShader;
      if (tileMaxBg === 0 || shader === 0) return;
      pass.drawFullscreen(shader, tileMaxBg);
    },
  });
  if (!tileMaxPass.ok) return tileMaxPass;

  let neighborMaxBg: BindingSetId | 0 = 0;
  const neighborMaxPass = builder.addRasterPass('motion-blur-neighbor-max-raster', {
    reads: [tileMaxRes.value],
    colorAttachments: [
      { target: neighborMaxRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
    ],
    prepare(_frame, res) {
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, uboSlice.offset, uboSlice.length);
      res.bindTexture(b, 1, tileMaxRes.value);
      neighborMaxBg = b.finish();
    },
    encode(pass, frame) {
      const shader = frame.motionBlur.rasterNeighborMaxShader;
      if (neighborMaxBg === 0 || shader === 0) return;
      pass.drawFullscreen(shader, neighborMaxBg);
    },
  });
  if (!neighborMaxPass.ok) return neighborMaxPass;

  let gatherBg: BindingSetId | 0 = 0;
  return builder.addRasterPass(gatherPassName, {
    reads: [src, depthView, neighborMaxRes.value],
    colorAttachments: [
      { target: dst, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
    ],
    prepare(frame, res) {
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, uboSlice.offset, uboSlice.length);
      res.bindTexture(b, 1, src);
      res.bindTexture(b, 2, depthView);
      b.bindSampler(3, frame.postSampler);
      res.bindTexture(b, 4, neighborMaxRes.value);
      gatherBg = b.finish();
    },
    encode(pass, frame) {
      const isMsaa = useMsaaDepth ?? frame.sampleCount === 4;
      const shader = isMsaa ? frame.motionBlur.msaaShader : frame.motionBlur.shader;
      if (gatherBg === 0 || shader === 0) return;
      pass.drawFullscreen(shader, gatherBg);
    },
  });
}

export function addMotionBlurPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  targets: MutableKernelPipelineTargets,
  mainDepth: KernelGraphTextureHandle,
  hdrFormat: GPUTextureFormat,
  useMsaaDepth?: boolean,
  supportsCompute = true,
  capabilities?: {
    readonly supportsStorageTexture?: boolean | undefined;
    readonly rg16floatRenderable?: boolean | undefined;
  },
): Result<void, KernelError> {
  const src = targets.currentColor;
  // Compute motion blur writes `texture_storage_2d<rgba16float, write>` and the raster fallback
  // targets `MotionBlurResources.hdrFormat` (`rgba16float` on WebGPU), while `src` may be
  // `rg11b10ufloat` on Forward scenes without TAA/TSR.
  const outFormat: GPUTextureFormat = hdrFormat === 'rg11b10ufloat' ? 'rgba16float' : hdrFormat;
  const dstRes = builder.createTexture('standard-motion-blur-out', {
    format: outFormat,
    colorDomain: COLOR_DOMAIN_LINEAR_HDR,
  });
  if (!dstRes.ok) return dstRes;

  const depthView = builder.view(mainDepth, { aspect: 'depth-only' });
  const sceneVelTex = targets.extras?.[SCENE_VELOCITY_EXTRA_KEY];
  const sceneVelDepthTex = targets.extras?.[SCENE_VELOCITY_DEPTH_EXTRA_KEY];
  const computeDepthView =
    sceneVelDepthTex !== undefined
      ? builder.view(sceneVelDepthTex, { aspect: 'depth-only' })
      : depthView;
  const canCompute = supportsCompute && (capabilities?.supportsStorageTexture ?? supportsCompute);
  const canUseComputeMotionBlur =
    canCompute &&
    sceneVelTex !== undefined &&
    outFormat === 'rgba16float' &&
    (targets.extras?.msaaColor === undefined || sceneVelDepthTex !== undefined);

  if (canUseComputeMotionBlur) {
    const computeRes = addComputeMotionBlurPasses(
      builder,
      src,
      dstRes.value,
      sceneVelTex,
      computeDepthView,
    );
    if (!computeRes.ok) return computeRes;
    targets.setCurrentColor(dstRes.value);
    return ok(undefined);
  }

  const tileFormat: GPUTextureFormat =
    (capabilities?.rg16floatRenderable ?? true) ? 'rg16float' : 'rgba16float';
  const gatherPassName = canCompute ? 'standard-motion-blur' : 'motion-blur-gather-raster';
  const rasterRes = addRasterMotionBlurPasses(
    builder,
    src,
    dstRes.value,
    depthView,
    tileFormat,
    useMsaaDepth,
    gatherPassName,
  );
  if (!rasterRes.ok) return rasterRes;
  targets.setCurrentColor(dstRes.value);
  return ok(undefined);
}
