// Screen-space tiled Capsule Shadows KernelRenderFeature (UE5-aligned).
// Directly consumes `CAPSULE_SHADOW_WGSL` (`capsuleVisibility`) from `@forgeax/engine-shader`
// and bins light-swept world capsules into 16x16 screen tiles.

import { CAPSULE_SHADOW_WGSL } from '@forgeax/engine-shader';
import type { KernelAssetApi } from '../../contract.js';
import { TEXTURE_FORMAT_RGBA32_FLOAT, TEXTURE_FORMAT_RGBA32_UINT } from '../../dynamic-texture.js';
import { type KernelError, ok, type Result } from '../../errors.js';
import type { KernelRenderFeature, KernelRenderFeatureStage } from '../../graph/types.js';
import type { BindingSetId, BufferId, ShaderProgramId, TextureId } from '../../handles.js';
import { kernelMat4Invert } from '../math.js';
import type { KernelStandardPipelineFrame } from '../types.js';

export const CAPSULE_SHADOW_WORLD_STRIDE = 8;
export const CAPSULE_SHADOW_MAX_FRAME_CAPSULES = 1024;
export const CAPSULE_SHADOW_TILE_SIZE = 16;
export const CAPSULE_SHADOW_MAX_PER_TILE = 32;
export const CAPSULE_SHADOW_TILE_INDEX_CAPACITY = 65536;
export const CAPSULE_SHADOW_TILE_COUNT_BITS = 6;
/** Row width (in texels) of the Route B `capsules` (`rgba32float`) and `capsuleTiles` (`rgba32uint`) textures. */
export const CAPSULE_SHADOW_TEXTURE_WIDTH = 256;
export const CAPSULE_SHADOW_ROUTE_B_CAPSULES_FORMAT: GPUTextureFormat = 'rgba32float';
export const CAPSULE_SHADOW_ROUTE_B_TILES_FORMAT: GPUTextureFormat = 'rgba32uint';

const MAX_REACH = 8;
const MIN_LIGHT_SIN = 0.25;
const MIN_CONE = Math.PI / 180;
const MAX_CONE = Math.PI / 6;

const GPU_BUFFER_USAGE_STORAGE = 0x0080;
const GPU_BUFFER_USAGE_COPY_DST = 0x0008;
const GPU_TEX_USAGE_COPY_DST = 0x02;
const GPU_TEX_USAGE_TEXTURE_BINDING = 0x04;

export interface CapsuleShadowRuntimeInput {
  readonly active: boolean;
  /** World-space capsules packed as 8 floats per capsule: [ax, ay, az, radius, bx, by, bz, pad]. */
  readonly capsules: Float32Array;
  readonly capsuleCount: number;
  /** Direction the light shines (from light toward scene), matching DirectionalLight.direction. */
  readonly lightDirection: readonly [number, number, number];
  /** Angular radius of the directional light in radians (0 for sharp sun). */
  readonly lightAngularRadius?: number | undefined;
  /** Ambient luminance floor ratio (0..0.95) preserved inside full capsule shadow. */
  readonly ambientFloor?: number | undefined;
}

export interface CapsuleShadowBinningStats {
  readonly capsuleCount: number;
  readonly droppedCapsules: number;
  readonly tileCount: number;
  readonly tileOverflow: number;
}

export interface CapsuleShadowKernelFeatureOptions {
  readonly name?: string | undefined;
  readonly stage?: KernelRenderFeatureStage | undefined;
  readonly hdrFormat?: GPUTextureFormat | undefined;
  readonly enabled?: boolean | undefined;
  /** Use uniform-buffer fallback without storage buffers (required for WebGL2). */
  readonly useUniformFallback?: boolean | undefined;
  /** Whether backend supports `texture_depth_multisampled_2d` (defaults to `!useUniformFallback`). */
  readonly supportsMsaaDepth?: boolean | undefined;
  /** When true, suppresses legacy post-opaque Forward HDR color multiplication because Route B consumes capsules pre-opaque. */
  readonly routeBConsumed?: boolean | undefined;
}

export interface CapsuleShadowRouteBTextureExtent {
  readonly width: number;
  readonly height: number;
}

export interface CapsuleShadowRouteBPackResult {
  readonly width: number;
  readonly capsuleRows: number;
  readonly tileRows: number;
  readonly capsuleFloats: Float32Array;
  readonly tileWordsU32: Uint32Array;
  readonly capsuleBytes: Uint8Array;
  readonly tileBytes: Uint8Array;
  readonly coneHalfAngle: number;
  readonly tilesX: number;
  readonly tilesY: number;
  readonly stats: CapsuleShadowBinningStats;
}

export interface CapsuleShadowRouteBPrepared {
  readonly active: boolean;
  readonly capsulesTextureId: TextureId;
  readonly capsuleTilesTextureId: TextureId;
  readonly width: number;
  readonly capsuleHeight: number;
  readonly tileHeight: number;
  readonly coneHalfAngle: number;
  readonly tilesX: number;
  readonly tilesY: number;
  readonly stats: CapsuleShadowBinningStats;
}

export interface CapsuleShadowRouteBProducer {
  /** Bins active world capsules into 16x16 screen tiles and uploads `rgba32float` + `rgba32uint` textures for Route B `forward-contact-shadow`. */
  prepareRouteBTextures(
    frame: KernelStandardPipelineFrame,
    width: number,
    height: number,
  ): Result<CapsuleShadowRouteBPrepared, KernelError>;
  /** Returns true when capsule shadows are enabled and have active capsules for pre-opaque Route B shading. */
  isRouteBActive(): boolean;
  /** Marks whether Route B (`forward-screen-data`) consumes capsules pre-opaque, suppressing legacy post-opaque HDR multiplication. */
  setRouteBConsumed(consumed: boolean): void;
  isRouteBConsumed(): boolean;
}

const CAPSULE_SHADOW_FALLBACK_MAX_CAPSULES = 64;

export interface CapsuleShadowKernelFeatureHandle extends CapsuleShadowRouteBProducer {
  readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
  setParams(params: CapsuleShadowRuntimeInput): void;
  getRuntimeInput(): CapsuleShadowRuntimeInput;
  getLastStats(): CapsuleShadowBinningStats;
  setEnabled(enabled: boolean): void;
  /** Reclaims oversized tile buffer & scratch memory (wired into `trimPoolTextures()`). */
  trim(): void;
  dispose(): void;
}

function buildCapsuleShadowFallbackWgsl(): string {
  return /* wgsl */ `
struct CapsuleShadowFallbackUniform {
  inv_view_proj: mat4x4<f32>,
  to_light_cone: vec4<f32>,
  // x: capsuleCount, y: 0, z: ambientFloor, w: enabled (0|1)
  tile_params: vec4<f32>,
  capsules: array<vec4<f32>, ${CAPSULE_SHADOW_FALLBACK_MAX_CAPSULES * 2}>,
};

struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

@vertex
fn vs_main(@builtin(vertex_index) idx: u32) -> VsOut {
  let x = f32((idx << 1u) & 2u);
  let y = f32(idx & 2u);
  return VsOut(vec4<f32>(x * 2.0 - 1.0, 1.0 - y * 2.0, 0.0, 1.0), vec2<f32>(x, y));
}

${CAPSULE_SHADOW_WGSL}

@group(0) @binding(0) var<uniform> u_cap: CapsuleShadowFallbackUniform;
@group(0) @binding(1) var t_color: texture_2d<f32>;
@group(0) @binding(2) var t_depth: texture_depth_2d;

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let c_dims = vec2<i32>(textureDimensions(t_color, 0));
  let cp = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), c_dims - vec2<i32>(1));
  let base_col = textureLoad(t_color, cp, 0);
  if (u_cap.tile_params.w < 0.5) {
    return base_col;
  }
  let count = min(u32(max(u_cap.tile_params.x, 0.0) + 0.5), ${CAPSULE_SHADOW_FALLBACK_MAX_CAPSULES}u);
  if (count == 0u) {
    return base_col;
  }
  let d_dims = vec2<i32>(textureDimensions(t_depth, 0));
  let dp = clamp(vec2<i32>(in.uv * vec2<f32>(d_dims)), vec2<i32>(0), d_dims - vec2<i32>(1));
  let depth = textureLoad(t_depth, dp, 0);
  if (depth <= 0.0) {
    return base_col;
  }
  let uv = (vec2<f32>(dp) + vec2<f32>(0.5)) / max(vec2<f32>(d_dims), vec2<f32>(1.0));
  let ndc = vec4<f32>(uv.x * 2.0 - 1.0, (1.0 - uv.y) * 2.0 - 1.0, depth, 1.0);
  let wp_h = u_cap.inv_view_proj * ndc;
  let wp = wp_h.xyz / max(abs(wp_h.w), 1e-6);

  let to_light = u_cap.to_light_cone.xyz;
  let cone = u_cap.to_light_cone.w;
  var vis = 1.0;
  for (var i = 0u; i < count; i = i + 1u) {
    let a_r = u_cap.capsules[i * 2u];
    let b_reach = u_cap.capsules[i * 2u + 1u];
    vis = min(vis, capsuleVisibility(wp, to_light, a_r.xyz, a_r.w, b_reach.xyz, b_reach.w, cone));
  }
  if (vis >= 0.9999) {
    return base_col;
  }
  let ambient_floor = clamp(u_cap.tile_params.z, 0.0, 0.95);
  let atten = mix(ambient_floor, 1.0, vis);
  return vec4<f32>(base_col.rgb * atten, base_col.a);
}
`;
}

function buildCapsuleShadowWgsl(msaaDepth: boolean): string {
  const depthType = msaaDepth ? 'texture_depth_multisampled_2d' : 'texture_depth_2d';
  const depthDims = msaaDepth
    ? 'vec2<i32>(textureDimensions(t_depth))'
    : 'vec2<i32>(textureDimensions(t_depth, 0))';
  return /* wgsl */ `
struct CapsuleShadowUniform {
  inv_view_proj: mat4x4<f32>,
  // xyz: normalized vector toward light, w: cone half-angle in radians
  to_light_cone: vec4<f32>,
  // x: tilesX, y: tilesY, z: ambientFloor, w: enabled (0|1)
  tile_params: vec4<f32>,
};

struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

@vertex
fn vs_main(@builtin(vertex_index) idx: u32) -> VsOut {
  let x = f32((idx << 1u) & 2u);
  let y = f32(idx & 2u);
  return VsOut(vec4<f32>(x * 2.0 - 1.0, 1.0 - y * 2.0, 0.0, 1.0), vec2<f32>(x, y));
}

${CAPSULE_SHADOW_WGSL}

@group(0) @binding(0) var<uniform> u_cap: CapsuleShadowUniform;
@group(0) @binding(1) var t_color: texture_2d<f32>;
@group(0) @binding(2) var t_depth: ${depthType};
@group(0) @binding(3) var<storage, read> s_capsules: array<vec4<f32>>;
@group(0) @binding(4) var<storage, read> s_tiles: array<u32>;

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let c_dims = vec2<i32>(textureDimensions(t_color, 0));
  let cp = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), c_dims - vec2<i32>(1));
  let base_col = textureLoad(t_color, cp, 0);
  if (u_cap.tile_params.w < 0.5) {
    return base_col;
  }

  let d_dims = ${depthDims};
  let dp = clamp(vec2<i32>(in.uv * vec2<f32>(d_dims)), vec2<i32>(0), d_dims - vec2<i32>(1));
  let depth = textureLoad(t_depth, dp, 0);
  if (depth <= 0.0) {
    return base_col;
  }

  let tiles_x = u32(max(u_cap.tile_params.x, 1.0));
  let tiles_y = u32(max(u_cap.tile_params.y, 1.0));
  let tx = min(u32(cp.x) / ${CAPSULE_SHADOW_TILE_SIZE}u, tiles_x - 1u);
  let ty = min(u32(cp.y) / ${CAPSULE_SHADOW_TILE_SIZE}u, tiles_y - 1u);
  let header = s_tiles[ty * tiles_x + tx];
  let count = header & ${(1 << CAPSULE_SHADOW_TILE_COUNT_BITS) - 1}u;
  if (count == 0u) {
    return base_col;
  }

  let base_idx = header >> ${CAPSULE_SHADOW_TILE_COUNT_BITS}u;
  let uv = (vec2<f32>(dp) + vec2<f32>(0.5)) / max(vec2<f32>(d_dims), vec2<f32>(1.0));
  let ndc = vec4<f32>(uv.x * 2.0 - 1.0, (1.0 - uv.y) * 2.0 - 1.0, depth, 1.0);
  let wp_h = u_cap.inv_view_proj * ndc;
  let wp = wp_h.xyz / max(abs(wp_h.w), 1e-6);

  let to_light = u_cap.to_light_cone.xyz;
  let cone = u_cap.to_light_cone.w;
  var vis = 1.0;
  for (var i = 0u; i < count; i = i + 1u) {
    let cap_idx = s_tiles[base_idx + i];
    let a_r = s_capsules[cap_idx * 2u];
    let b_reach = s_capsules[cap_idx * 2u + 1u];
    vis = min(vis, capsuleVisibility(wp, to_light, a_r.xyz, a_r.w, b_reach.xyz, b_reach.w, cone));
  }
  if (vis >= 0.9999) {
    return base_col;
  }
  let ambient_floor = clamp(u_cap.tile_params.z, 0.0, 0.95);
  let atten = mix(ambient_floor, 1.0, vis);
  return vec4<f32>(base_col.rgb * atten, base_col.a);
}
`;
}

/** Tile table words for a lighting target: headers plus the shared index pool. */
export function capsuleTileTableWords(width: number, height: number): number {
  return (
    Math.max(1, Math.ceil(width / CAPSULE_SHADOW_TILE_SIZE)) *
      Math.max(1, Math.ceil(height / CAPSULE_SHADOW_TILE_SIZE)) +
    CAPSULE_SHADOW_TILE_INDEX_CAPACITY
  );
}

/** 2D `rgba32float` extent for Route B `forward-capsules` (2 texels per capsule, 256 texels per row). */
export function computeCapsuleShadowTextureExtent(
  enabled: boolean,
): CapsuleShadowRouteBTextureExtent {
  const width = enabled ? CAPSULE_SHADOW_TEXTURE_WIDTH : 1;
  const height = enabled
    ? Math.max(1, Math.ceil((CAPSULE_SHADOW_MAX_FRAME_CAPSULES * 2) / width))
    : 1;
  return { width, height };
}

/** 2D `rgba32uint` extent for Route B `forward-capsule-tiles` (4 u32 words per texel, 256 texels per row). */
export function computeCapsuleShadowTileTextureExtent(
  targetWidth: number,
  targetHeight: number,
  enabled: boolean,
): CapsuleShadowRouteBTextureExtent {
  const width = enabled ? CAPSULE_SHADOW_TEXTURE_WIDTH : 1;
  const height = enabled
    ? Math.max(1, Math.ceil(capsuleTileTableWords(targetWidth, targetHeight) / (width * 4)))
    : 1;
  return { width, height };
}

/**
 * Packs a `CapsuleShadowBinResult` into row-major `rgba32float` capsule texels
 * (2 texels/capsule: `(start.xyz, radius)` and `(end.xyz, reach)`) and `rgba32uint`
 * 16x16 tile-table texels (4 u32 words/texel) for Route B `forward-contact-shadow`.
 */
export function packCapsuleShadowRouteBTextures(
  binned: CapsuleShadowBinResult,
  capsuleStaging?: Float32Array,
  tileStaging?: Uint32Array,
): CapsuleShadowRouteBPackResult {
  const width = CAPSULE_SHADOW_TEXTURE_WIDTH;
  const floatsPerRow = width * 4;
  const keptFloats = binned.stats.capsuleCount * CAPSULE_SHADOW_WORLD_STRIDE;
  const capsuleRows = Math.max(1, Math.ceil(keptFloats / floatsPerRow));
  const tileRows = Math.max(1, Math.ceil(binned.tileWords / floatsPerRow));
  const neededCapFloats = capsuleRows * floatsPerRow;
  const neededTileWords = tileRows * floatsPerRow;

  const capsuleFloats =
    capsuleStaging !== undefined && capsuleStaging.length >= neededCapFloats
      ? capsuleStaging.subarray(0, neededCapFloats)
      : new Float32Array(neededCapFloats);
  const tileWordsU32 =
    tileStaging !== undefined && tileStaging.length >= neededTileWords
      ? tileStaging.subarray(0, neededTileWords)
      : new Uint32Array(neededTileWords);

  if (keptFloats > 0) {
    capsuleFloats.set(binned.sortedCapsules.subarray(0, keptFloats), 0);
  }
  if (keptFloats < neededCapFloats) {
    capsuleFloats.fill(0, keptFloats, neededCapFloats);
  }
  if (binned.tileWords > 0) {
    tileWordsU32.set(binned.tilesU32.subarray(0, binned.tileWords), 0);
  }
  if (binned.tileWords < neededTileWords) {
    tileWordsU32.fill(0, binned.tileWords, neededTileWords);
  }

  return {
    width,
    capsuleRows,
    tileRows,
    capsuleFloats,
    tileWordsU32,
    capsuleBytes: new Uint8Array(
      capsuleFloats.buffer,
      capsuleFloats.byteOffset,
      capsuleFloats.byteLength,
    ),
    tileBytes: new Uint8Array(
      tileWordsU32.buffer,
      tileWordsU32.byteOffset,
      tileWordsU32.byteLength,
    ),
    coneHalfAngle: binned.coneHalfAngle,
    tilesX: binned.tilesX,
    tilesY: binned.tilesY,
    stats: binned.stats,
  };
}

/**
 * Shadow reach of an occluder of length `length` and radius `radius`: its
 * ground shadow ends within `(L + 2r) / sin(elevation)`. The shader fades over
 * the last third of the reach, so the reach is 1.5x that length to keep the
 * geometric shadow unfaded; the clamp lets low suns fade instead of growing.
 */
export function computeCapsuleReach(length: number, radius: number, lightSin: number): number {
  return Math.min(MAX_REACH, (1.5 * (length + 2 * radius)) / Math.max(lightSin, MIN_LIGHT_SIN));
}

/** Light-source cone half-angle: five times the authored angular radius, clamped. */
export function computeCapsuleConeHalfAngle(angularRadiusRadians: number): number {
  return Math.min(MAX_CONE, Math.max(MIN_CONE, 5 * Math.max(0, angularRadiusRadians)));
}

function sortIndicesByDistance(indices: Int32Array, distSq: Float32Array, count: number): void {
  if (count <= 1) return;
  // Iterative quicksort with insertion-sort cutoff — zero heap allocations.
  const stack = sortStackScratch;
  let top = 0;
  stack[top++] = 0;
  stack[top++] = count - 1;
  while (top > 0) {
    const hi = stack[--top] as number;
    const lo = stack[--top] as number;
    if (hi - lo <= 16) {
      for (let i = lo + 1; i <= hi; i++) {
        const keyIdx = indices[i] as number;
        const keyDist = distSq[keyIdx] as number;
        let j = i - 1;
        while (j >= lo) {
          const prevIdx = indices[j] as number;
          if ((distSq[prevIdx] as number) <= keyDist) break;
          indices[j + 1] = prevIdx;
          j -= 1;
        }
        indices[j + 1] = keyIdx;
      }
      continue;
    }
    const mid = (lo + hi) >>> 1;
    const pivotIdx = indices[mid] as number;
    const pivotDist = distSq[pivotIdx] as number;
    let i = lo;
    let j = hi;
    while (i <= j) {
      while ((distSq[indices[i] as number] as number) < pivotDist) i += 1;
      while ((distSq[indices[j] as number] as number) > pivotDist) j -= 1;
      if (i <= j) {
        const tmp = indices[i] as number;
        indices[i] = indices[j] as number;
        indices[j] = tmp;
        i += 1;
        j -= 1;
      }
    }
    if (lo < j) {
      stack[top++] = lo;
      stack[top++] = j;
    }
    if (i < hi) {
      stack[top++] = i;
      stack[top++] = hi;
    }
  }
}

const sortStackScratch = new Int32Array(128);

/**
 * Writes the inclusive tile rectangle covering the capsule swept away from the
 * light by its reach and widened by cone spread into `outRect[rOff..rOff+3]`.
 * Returns `false` when the swept volume is completely off screen or behind camera.
 */
function writeSweptScreenRect(
  capsules: Float32Array,
  index: number,
  toLightX: number,
  toLightY: number,
  toLightZ: number,
  spread: number,
  vp: ArrayLike<number>,
  tilesX: number,
  tilesY: number,
  outRect: Int32Array,
  rOff: number,
): boolean {
  const base = index * CAPSULE_SHADOW_WORLD_STRIDE;
  const ax = capsules[base] as number;
  const ay = capsules[base + 1] as number;
  const az = capsules[base + 2] as number;
  const radius = capsules[base + 3] as number;
  const bx = capsules[base + 4] as number;
  const by = capsules[base + 5] as number;
  const bz = capsules[base + 6] as number;
  const reach = capsules[base + 7] as number;
  const pad = radius + reach * spread;

  let lowX = Infinity;
  let lowY = Infinity;
  let lowZ = Infinity;
  let highX = -Infinity;
  let highY = -Infinity;
  let highZ = -Infinity;

  for (let end = 0; end < 2; end++) {
    const ex = end === 0 ? ax : bx;
    const ey = end === 0 ? ay : by;
    const ez = end === 0 ? az : bz;
    for (let ti = 0; ti < 2; ti++) {
      const t = ti === 0 ? 0 : reach;
      const vx = ex - toLightX * t;
      const vy = ey - toLightY * t;
      const vz = ez - toLightZ * t;
      if (vx - pad < lowX) lowX = vx - pad;
      if (vy - pad < lowY) lowY = vy - pad;
      if (vz - pad < lowZ) lowZ = vz - pad;
      if (vx + pad > highX) highX = vx + pad;
      if (vy + pad > highY) highY = vy + pad;
      if (vz + pad > highZ) highZ = vz + pad;
    }
  }

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let behind = 0;
  const m0 = vp[0] as number;
  const m1 = vp[1] as number;
  const m3 = vp[3] as number;
  const m4 = vp[4] as number;
  const m5 = vp[5] as number;
  const m7 = vp[7] as number;
  const m8 = vp[8] as number;
  const m9 = vp[9] as number;
  const m11 = vp[11] as number;
  const m12 = vp[12] as number;
  const m13 = vp[13] as number;
  const m15 = vp[15] as number;

  for (let corner = 0; corner < 8; corner++) {
    const x = corner & 1 ? highX : lowX;
    const y = corner & 2 ? highY : lowY;
    const z = corner & 4 ? highZ : lowZ;
    const w = m3 * x + m7 * y + m11 * z + m15;
    if (w <= 1e-4) {
      behind += 1;
      continue;
    }
    const ndcX = (m0 * x + m4 * y + m8 * z + m12) / w;
    const ndcY = (m1 * x + m5 * y + m9 * z + m13) / w;
    if (ndcX < minX) minX = ndcX;
    if (ndcX > maxX) maxX = ndcX;
    if (ndcY < minY) minY = ndcY;
    if (ndcY > maxY) maxY = ndcY;
  }
  if (behind === 8) return false;
  if (behind > 0) {
    outRect[rOff] = 0;
    outRect[rOff + 1] = 0;
    outRect[rOff + 2] = tilesX - 1;
    outRect[rOff + 3] = tilesY - 1;
    return true;
  }
  if (maxX < -1 || minX > 1 || maxY < -1 || minY > 1) return false;
  const x0 = Math.min(tilesX - 1, Math.max(0, Math.floor((minX + 1) * 0.5 * tilesX)));
  const y0 = Math.min(tilesY - 1, Math.max(0, Math.floor((-maxY + 1) * 0.5 * tilesY)));
  const x1 = Math.min(tilesX - 1, Math.max(0, Math.floor((maxX + 1) * 0.5 * tilesX)));
  const y1 = Math.min(tilesY - 1, Math.max(0, Math.floor((-minY + 1) * 0.5 * tilesY)));
  outRect[rOff] = x0;
  outRect[rOff + 1] = y0;
  outRect[rOff + 2] = x1;
  outRect[rOff + 3] = y1;
  return true;
}

export interface CapsuleShadowBinResult {
  readonly sortedCapsules: Float32Array;
  readonly tilesU32: Uint32Array;
  readonly tileWords: number;
  readonly tilesX: number;
  readonly tilesY: number;
  readonly toLightX: number;
  readonly toLightY: number;
  readonly toLightZ: number;
  readonly coneHalfAngle: number;
  readonly stats: CapsuleShadowBinningStats;
}

/**
 * Zero-allocation steady-state capsule shadow sorter & 16x16 screen-tile binner.
 * Sorts world capsules closest-first by squared distance to camera, computes per-capsule
 * reach into `b.w`, and packs tile headers + shared index pool into preallocated typed arrays.
 */
export class CapsuleShadowTileBinner {
  readonly sortedCapsules = new Float32Array(
    CAPSULE_SHADOW_MAX_FRAME_CAPSULES * CAPSULE_SHADOW_WORLD_STRIDE,
  );
  readonly sortedCapsulesBytes = new Uint8Array(this.sortedCapsules.buffer);
  tilesU32: Uint32Array;
  tilesBytes: Uint8Array;
  private tileCounts = new Uint16Array(4096);
  private tileCursor = new Uint32Array(4096);
  private tileFilled = new Uint32Array(4096);
  private readonly rectScratch = new Int32Array(CAPSULE_SHADOW_MAX_FRAME_CAPSULES * 4);
  private orderIdx = new Int32Array(CAPSULE_SHADOW_MAX_FRAME_CAPSULES);
  private orderDistSq = new Float32Array(CAPSULE_SHADOW_MAX_FRAME_CAPSULES);

  constructor(initialTileWords = 16384 + CAPSULE_SHADOW_TILE_INDEX_CAPACITY) {
    this.tilesU32 = new Uint32Array(initialTileWords);
    this.tilesBytes = new Uint8Array(this.tilesU32.buffer);
  }

  get tileCapacityWords(): number {
    return this.tilesU32.length;
  }

  ensureTileWords(neededWords: number): boolean {
    if (neededWords <= this.tilesU32.length) return false;
    const nextCap = Math.max(neededWords, this.tilesU32.length * 2);
    this.tilesU32 = new Uint32Array(nextCap);
    this.tilesBytes = new Uint8Array(this.tilesU32.buffer);
    return true;
  }

  trimToBaseline(baselineWords = 16384 + CAPSULE_SHADOW_TILE_INDEX_CAPACITY): boolean {
    let trimmed = false;
    if (this.tilesU32.length > baselineWords) {
      this.tilesU32 = new Uint32Array(baselineWords);
      this.tilesBytes = new Uint8Array(this.tilesU32.buffer);
      trimmed = true;
    }
    if (this.orderIdx.length > CAPSULE_SHADOW_MAX_FRAME_CAPSULES) {
      this.orderIdx = new Int32Array(CAPSULE_SHADOW_MAX_FRAME_CAPSULES);
      this.orderDistSq = new Float32Array(CAPSULE_SHADOW_MAX_FRAME_CAPSULES);
      trimmed = true;
    }
    return trimmed;
  }

  bin(
    capsules: Float32Array,
    capsuleCount: number,
    lightDirection: readonly [number, number, number],
    lightAngularRadius: number,
    cameraPosition: readonly [number, number, number],
    viewProj: ArrayLike<number>,
    width: number,
    height: number,
  ): CapsuleShadowBinResult {
    const safeW = Math.max(1, width);
    const safeH = Math.max(1, height);
    const tilesX = Math.max(1, Math.ceil(safeW / CAPSULE_SHADOW_TILE_SIZE));
    const tilesY = Math.max(1, Math.ceil(safeH / CAPSULE_SHADOW_TILE_SIZE));
    const tileTotal = tilesX * tilesY;
    this.ensureTileWords(tileTotal + CAPSULE_SHADOW_TILE_INDEX_CAPACITY);
    if (this.tileCounts.length < tileTotal) {
      this.tileCounts = new Uint16Array(tileTotal);
      this.tileCursor = new Uint32Array(tileTotal);
      this.tileFilled = new Uint32Array(tileTotal);
    }

    const lx = -(lightDirection[0] ?? 0);
    const ly = -(lightDirection[1] ?? -1);
    const lz = -(lightDirection[2] ?? 0);
    const lLen = Math.hypot(lx, ly, lz) || 1;
    const toLightX = lx / lLen;
    const toLightY = ly / lLen;
    const toLightZ = lz / lLen;
    const lightSin = Math.abs(toLightY);
    const coneHalfAngle = computeCapsuleConeHalfAngle(lightAngularRadius);
    const spread = Math.tan(coneHalfAngle);

    const cx = cameraPosition[0] ?? 0;
    const cy = cameraPosition[1] ?? 0;
    const cz = cameraPosition[2] ?? 0;

    const totalInput = Math.min(
      capsuleCount,
      Math.floor(capsules.length / CAPSULE_SHADOW_WORLD_STRIDE),
    );
    if (this.orderIdx.length < totalInput) {
      const nextCap = Math.max(totalInput, this.orderIdx.length * 2);
      this.orderIdx = new Int32Array(nextCap);
      this.orderDistSq = new Float32Array(nextCap);
    }
    for (let i = 0; i < totalInput; i++) {
      const off = i * CAPSULE_SHADOW_WORLD_STRIDE;
      const mx = ((capsules[off] as number) + (capsules[off + 4] as number)) * 0.5 - cx;
      const my = ((capsules[off + 1] as number) + (capsules[off + 5] as number)) * 0.5 - cy;
      const mz = ((capsules[off + 2] as number) + (capsules[off + 6] as number)) * 0.5 - cz;
      this.orderIdx[i] = i;
      this.orderDistSq[i] = mx * mx + my * my + mz * mz;
    }
    sortIndicesByDistance(this.orderIdx, this.orderDistSq, totalInput);
    const kept = Math.min(totalInput, CAPSULE_SHADOW_MAX_FRAME_CAPSULES);

    for (let i = 0; i < kept; i++) {
      const srcOff = (this.orderIdx[i] as number) * CAPSULE_SHADOW_WORLD_STRIDE;
      const dstOff = i * CAPSULE_SHADOW_WORLD_STRIDE;
      const ax = capsules[srcOff] as number;
      const ay = capsules[srcOff + 1] as number;
      const az = capsules[srcOff + 2] as number;
      const rad = capsules[srcOff + 3] as number;
      const bx = capsules[srcOff + 4] as number;
      const by = capsules[srcOff + 5] as number;
      const bz = capsules[srcOff + 6] as number;
      const segLen = Math.hypot(bx - ax, by - ay, bz - az);
      this.sortedCapsules[dstOff] = ax;
      this.sortedCapsules[dstOff + 1] = ay;
      this.sortedCapsules[dstOff + 2] = az;
      this.sortedCapsules[dstOff + 3] = rad;
      this.sortedCapsules[dstOff + 4] = bx;
      this.sortedCapsules[dstOff + 5] = by;
      this.sortedCapsules[dstOff + 6] = bz;
      this.sortedCapsules[dstOff + 7] = computeCapsuleReach(segLen, rad, lightSin);
    }

    this.tileCounts.fill(0, 0, tileTotal);
    let visible = 0;
    for (let i = 0; i < kept; i++) {
      const rOff = i * 4;
      const okRect = writeSweptScreenRect(
        this.sortedCapsules,
        i,
        toLightX,
        toLightY,
        toLightZ,
        spread,
        viewProj,
        tilesX,
        tilesY,
        this.rectScratch,
        rOff,
      );
      if (!okRect) {
        this.rectScratch[rOff] = 1;
        this.rectScratch[rOff + 1] = 1;
        this.rectScratch[rOff + 2] = 0;
        this.rectScratch[rOff + 3] = 0;
        continue;
      }
      visible += 1;
      const x0 = this.rectScratch[rOff] as number;
      const y0 = this.rectScratch[rOff + 1] as number;
      const x1 = this.rectScratch[rOff + 2] as number;
      const y1 = this.rectScratch[rOff + 3] as number;
      for (let y = y0; y <= y1; y++) {
        const row = y * tilesX;
        for (let x = x0; x <= x1; x++) {
          const tile = row + x;
          this.tileCounts[tile] = (this.tileCounts[tile] as number) + 1;
        }
      }
    }

    let pool = 0;
    let tileCount = 0;
    let tileOverflow = 0;
    for (let tile = 0; tile < tileTotal; tile++) {
      const wanted = this.tileCounts[tile] as number;
      if (wanted === 0) {
        this.tilesU32[tile] = 0;
        this.tileCursor[tile] = 0;
        continue;
      }
      const granted = Math.min(
        wanted,
        CAPSULE_SHADOW_MAX_PER_TILE,
        CAPSULE_SHADOW_TILE_INDEX_CAPACITY - pool,
      );
      tileCount += 1;
      if (granted < wanted) tileOverflow += 1;
      this.tilesU32[tile] = ((tileTotal + pool) << CAPSULE_SHADOW_TILE_COUNT_BITS) | granted;
      this.tileCursor[tile] = granted;
      pool += granted;
    }

    this.tileFilled.fill(0, 0, tileTotal);
    for (let i = 0; i < kept && visible > 0; i++) {
      const rOff = i * 4;
      const x0 = this.rectScratch[rOff] as number;
      const y0 = this.rectScratch[rOff + 1] as number;
      const x1 = this.rectScratch[rOff + 2] as number;
      const y1 = this.rectScratch[rOff + 3] as number;
      for (let y = y0; y <= y1; y++) {
        const row = y * tilesX;
        for (let x = x0; x <= x1; x++) {
          const tile = row + x;
          const slot = this.tileFilled[tile] as number;
          if (slot >= (this.tileCursor[tile] as number)) continue;
          this.tilesU32[
            ((this.tilesU32[tile] as number) >>> CAPSULE_SHADOW_TILE_COUNT_BITS) + slot
          ] = i;
          this.tileFilled[tile] = slot + 1;
        }
      }
    }

    return {
      sortedCapsules: this.sortedCapsules,
      tilesU32: this.tilesU32,
      tileWords: tileTotal + pool,
      tilesX,
      tilesY,
      toLightX,
      toLightY,
      toLightZ,
      coneHalfAngle,
      stats: {
        capsuleCount: kept,
        droppedCapsules: Math.max(0, totalInput - kept),
        tileCount,
        tileOverflow,
      },
    };
  }
}

interface RouteBTextureState {
  capsulesTexture: TextureId | undefined;
  capsuleTilesTexture: TextureId | undefined;
  capsuleWidth: number;
  capsuleHeight: number;
  tileHeight: number;
  capsuleStaging: Float32Array;
  tileStaging: Uint32Array;
  uploadScratch: Uint8Array;
}

function uploadRouteBTextureRows(
  assets: KernelAssetApi,
  state: RouteBTextureState,
  textureId: TextureId,
  format: typeof TEXTURE_FORMAT_RGBA32_FLOAT | typeof TEXTURE_FORMAT_RGBA32_UINT,
  width: number,
  texHeight: number,
  rows: number,
  bytes: Uint8Array,
  label: string,
): Result<void, KernelError> {
  if (assets.writeTextureRegion !== undefined) {
    return assets.writeTextureRegion(
      textureId,
      bytes,
      { bytesPerRow: width * 16, rowsPerImage: rows },
      { x: 0, y: 0, z: 0 },
      { width, height: rows, depthOrArrayLayers: 1 },
    );
  }
  let fullBytes = bytes;
  if (rows !== texHeight) {
    const neededBytes = width * texHeight * 16;
    if (state.uploadScratch.byteLength < neededBytes) {
      state.uploadScratch = new Uint8Array(neededBytes);
    }
    const padded = state.uploadScratch.subarray(0, neededBytes);
    padded.set(bytes, 0);
    padded.fill(0, bytes.byteLength);
    fullBytes = padded;
  }
  const updated = assets.createTexture(
    {
      width,
      height: texHeight,
      format,
      usage: GPU_TEX_USAGE_COPY_DST | GPU_TEX_USAGE_TEXTURE_BINDING,
      updateTextureId: textureId,
      label,
    },
    fullBytes,
  );
  return updated.ok ? ok(undefined) : updated;
}

function ensureRouteBCapsuleTextures(
  assets: KernelAssetApi,
  state: RouteBTextureState,
  name: string,
  targetWidth: number,
  targetHeight: number,
): Result<void, KernelError> {
  const capExtent = computeCapsuleShadowTextureExtent(true);
  const tileExtent = computeCapsuleShadowTileTextureExtent(targetWidth, targetHeight, true);
  if (state.capsulesTexture === undefined) {
    const capRes = assets.createTexture(
      {
        width: capExtent.width,
        height: capExtent.height,
        format: TEXTURE_FORMAT_RGBA32_FLOAT,
        usage: GPU_TEX_USAGE_COPY_DST | GPU_TEX_USAGE_TEXTURE_BINDING,
        label: `${name}.route-b-capsules`,
      },
      new Uint8Array(capExtent.width * capExtent.height * 16),
    );
    if (!capRes.ok) return capRes;
    state.capsulesTexture = capRes.value;
    state.capsuleWidth = capExtent.width;
    state.capsuleHeight = capExtent.height;
  }
  if (state.capsuleTilesTexture === undefined || state.tileHeight < tileExtent.height) {
    const nextHeight = Math.max(tileExtent.height, state.tileHeight * 2);
    const tileRes = assets.createTexture(
      {
        width: tileExtent.width,
        height: nextHeight,
        format: TEXTURE_FORMAT_RGBA32_UINT,
        usage: GPU_TEX_USAGE_COPY_DST | GPU_TEX_USAGE_TEXTURE_BINDING,
        label: `${name}.route-b-capsule-tiles`,
      },
      new Uint8Array(tileExtent.width * nextHeight * 16),
    );
    if (!tileRes.ok) return tileRes;
    if (state.capsuleTilesTexture !== undefined) {
      assets.destroyTexture(state.capsuleTilesTexture);
    }
    state.capsuleTilesTexture = tileRes.value;
    state.tileHeight = nextHeight;
  }
  const neededCapFloats = state.capsuleWidth * state.capsuleHeight * 4;
  if (state.capsuleStaging.length < neededCapFloats) {
    state.capsuleStaging = new Float32Array(neededCapFloats);
  }
  const neededTileWords = state.capsuleWidth * state.tileHeight * 4;
  if (state.tileStaging.length < neededTileWords) {
    state.tileStaging = new Uint32Array(neededTileWords);
  }
  return ok(undefined);
}

export function createCapsuleShadowKernelFeature(
  assets: KernelAssetApi,
  options: CapsuleShadowKernelFeatureOptions = {},
): Result<CapsuleShadowKernelFeatureHandle, KernelError> {
  const name = options.name ?? 'kernel.capsule-shadow';
  const stage: KernelRenderFeatureStage = options.stage ?? 'after-opaque';
  const hdrFormat: GPUTextureFormat = options.hdrFormat ?? 'rgba16float';
  const useUniformFallback = options.useUniformFallback === true;
  const allowMsaaDepth = options.supportsMsaaDepth ?? !useUniformFallback;
  let enabled = options.enabled ?? true;
  let routeBConsumed = options.routeBConsumed === true;

  let shader1x: ShaderProgramId | undefined;
  let shaderMsaa: ShaderProgramId | undefined;
  let msaaAttempted = false;
  let shaderFallback: ShaderProgramId | undefined;
  let capsuleBuffer: BufferId | undefined;
  let tileBuffer: BufferId | undefined;
  let tileBufferCapacityWords = 16384 + CAPSULE_SHADOW_TILE_INDEX_CAPACITY;

  if (useUniformFallback) {
    const fbRes = assets.registerShaderProgram({
      code: buildCapsuleShadowFallbackWgsl(),
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_main',
      layoutFamilyId: 0,
      colorFormats: [hdrFormat],
      label: `${name}.shader-fallback`,
    });
    if (!fbRes.ok) return fbRes;
    shaderFallback = fbRes.value;
  } else {
    const shader1xRes = assets.registerShaderProgram({
      code: buildCapsuleShadowWgsl(false),
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_main',
      layoutFamilyId: 0,
      colorFormats: [hdrFormat],
      label: `${name}.shader`,
    });
    if (!shader1xRes.ok) return shader1xRes;
    shader1x = shader1xRes.value;

    const capBufferBytes = CAPSULE_SHADOW_MAX_FRAME_CAPSULES * CAPSULE_SHADOW_WORLD_STRIDE * 4;
    const capBufRes = assets.createBuffer(
      {
        size: capBufferBytes,
        usage: GPU_BUFFER_USAGE_STORAGE | GPU_BUFFER_USAGE_COPY_DST,
        label: `${name}.capsules`,
      },
      new Uint8Array(capBufferBytes),
    );
    if (!capBufRes.ok) return capBufRes;
    capsuleBuffer = capBufRes.value;

    const tileBufRes = assets.createBuffer(
      {
        size: tileBufferCapacityWords * 4,
        usage: GPU_BUFFER_USAGE_STORAGE | GPU_BUFFER_USAGE_COPY_DST,
        label: `${name}.tiles`,
      },
      new Uint8Array(tileBufferCapacityWords * 4),
    );
    if (!tileBufRes.ok) return tileBufRes;
    tileBuffer = tileBufRes.value;
  }

  let params: CapsuleShadowRuntimeInput = {
    active: false,
    capsules: new Float32Array(0),
    capsuleCount: 0,
    lightDirection: [0, -1, 0],
    lightAngularRadius: 0,
    ambientFloor: 0.14,
  };
  let lastStats: CapsuleShadowBinningStats = {
    capsuleCount: 0,
    droppedCapsules: 0,
    tileCount: 0,
    tileOverflow: 0,
  };

  const uboF32 = new Float32Array(24);
  const uboBytes = new Uint8Array(uboF32.buffer);
  const fbUboF32 = new Float32Array(24 + CAPSULE_SHADOW_FALLBACK_MAX_CAPSULES * 8);
  const fbUboBytes = new Uint8Array(fbUboF32.buffer);
  const invVpScratch = new Float32Array(16);
  const baselineTileWords = 16384 + CAPSULE_SHADOW_TILE_INDEX_CAPACITY;
  const binner = new CapsuleShadowTileBinner(tileBufferCapacityWords);
  const routeBState: RouteBTextureState = {
    capsulesTexture: undefined,
    capsuleTilesTexture: undefined,
    capsuleWidth: CAPSULE_SHADOW_TEXTURE_WIDTH,
    capsuleHeight: 0,
    tileHeight: 0,
    capsuleStaging: new Float32Array(0),
    tileStaging: new Uint32Array(0),
    uploadScratch: new Uint8Array(0),
  };

  const resolveMsaaShader = (): ShaderProgramId | undefined => {
    if (!allowMsaaDepth || useUniformFallback) return shader1x;
    if (!msaaAttempted) {
      msaaAttempted = true;
      const shaderMsaaRes = assets.registerShaderProgram({
        code: buildCapsuleShadowWgsl(true),
        vertexEntryPoint: 'vs_main',
        fragmentEntryPoint: 'fs_main',
        layoutFamilyId: 0,
        colorFormats: [hdrFormat],
        label: `${name}.shader-msaa`,
      });
      if (shaderMsaaRes.ok) shaderMsaa = shaderMsaaRes.value;
    }
    return shaderMsaa ?? shader1x;
  };

  const ensureTileBufferCapacity = (neededWords: number): void => {
    if (useUniformFallback || tileBuffer === undefined) return;
    if (neededWords <= tileBufferCapacityWords) return;
    const nextCap = Math.max(neededWords, tileBufferCapacityWords * 2);
    const nextBuf = assets.createBuffer(
      {
        size: nextCap * 4,
        usage: GPU_BUFFER_USAGE_STORAGE | GPU_BUFFER_USAGE_COPY_DST,
        label: `${name}.tiles`,
      },
      new Uint8Array(nextCap * 4),
    );
    if (!nextBuf.ok) return;
    assets.destroyBuffer(tileBuffer);
    tileBuffer = nextBuf.value;
    tileBufferCapacityWords = nextCap;
  };

  const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name,
    stage,
    after: ['kernel.projected-decals'],
    before: [
      'kernel.subsurface-scatter',
      'lumen-hwrt',
      'baked-field',
      'kernel.ssr',
      'kernel.planar-reflection',
      'kernel.atmosphere-sky',
      'kernel.atmosphere-sky.aerial',
      'kernel.volumetric-cloud',
      'kernel.points-lines',
    ],
    get enabled() {
      return enabled;
    },
    install(builder, targets) {
      // Suppress legacy post-opaque Forward HDR multiplication when Route B consumes capsules pre-opaque.
      if (
        routeBConsumed ||
        targets.extras?.forwardScreenData !== undefined ||
        targets.extras?.forwardScreenSurface !== undefined
      ) {
        return ok(undefined);
      }
      const prepassDepth = targets.extras?.['prepass-depth'] ?? targets.extras?.['opaque-depth'];
      const sourceDepth = prepassDepth ?? targets.sceneDepth;
      if (sourceDepth === undefined) return ok(undefined);
      const srcColor = targets.currentColor ?? targets.sceneColor;
      const depthView = builder.view(sourceDepth, { aspect: 'depth-only' });
      const usesPrepassDepth = prepassDepth !== undefined;
      const outRes = builder.createTexture(`${name}.output`, {
        format: hdrFormat,
        ...(targets.sceneScale !== undefined && targets.sceneScale < 0.999
          ? { scale: targets.sceneScale }
          : {}),
      });
      if (!outRes.ok) return outRes;

      let bgId = 0;
      const passRes = builder.addRasterPass('capsule-shadow', {
        when: () => enabled && !routeBConsumed,
        reads: [srcColor, depthView],
        colorAttachments: [
          {
            target: outRes.value,
            loadOp: 'clear',
            storeOp: 'store',
            clearColor: [0, 0, 0, 1],
          },
        ],
        prepare(frame, res) {
          const width = Math.max(1, Math.round(frame.width * (frame.renderScale ?? 1)));
          const height = Math.max(1, Math.round(frame.height * (frame.renderScale ?? 1)));
          const totalInput = Math.min(
            params.capsuleCount,
            Math.floor(params.capsules.length / CAPSULE_SHADOW_WORLD_STRIDE),
          );
          const binned = binner.bin(
            params.capsules,
            params.capsuleCount,
            params.lightDirection,
            params.lightAngularRadius ?? 0,
            frame.camera.position,
            frame.camera.viewProj,
            width,
            height,
          );
          ensureTileBufferCapacity(binner.tileCapacityWords);
          const kept = binned.stats.capsuleCount;
          lastStats = binned.stats;

          if (useUniformFallback) {
            const fbKept = Math.min(kept, CAPSULE_SHADOW_FALLBACK_MAX_CAPSULES);
            lastStats = {
              capsuleCount: fbKept,
              droppedCapsules: Math.max(0, totalInput - fbKept),
              tileCount: binned.stats.tileCount,
              tileOverflow: 0,
            };
            kernelMat4Invert(frame.camera.viewProj, invVpScratch);
            fbUboF32.fill(0);
            fbUboF32.set(invVpScratch, 0);
            fbUboF32[16] = binned.toLightX;
            fbUboF32[17] = binned.toLightY;
            fbUboF32[18] = binned.toLightZ;
            fbUboF32[19] = binned.coneHalfAngle;
            fbUboF32[20] = fbKept;
            fbUboF32[21] = 0;
            fbUboF32[22] = params.ambientFloor ?? 0.14;
            fbUboF32[23] = fbKept > 0 ? 1 : 0;
            if (fbKept > 0) {
              fbUboF32.set(
                binner.sortedCapsules.subarray(0, fbKept * CAPSULE_SHADOW_WORLD_STRIDE),
                24,
              );
            }
            const uboSlice = res.writeUniform(fbUboBytes);
            const b = res.beginBindingSet();
            b.bindUniformSlice(0, uboSlice.offset, uboSlice.length);
            res.bindTexture(b, 1, srcColor);
            res.bindTexture(b, 2, depthView);
            bgId = b.finish();
            return;
          }

          if (kept > 0 && capsuleBuffer !== undefined) {
            assets.writeBuffer(
              capsuleBuffer,
              0,
              binner.sortedCapsulesBytes.subarray(0, kept * CAPSULE_SHADOW_WORLD_STRIDE * 4),
            );
          }
          if (tileBuffer !== undefined) {
            assets.writeBuffer(tileBuffer, 0, binner.tilesBytes.subarray(0, binned.tileWords * 4));
          }

          kernelMat4Invert(frame.camera.viewProj, invVpScratch);
          uboF32.set(invVpScratch, 0);
          uboF32[16] = binned.toLightX;
          uboF32[17] = binned.toLightY;
          uboF32[18] = binned.toLightZ;
          uboF32[19] = binned.coneHalfAngle;
          uboF32[20] = binned.tilesX;
          uboF32[21] = binned.tilesY;
          uboF32[22] = params.ambientFloor ?? 0.14;
          uboF32[23] = kept > 0 ? 1 : 0;

          const uboSlice = res.writeUniform(uboBytes);
          const b = res.beginBindingSet();
          b.bindUniformSlice(0, uboSlice.offset, uboSlice.length);
          res.bindTexture(b, 1, srcColor);
          res.bindTexture(b, 2, depthView);
          if (capsuleBuffer !== undefined) b.bindBuffer(3, capsuleBuffer, 0);
          if (tileBuffer !== undefined) b.bindBuffer(4, tileBuffer, 0);
          bgId = b.finish();
        },
        encode(pass, frame) {
          if (useUniformFallback) {
            if (shaderFallback !== undefined) {
              pass.drawFullscreen(shaderFallback, bgId as BindingSetId);
            }
            return;
          }
          const shader =
            !usesPrepassDepth && frame.sampleCount === 4 && allowMsaaDepth
              ? resolveMsaaShader()
              : shader1x;
          if (shader !== undefined) {
            pass.drawFullscreen(shader, bgId as BindingSetId);
          }
        },
      });
      if (!passRes.ok) return passRes;
      targets.setCurrentColor?.(outRes.value);
      return ok(undefined);
    },
  };

  const prepareRouteBTextures = (
    frame: KernelStandardPipelineFrame,
    width: number,
    height: number,
  ): Result<CapsuleShadowRouteBPrepared, KernelError> => {
    const ensured = ensureRouteBCapsuleTextures(assets, routeBState, name, width, height);
    if (!ensured.ok) return ensured;
    const isActive = enabled && params.active && params.capsuleCount > 0;
    const binned = binner.bin(
      params.capsules,
      isActive ? params.capsuleCount : 0,
      params.lightDirection,
      params.lightAngularRadius ?? 0,
      frame.camera.position,
      frame.camera.viewProj,
      width,
      height,
    );
    lastStats = binned.stats;
    const packed = packCapsuleShadowRouteBTextures(
      binned,
      routeBState.capsuleStaging,
      routeBState.tileStaging,
    );
    const capId = routeBState.capsulesTexture as TextureId;
    const tileId = routeBState.capsuleTilesTexture as TextureId;
    const capUp = uploadRouteBTextureRows(
      assets,
      routeBState,
      capId,
      TEXTURE_FORMAT_RGBA32_FLOAT,
      packed.width,
      routeBState.capsuleHeight,
      packed.capsuleRows,
      packed.capsuleBytes,
      `${name}.route-b-capsules`,
    );
    if (!capUp.ok) return capUp;
    const tileUp = uploadRouteBTextureRows(
      assets,
      routeBState,
      tileId,
      TEXTURE_FORMAT_RGBA32_UINT,
      packed.width,
      routeBState.tileHeight,
      packed.tileRows,
      packed.tileBytes,
      `${name}.route-b-capsule-tiles`,
    );
    if (!tileUp.ok) return tileUp;
    return ok({
      active: isActive && binned.stats.capsuleCount > 0,
      capsulesTextureId: capId,
      capsuleTilesTextureId: tileId,
      width: packed.width,
      capsuleHeight: routeBState.capsuleHeight,
      tileHeight: routeBState.tileHeight,
      coneHalfAngle: isActive && binned.stats.capsuleCount > 0 ? packed.coneHalfAngle : 0,
      tilesX: packed.tilesX,
      tilesY: packed.tilesY,
      stats: packed.stats,
    });
  };

  return ok({
    feature,
    setParams(next) {
      params = next;
    },
    getRuntimeInput() {
      return params;
    },
    getLastStats() {
      return lastStats;
    },
    setEnabled(next) {
      enabled = next;
    },
    isRouteBActive() {
      return enabled && params.active && params.capsuleCount > 0;
    },
    setRouteBConsumed(consumed) {
      routeBConsumed = consumed;
    },
    isRouteBConsumed() {
      return routeBConsumed;
    },
    prepareRouteBTextures,
    trim() {
      binner.trimToBaseline(baselineTileWords);
      if (routeBState.capsuleStaging.length > 0 && !routeBConsumed) {
        routeBState.capsuleStaging = new Float32Array(0);
        routeBState.tileStaging = new Uint32Array(0);
        routeBState.uploadScratch = new Uint8Array(0);
      }
      if (
        !useUniformFallback &&
        tileBuffer !== undefined &&
        tileBufferCapacityWords > baselineTileWords
      ) {
        const nextBuf = assets.createBuffer(
          {
            size: baselineTileWords * 4,
            usage: GPU_BUFFER_USAGE_STORAGE | GPU_BUFFER_USAGE_COPY_DST,
            label: `${name}.tiles`,
          },
          new Uint8Array(baselineTileWords * 4),
        );
        if (nextBuf.ok) {
          assets.destroyBuffer(tileBuffer);
          tileBuffer = nextBuf.value;
          tileBufferCapacityWords = baselineTileWords;
        }
      }
    },
    dispose() {
      if (capsuleBuffer !== undefined) assets.destroyBuffer(capsuleBuffer);
      if (tileBuffer !== undefined) assets.destroyBuffer(tileBuffer);
      if (routeBState.capsulesTexture !== undefined) {
        assets.destroyTexture(routeBState.capsulesTexture);
        routeBState.capsulesTexture = undefined;
      }
      if (routeBState.capsuleTilesTexture !== undefined) {
        assets.destroyTexture(routeBState.capsuleTilesTexture);
        routeBState.capsuleTilesTexture = undefined;
      }
      if (shader1x !== undefined) assets.destroyShaderProgram(shader1x);
      if (shaderMsaa !== undefined) assets.destroyShaderProgram(shaderMsaa);
      if (shaderFallback !== undefined) assets.destroyShaderProgram(shaderFallback);
    },
  });
}
