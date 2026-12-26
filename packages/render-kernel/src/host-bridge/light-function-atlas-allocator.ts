import type { LightFunctionAtlasFormat, LightFunctionUvMode } from '@forgeax/engine-types';
import {
  LIGHT_FUNCTION_ATLAS_MAX_ATLAS_RESOLUTION,
  LIGHT_FUNCTION_ATLAS_SLOT_RESOLUTION_MIN,
  LIGHT_FUNCTION_DEFAULT_DISABLED_BRIGHTNESS,
  LIGHT_FUNCTION_DEFAULT_FADE_DISTANCE,
  LIGHT_FUNCTION_UV_MODE_VALUE,
  type LightFunctionAtlasSettingsData,
  type LightFunctionAtlasSlotAssignment,
  type LightFunctionAtlasSlotResolution,
  type LightFunctionAtlasStatsData,
} from './contracts/index.js';

import {
  computeLightFunctionFadeFraction,
  LIGHT_FUNCTION_FADE_SKIP_THRESHOLD,
} from './light-function-screen.js';

/** Bit 8 of `LightFunctionBakeUniforms.texelSizeTimeFlags.w`: enables UE 5.9 4x bake supersampling. */
export const LIGHT_FUNCTION_BAKE_FLAG_SUPERSAMPLE = 0x100;

/**
 * Bit 15 of `LightFunctionAtlasLightInfo.params.y`: marks a light handled by UE 5.9 Path A
 * (full-resolution screen-space Deferred pass) so batched `standard-deferred-lighting` skips it
 * while Forward / Translucent / Volumetric Fog / Lumen still read its Path B Atlas slot.
 */
export const LIGHT_FUNCTION_INFO_FLAG_DEFERRED_SCREEN_SPACE = 0x8000;

/**
 * Clamp requested Atlas slot resolution against platform 2D texture limits and the 32K
 * u16 half-texel precision ceiling (UE 5.9 `LightFunctionAtlas.cpp:GetLightFunctionAtlasSetup`).
 */
export function clampLightFunctionSlotResolution(
  requestedSlotResolution: number,
  edgeSize: number,
  maxTextureDimension2D = 8192,
): number {
  const safeEdge = Math.max(1, Math.round(edgeSize));
  const platformMax =
    Number.isFinite(maxTextureDimension2D) && maxTextureDimension2D > 0
      ? Math.floor(maxTextureDimension2D)
      : 8192;
  const maxAtlasDim = Math.min(platformMax, LIGHT_FUNCTION_ATLAS_MAX_ATLAS_RESOLUTION);
  const maxPerSlot = Math.max(1, Math.floor(maxAtlasDim / safeEdge));
  const requested = Number.isFinite(requestedSlotResolution)
    ? Math.max(LIGHT_FUNCTION_ATLAS_SLOT_RESOLUTION_MIN, Math.round(requestedSlotResolution))
    : 128;
  return Math.min(requested, maxPerSlot);
}

export const lightFunctionAtlasBytesPerPixel = (format: LightFunctionAtlasFormat): number =>
  format === 'r8unorm' ? 1 : format === 'rgba16float' ? 8 : 4;

export const lightFunctionAtlasFormatFlags = (format: LightFunctionAtlasFormat): 0 | 1 | 2 =>
  format === 'r8unorm' ? 1 : format === 'rgba16float' ? 2 : 0;

const finiteOr = (v: number | undefined, def: number): number =>
  v !== undefined && Number.isFinite(v) ? v : def;

function sanitizeScaleComp(v: number | undefined, def: number): number {
  const n = finiteOr(v, def);
  return Math.abs(n) < 1e-4 ? (n < 0 ? -1e-4 : 1e-4) : n;
}

export function sanitizeLightFunctionFields(input: {
  readonly scale?: ArrayLike<number> | undefined;
  readonly fadeDistance?: number | undefined;
  readonly disabledBrightness?: number | undefined;
  readonly uvMode?: number | LightFunctionUvMode | undefined;
  readonly anchor?: ArrayLike<number> | undefined;
  readonly rollDeg?: number | undefined;
  readonly rectConeAngleDeg?: number | undefined;
}) {
  const uvMode: LightFunctionUvMode =
    input.uvMode === 'clamp' || input.uvMode === LIGHT_FUNCTION_UV_MODE_VALUE.clamp
      ? 'clamp'
      : 'repeat';
  const rawDb = input.disabledBrightness;
  const rawCone = input.rectConeAngleDeg;
  return {
    scale: [
      sanitizeScaleComp(input.scale?.[0], 10),
      sanitizeScaleComp(input.scale?.[1], 10),
      sanitizeScaleComp(input.scale?.[2], 10),
    ] as const,
    fadeDistance: finiteOr(input.fadeDistance, LIGHT_FUNCTION_DEFAULT_FADE_DISTANCE),
    disabledBrightness:
      rawDb !== undefined && Number.isFinite(rawDb)
        ? Math.min(1, Math.max(0, rawDb))
        : LIGHT_FUNCTION_DEFAULT_DISABLED_BRIGHTNESS,
    uvMode,
    anchor: [
      finiteOr(input.anchor?.[0], 0),
      finiteOr(input.anchor?.[1], 0),
      finiteOr(input.anchor?.[2], 0),
    ] as const,
    rollDeg: finiteOr(input.rollDeg, 0),
    rectConeAngleDeg:
      rawCone !== undefined && Number.isFinite(rawCone) ? Math.min(89, Math.max(0, rawCone)) : 0,
  };
}

/** Closed light-type codes packed into `LightFunctionAtlasLightInfo.params.y[0..7]`. */
export const LightFunctionAtlasLightType = Object.freeze({
  POINT: 0,
  SPOT: 1,
  RECT: 2,
  DIRECTIONAL: 3,
} as const);

export type LightFunctionAtlasLightTypeCode =
  (typeof LightFunctionAtlasLightType)[keyof typeof LightFunctionAtlasLightType];

export type LightFunctionLightKind = 'point' | 'spot' | 'rect-area' | 'directional';

/** Extracted immutable LightFunction snapshot attached to a direct-light snapshot. */
export interface LightFunctionSnapshot {
  /** Registered `AssetHandle<'material'>` pointing to a `lightFunction`-domain MaterialAsset. */
  readonly materialHandle: number;
  /** Deduplication identity for Atlas slot sharing (defaults to `materialHandle` for MIC sharing). */
  readonly materialInstanceId: number;
  /** True when the material binds an entity-local VideoAsset or external video texture. */
  readonly usesEntityVideo?: boolean | undefined;
  /** Optional asset GUID for telemetry and debug HUD labels. */
  readonly materialGuid?: string | undefined;
  /** True when the material can be baked view-independently into the 2D Atlas (default `true`). */
  readonly atlasCompatible?: boolean | undefined;
  /** Cooked ShaderRegistry keys per Atlas format (`rgba8unorm` / `r8unorm` / `rgba16float`). */
  readonly bakeShaderKeys?: Readonly<Partial<Record<LightFunctionAtlasFormat, string>>> | undefined;
  /** Cooked ShaderRegistry key for UE Path A full-resolution screen-space pass (`light-function-screen`). */
  readonly screenShaderKey?: string | undefined;
  /** Sanitized projection scale in meters `[x, y, z]`. */
  readonly scale: readonly [number, number, number];
  /** Radial camera fade distance in meters (`<= 0` disables fade). */
  readonly fadeDistance: number;
  /** Fallback brightness in `[0, 1]`. */
  readonly disabledBrightness: number;
  /** UV addressing mode (`repeat` or `clamp`). */
  readonly uvMode: LightFunctionUvMode;
  /** World-space anchor in meters (DirectionalLight origin). */
  readonly anchor: readonly [number, number, number];
  /** Roll angle in degrees. */
  readonly rollDeg: number;
  /** RectAreaLight perspective projection cone half-angle in degrees (`0..89`; `0` = ortho). */
  readonly rectConeAngleDeg: number;
}

/** One light candidate submitted to the stateless Light Function Atlas allocator. */
export interface LightFunctionAtlasCandidate {
  /** Stable entity/key identifying this light (used for `localLfIndexByEntity` & fallback lookups). */
  readonly entityKey: number;
  /** Source World entity when the renderer supplies a separate light identifier. */
  readonly sourceEntity?: number | undefined;
  readonly kind: LightFunctionLightKind;
  /** True only for the sun/primary directional light carried in `View.lightFunctionAtlas.x`. */
  readonly isPrimaryDirectional?: boolean | undefined;
  /** World-space light position (for Point/Spot/Rect); omitted for Directional. */
  readonly position?: ArrayLike<number> | undefined;
  /** Normalized outgoing light direction (for Directional/Spot). */
  readonly direction?: ArrayLike<number> | undefined;
  /** Normalized local +X axis (for Rect/Point pose). */
  readonly axisX?: ArrayLike<number> | undefined;
  /** Normalized local +Y axis (for Rect/Point pose). */
  readonly axisY?: ArrayLike<number> | undefined;
  /** Cosine of Spot outer cone half-angle (for Spot). */
  readonly cosOuter?: number | undefined;
  /** World-space influence radius in meters for Point/Spot/Rect (used for UE Path A fade & scissor). */
  readonly range?: number | undefined;
  /** RectAreaLight world-space width/height in meters (extends bounding sphere radius). */
  readonly rectWidth?: number | undefined;
  readonly rectHeight?: number | undefined;
  /** Attached LightFunction component snapshot. */
  readonly lightFunction: LightFunctionSnapshot;
}

/** One unique Atlas slot scheduled for raster baking in `light-function-atlas-bake`. */
export interface LightFunctionAtlasBakeSlot {
  /** 0-based slot index in `[0 .. edgeSize*edgeSize - 1]`. */
  readonly slotIndex: number;
  /** Slot grid X coordinate in `[0 .. edgeSize - 1]`. */
  readonly gridX: number;
  /** Slot grid Y coordinate in `[0 .. edgeSize - 1]`. */
  readonly gridY: number;
  /** Pixel X origin in the physical Atlas (`gridX * slotResolution`). */
  readonly originX: number;
  /** Pixel Y origin in the physical Atlas (`gridY * slotResolution`). */
  readonly originY: number;
  /** Slot side length in pixels (`64 | 128 | 256`). */
  readonly slotResolution: LightFunctionAtlasSlotResolution;
  /** Material handle to bind at `@group(1)` when baking this slot. */
  readonly materialHandle: number;
  /** Deduplication identity shared by all lights pointing to this slot. */
  readonly materialInstanceId: number;
  /** Entity key of the primary light owning this slot (used for entity-local VideoPlayer lookup). */
  readonly primaryEntityKey: number;
  /** Optional asset GUID for diagnostics/HUD. */
  readonly materialGuid?: string | undefined;
  /** Cooked ShaderRegistry key selected for the active Atlas format. */
  readonly bakeShaderKey?: string | undefined;
}

/** One light's resolved 80B GPU SSBO payload (`lfIndex >= 1`). */
export interface LightFunctionAtlasLightRecord {
  /** 1-based index into `LightFunctionAtlasLightInfo[]` (0 is sentinel). */
  readonly lfIndex: number;
  /** Entity key of the owning light. */
  readonly entityKey: number;
  /** 0-based Atlas slot index backing this light. */
  readonly slotIndex: number;
  readonly lightType: LightFunctionAtlasLightTypeCode;
  readonly uvMode: 0 | 1;
  readonly fadeDistance: number;
  readonly disabledBrightness: number;
  /** Normalized half-texel-inset slot min U (`(originX + 0.5) / atlasResolution`). */
  readonly minU: number;
  /** Normalized half-texel-inset slot min V (`(originY + 0.5) / atlasResolution`). */
  readonly minV: number;
  /** Spot `tan(outerCone)` or Rect `tan(rectConeAngleDeg)`; `0` for ortho Rect/Directional/Point. */
  readonly tanOuter: number;
  /** Column-major `mat4x4<f32>` transforming world space into scaled light space (`+Z` outgoing). */
  readonly worldToLight: Float32Array;
}

/** One light routed to UE 5.9 Path A (full-resolution screen-space Deferred Light Function). */
export interface LightFunctionScreenSpaceLightRecord {
  readonly entityKey: number;
  readonly sourceEntity: number;
  readonly kind: LightFunctionLightKind;
  readonly lightType: LightFunctionAtlasLightTypeCode;
  readonly uvMode: 0 | 1;
  readonly fadeDistance: number;
  readonly disabledBrightness: number;
  /** UE 5.9 `GetLightFunctionFadeFraction` result in `(1/256, 1]`. */
  readonly fadeFraction: number;
  readonly tanOuter: number;
  readonly boundsCenter: readonly [number, number, number];
  /** Influence bounding sphere radius in meters (`Infinity` for Directional). */
  readonly boundsRadius: number;
  readonly materialHandle: number;
  readonly materialGuid?: string | undefined;
  readonly screenShaderKey?: string | undefined;
  readonly worldToLight: Float32Array;
}

/** View parameters used for UE 5.9 Path A `GetLightFunctionFadeFraction` & screen scissor. */
export interface LightFunctionScreenViewInput {
  readonly viewProj: ArrayLike<number>;
  readonly proj?: ArrayLike<number> | undefined;
  readonly width: number;
  readonly height: number;
}

/**
 * Decoupled frame-level plan produced by Prepare and consumed by Record / Pass.
 *
 * Phase 1 uses stateless full rebake (`loadOp: 'clear'`) when `slotsToBake.length > 0`
 * and skips the bake pass entirely when `slotsToBake.length === 0`.
 * Phase 2 can introduce cross-frame slot caching and partial dirty rebakes (`loadOp: 'load'`)
 * purely behind this seam without modifying Record, Pass, or Shaders.
 */
export interface LightFunctionAtlasFramePlan {
  readonly enabled: boolean;
  readonly degraded: boolean;
  /** True on the first frame degradation triggers so the caller emits one structured diagnostic. */
  readonly emitDegradedDiagnostic: boolean;
  readonly format: LightFunctionAtlasFormat;
  readonly formatFlags: 0 | 1 | 2;
  readonly supersample: boolean;
  readonly deferredUsesAtlas: boolean;
  readonly edgeSize: number;
  readonly slotResolution: LightFunctionAtlasSlotResolution;
  readonly atlasResolution: number;
  /** `(slotResolution - 1) / atlasResolution` written to `View.lightFunctionAtlas.y`. */
  readonly uvScale: number;
  /** Load action for `light-function-atlas-bake` (`clear` in Phase 1). */
  readonly loadOp: 'clear' | 'load';
  /** Active unique slots to rasterize this frame (empty => skip bake pass, 0 draws). */
  readonly slotsToBake: readonly LightFunctionAtlasBakeSlot[];
  /** 1-based per-light GPU records to pack into `@binding(42)` SSBO (slot 0 is zero sentinel). */
  readonly lightRecords: readonly LightFunctionAtlasLightRecord[];
  /** Deferred lights routed to UE 5.9 Path A full-resolution screen-space evaluation. */
  readonly screenSpaceLights: readonly LightFunctionScreenSpaceLightRecord[];
  /** `lfIndex` for the primary directional light (`0` if absent/disabled/evicted/degraded). */
  readonly primaryDirectionalLfIndex: number;
  /** Mapping from cluster/local light `entityKey` -> `lfIndex` (`1..N`). */
  readonly localLfIndexByEntity: ReadonlyMap<number, number>;
  /**
   * Color multiplier (`disabledBrightness`) for evicted or `<28`-cap degraded
   * local lights; absent means `1.0` (no CPU attenuation).
   */
  readonly fallbackBrightnessByEntity: ReadonlyMap<number, number>;
  /** Color multiplier for the primary directional light when degraded or evicted (`1.0` normally). */
  readonly primaryFallbackBrightness: number;
  /** Per-frame telemetry snapshot for `LightFunctionAtlasStats`. */
  readonly stats: LightFunctionAtlasStatsData;
}

/** Inputs to `LightFunctionAtlasAllocator.planFrame`. */
export interface LightFunctionAtlasPlanInput {
  readonly settings: LightFunctionAtlasSettingsData;
  /** True when `device.limits.maxSampledTexturesPerShaderStage >= 28` and extended lighting is admitted. */
  readonly extendedLightingAvailable: boolean;
  /** Platform `maxTextureDimension2D` limit (defaults to WebGPU guaranteed 8192). */
  readonly maxTextureDimension2D?: number | undefined;
  /** True when rendering on the Deferred path where UE Path A screen-space passes can execute. */
  readonly deferredScreenSpaceAvailable?: boolean | undefined;
  /** Active camera matrices and viewport dimensions for UE `GetLightFunctionFadeFraction`. */
  readonly screenView?: LightFunctionScreenViewInput | undefined;
  readonly cameraPosition: ArrayLike<number>;
  /** Optional positions of all active scene views; ranks punctual/rect lights by min squared distance across views. */
  readonly cameraPositions?: readonly ArrayLike<number>[] | undefined;
  readonly candidates: readonly LightFunctionAtlasCandidate[];
}

/** Byte size of one `LightFunctionAtlasLightInfo` record in std430 storage layout. */
export const LIGHT_FUNCTION_INFO_STRIDE_BYTES = 80;
export const LIGHT_FUNCTION_INFO_STRIDE_FLOATS = LIGHT_FUNCTION_INFO_STRIDE_BYTES / 4;

/** Buffer growth step in lights for the persistent SSBO (32-light allocation quantum). */
export const LIGHT_FUNCTION_INFO_STEP_LIGHTS = 32;

/** Active uniform payload bytes of `LightFunctionBakeUniform` (2 vec4s = 32B). */
export const LIGHT_FUNCTION_BAKE_UBO_MIN_BINDING_BYTES = 32;

/** Dynamic-offset stride per bake slot (WebGPU minimum uniform buffer offset alignment = 256B). */
export const LIGHT_FUNCTION_BAKE_UBO_STRIDE_BYTES = 256;
export const LIGHT_FUNCTION_BAKE_UBO_STRIDE_FLOATS = LIGHT_FUNCTION_BAKE_UBO_STRIDE_BYTES / 4;

const DEG_TO_RAD = Math.PI / 180;
const F32_SCRATCH = new Float32Array(1);
const U32_SCRATCH = new Uint32Array(F32_SCRATCH.buffer);

/** Convert a JavaScript number (f32) to IEEE 754 binary16 bits (u16). Zero allocations. */
export function f32ToF16Bits(value: number): number {
  F32_SCRATCH[0] = value;
  const bits = U32_SCRATCH[0] as number;
  const sign = (bits >>> 16) & 0x8000;
  const exp = ((bits >>> 23) & 0xff) - 127;
  const mant = bits & 0x7fffff;

  // NaN / Infinity
  if (exp === 128) {
    return mant !== 0 ? sign | 0x7e00 | (mant >>> 13) : sign | 0x7c00;
  }
  // Overflow to infinity
  if (exp > 15) {
    return sign | 0x7c00;
  }
  // Normal binary16
  if (exp >= -14) {
    const halfExp = exp + 15;
    // Round-to-nearest-even
    const rounded = mant + 0x0fff + ((mant >>> 13) & 1);
    if ((rounded & 0x800000) !== 0) {
      const nextExp = halfExp + 1;
      return nextExp >= 31 ? sign | 0x7c00 : sign | (nextExp << 10);
    }
    return sign | (halfExp << 10) | (rounded >>> 13);
  }
  // Subnormal binary16
  if (exp >= -24) {
    const shift = -14 - exp + 13;
    const significand = mant | 0x800000;
    const halfBit = 1 << (shift - 1);
    const lsb = (significand >>> shift) & 1;
    const rounded = (significand + (halfBit - 1) + lsb) >>> shift;
    return sign | rounded;
  }
  // Underflow to signed zero
  return sign;
}

/** Decode IEEE 754 binary16 bits (u16) back to f32. Zero allocations. */
export function f16BitsToF32(halfBits: number): number {
  const h = halfBits & 0xffff;
  const sign = (h & 0x8000) << 16;
  const exp = (h >>> 10) & 0x1f;
  const mant = h & 0x03ff;

  if (exp === 0) {
    if (mant === 0) {
      U32_SCRATCH[0] = sign;
      return F32_SCRATCH[0] as number;
    }
    // Subnormal (10-bit non-zero mantissa normalizes in at most 10 shifts)
    let m = mant;
    let e = -14;
    for (let step = 0; step < 11 && (m & 0x0400) === 0; step++) {
      m <<= 1;
      e -= 1;
    }
    m &= 0x03ff;
    U32_SCRATCH[0] = sign | ((e + 127) << 23) | (m << 13);
    return F32_SCRATCH[0] as number;
  }
  if (exp === 31) {
    U32_SCRATCH[0] = sign | 0x7f800000 | (mant << 13);
    return F32_SCRATCH[0] as number;
  }
  U32_SCRATCH[0] = sign | ((exp + (127 - 15)) << 23) | (mant << 13);
  return F32_SCRATCH[0] as number;
}

/**
 * Pack two normalized `[0, 1)` atlas min-UV scalars as u16/65536 fixed-point
 * values for the light-function atlas.
 *
 * For every power-of-two atlas resolution up to 32768,
 * `(origin + 0.5) / atlasResolution * 65536` is an exact integer in `[1, 65535]`,
 * so `Math.ceil` matches `Math.round` with strictly zero quantization error.
 * Rounding up also ensures non-power-of-two atlas shapes never undershoot the
 * slot's left/top texel center into a neighboring slot.
 */
export function packAtlasMinUvPair(u: number, v: number): number {
  const cu = Number.isFinite(u) ? Math.min(1, Math.max(0, u)) : 0;
  const cv = Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0;
  const iu = Math.min(0xffff, Math.ceil(cu * 65536)) & 0xffff;
  const iv = Math.min(0xffff, Math.ceil(cv * 65536)) & 0xffff;
  return (iu | (iv << 16)) >>> 0;
}

/** Pack `LightFunctionAtlasLightInfo.params.y` u32 bits. */
export function packLightFunctionInfoParamsY(
  lightType: number,
  uvMode: number,
  disabledBrightness: number,
): number {
  const clamped = Number.isFinite(disabledBrightness)
    ? Math.min(1, Math.max(0, disabledBrightness))
    : 0;
  const f16 = f32ToF16Bits(clamped) & 0xffff;
  return ((lightType & 0xff) | ((uvMode & 0xff) << 8) | (f16 << 16)) >>> 0;
}

/** Reinterpret u32 bits as f32 (matches WGSL `bitcast<f32>(u)`). */
export function u32ToF32Bits(word: number): number {
  U32_SCRATCH[0] = word >>> 0;
  return F32_SCRATCH[0] as number;
}

export interface WorldToLightInput {
  readonly kind: LightFunctionLightKind;
  readonly position?: ArrayLike<number> | undefined;
  readonly direction?: ArrayLike<number> | undefined;
  readonly axisX?: ArrayLike<number> | undefined;
  readonly axisY?: ArrayLike<number> | undefined;
  readonly anchor: readonly [number, number, number];
  readonly scale: readonly [number, number, number];
  readonly rollDeg: number;
}

/**
 * Build the column-major `worldToLight` `mat4x4<f32>` in-place into `out`.
 *
 * Local basis conventions:
 * - `+Z` (`F`): outgoing light axis (for Spot/Directional/Rect), or local forward (Point).
 * - `+X` (`R`): projector right (`+u`).
 * - `+Y` (`U`): projector up (`v = 0` image top via `-lv.y` flip in WGSL).
 * - `scale = [sx, sy, sz]` divides local `(x, y, z)` so `sx, sy` scale transverse to
 *   the beam and `sz` scales along the beam.
 * - `rollDeg` rotates `(R, U)` around `+F` for Directional/Spot/Rect, and rotates `(R, F)`
 *   around vertical `+U` for Point so hanging lanterns spin horizontally.
 */
export function buildLightFunctionWorldToLight(
  input: WorldToLightInput,
  out: Float32Array,
): Float32Array {
  let rx: number;
  let ry: number;
  let rz: number;
  let ux: number;
  let uy: number;
  let uz: number;
  let fx: number;
  let fy: number;
  let fz: number;

  if (input.kind === 'directional' || input.kind === 'spot') {
    const dx = input.direction?.[0] ?? 0;
    const dy = input.direction?.[1] ?? -1;
    const dz = input.direction?.[2] ?? 0;
    const dLen = Math.hypot(dx, dy, dz);
    if (dLen > 1e-6) {
      fx = dx / dLen;
      fy = dy / dLen;
      fz = dz / dLen;
    } else {
      fx = 0;
      fy = -1;
      fz = 0;
    }
    // Reference up: world +Y unless nearly parallel to +Y/-Y, in which case world -Z (north).
    const parallelToY = Math.abs(fy) > 0.999;
    const refX = 0;
    const refY = parallelToY ? 0 : 1;
    const refZ = parallelToY ? -1 : 0;
    // R = normalize(cross(F, refUp)) so standing at light looking along F puts +X to the right.
    const cx = fy * refZ - fz * refY;
    const cy = fz * refX - fx * refZ;
    const cz = fx * refY - fy * refX;
    const cLen = Math.hypot(cx, cy, cz);
    if (cLen > 1e-6) {
      rx = cx / cLen;
      ry = cy / cLen;
      rz = cz / cLen;
    } else {
      rx = 1;
      ry = 0;
      rz = 0;
    }
    // U = cross(R, F) points up when looking along F.
    ux = ry * fz - rz * fy;
    uy = rz * fx - rx * fz;
    uz = rx * fy - ry * fx;
  } else {
    // RectAreaLight & PointLight: start from normalized Transform X/Y axes; F = cross(R, U).
    const ax0 = input.axisX?.[0] ?? 1;
    const ax1 = input.axisX?.[1] ?? 0;
    const ax2 = input.axisX?.[2] ?? 0;
    const axLen = Math.hypot(ax0, ax1, ax2);
    if (axLen > 1e-6) {
      rx = ax0 / axLen;
      ry = ax1 / axLen;
      rz = ax2 / axLen;
    } else {
      rx = 1;
      ry = 0;
      rz = 0;
    }
    const ay0 = input.axisY?.[0] ?? 0;
    const ay1 = input.axisY?.[1] ?? 1;
    const ay2 = input.axisY?.[2] ?? 0;
    // Gram-Schmidt orthogonalize Y against X
    const dotXY = ax0 * ay0 + ax1 * ay1 + ax2 * ay2;
    const projY = axLen > 1e-6 ? dotXY / axLen : 0;
    const oyx = ay0 - rx * projY;
    const oyy = ay1 - ry * projY;
    const oyz = ay2 - rz * projY;
    const oyLen = Math.hypot(oyx, oyy, oyz);
    if (oyLen > 1e-6) {
      ux = oyx / oyLen;
      uy = oyy / oyLen;
      uz = oyz / oyLen;
    } else {
      ux = 0;
      uy = 1;
      uz = 0;
    }
    fx = ry * uz - rz * uy;
    fy = rz * ux - rx * uz;
    fz = rx * uy - ry * ux;
    const fLen = Math.hypot(fx, fy, fz);
    if (fLen > 1e-6) {
      fx /= fLen;
      fy /= fLen;
      fz /= fLen;
    } else {
      fx = 0;
      fy = 0;
      fz = 1;
    }
  }

  return writeRolledWorldToLight(input, out, rx, ry, rz, ux, uy, uz, fx, fy, fz);
}

// Keep the basis in scalar precision until the final writes to the caller's matrix.
function writeRolledWorldToLight(
  input: WorldToLightInput,
  out: Float32Array,
  rx: number,
  ry: number,
  rz: number,
  ux: number,
  uy: number,
  uz: number,
  fx: number,
  fy: number,
  fz: number,
): Float32Array {
  // Apply rollDeg
  if (input.rollDeg !== 0 && Number.isFinite(input.rollDeg)) {
    const rad = input.rollDeg * DEG_TO_RAD;
    const c = Math.cos(rad);
    const s = Math.sin(rad);
    if (input.kind === 'point') {
      // Spin horizontally around vertical +U (+Y) axis
      const nrx = rx * c + fx * s;
      const nry = ry * c + fy * s;
      const nrz = rz * c + fz * s;
      const nfx = -rx * s + fx * c;
      const nfy = -ry * s + fy * c;
      const nfz = -rz * s + fz * c;
      rx = nrx;
      ry = nry;
      rz = nrz;
      fx = nfx;
      fy = nfy;
      fz = nfz;
    } else {
      // Roll around outgoing +F (+Z) axis
      const nrx = rx * c + ux * s;
      const nry = ry * c + uy * s;
      const nrz = rz * c + uz * s;
      const nux = -rx * s + ux * c;
      const nuy = -ry * s + uy * c;
      const nuz = -rz * s + uz * c;
      rx = nrx;
      ry = nry;
      rz = nrz;
      ux = nux;
      uy = nuy;
      uz = nuz;
    }
  }

  // Origin O: anchor for DirectionalLight, world position for local lights
  const ox = input.kind === 'directional' ? input.anchor[0] : (input.position?.[0] ?? 0);
  const oy = input.kind === 'directional' ? input.anchor[1] : (input.position?.[1] ?? 0);
  const oz = input.kind === 'directional' ? input.anchor[2] : (input.position?.[2] ?? 0);

  const invSx = 1 / input.scale[0];
  const invSy = 1 / input.scale[1];
  const invSz = 1 / input.scale[2];

  const tx = -(ox * rx + oy * ry + oz * rz) * invSx;
  const ty = -(ox * ux + oy * uy + oz * uz) * invSy;
  const tz = -(ox * fx + oy * fy + oz * fz) * invSz;

  // Column-major mat4x4<f32>
  out[0] = rx * invSx;
  out[1] = ux * invSy;
  out[2] = fx * invSz;
  out[3] = 0;

  out[4] = ry * invSx;
  out[5] = uy * invSy;
  out[6] = fy * invSz;
  out[7] = 0;

  out[8] = rz * invSx;
  out[9] = uz * invSy;
  out[10] = fz * invSz;
  out[11] = 0;

  out[12] = tx;
  out[13] = ty;
  out[14] = tz;
  out[15] = 1;

  return out;
}

/**
 * Compute required capacity in lights (including sentinel slot 0), rounded up to
 * 32-light steps so the persistent SSBO is reused across frames.
 */
export function lightFunctionInfoBufferLightCapacity(activeRecordCount: number): number {
  const needed = Math.max(1, activeRecordCount + 1);
  return Math.ceil(needed / LIGHT_FUNCTION_INFO_STEP_LIGHTS) * LIGHT_FUNCTION_INFO_STEP_LIGHTS;
}

export interface PackedLightFunctionInfoPayload {
  readonly floats: Float32Array;
  readonly byteLength: number;
  readonly slotCount: number;
}

export interface LightFunctionInfoSceneOrder {
  readonly slotByLight: ReadonlyMap<number, number>;
  readonly lightCount: number;
  readonly uvScale: number;
  readonly formatFlags: number;
  /** Entity keys handled by UE Path A full-resolution screen-space Deferred pass. */
  readonly screenSpaceEntityKeys?: ReadonlySet<number> | undefined;
}

/**
 * Pack 1-based `LightFunctionAtlasLightRecord[]` into std430 80B/light staging bytes.
 * Slot 0 is always written as a zero sentinel record.
 * Pass a reusable `out` buffer to achieve zero allocations in steady state.
 */
export function packLightFunctionInfoBuffer(
  records: readonly LightFunctionAtlasLightRecord[],
  out?: Float32Array,
  sceneOrder?: LightFunctionInfoSceneOrder,
): PackedLightFunctionInfoPayload {
  const slotCount = (sceneOrder?.lightCount ?? records.length) + 1;
  const requiredFloats = slotCount * LIGHT_FUNCTION_INFO_STRIDE_FLOATS;
  const floats =
    out !== undefined && out.length >= requiredFloats ? out : new Float32Array(requiredFloats);
  const words = new Uint32Array(floats.buffer, floats.byteOffset, requiredFloats);
  const screenKeys = sceneOrder?.screenSpaceEntityKeys;
  const hasScreenSpace = screenKeys !== undefined && screenKeys.size > 0;

  if (sceneOrder === undefined) {
    words.fill(0, 0, LIGHT_FUNCTION_INFO_STRIDE_FLOATS);
  } else {
    words.fill(0);
    floats[0] = sceneOrder.uvScale;
    floats[1] = sceneOrder.formatFlags;
    floats[2] = hasScreenSpace ? 1 : 0;
  }

  for (let i = 0; i < records.length; i += 1) {
    const rec = records[i] as LightFunctionAtlasLightRecord;
    const slot = sceneOrder === undefined ? i + 1 : sceneOrder.slotByLight.get(rec.entityKey);
    if (slot === undefined) continue;
    const base = slot * LIGHT_FUNCTION_INFO_STRIDE_FLOATS;
    const isScreen = hasScreenSpace && screenKeys.has(rec.entityKey);
    floats[base] = rec.fadeDistance;
    words[base + 1] =
      (packLightFunctionInfoParamsY(rec.lightType, rec.uvMode, rec.disabledBrightness) |
        (isScreen ? LIGHT_FUNCTION_INFO_FLAG_DEFERRED_SCREEN_SPACE : 0)) >>>
      0;
    words[base + 2] = packAtlasMinUvPair(rec.minU, rec.minV);
    floats[base + 3] = rec.tanOuter;
    floats.set(rec.worldToLight, base + 4);
  }

  // Ensure Path A lights without an Atlas slot (e.g. atlas-incompatible or evicted) still carry
  // the deferred screen-space skip bit while leaving worldToLight[3].w == 0 (white fallback for non-deferred).
  if (hasScreenSpace && sceneOrder !== undefined) {
    for (const entityKey of screenKeys) {
      const slot = sceneOrder.slotByLight.get(entityKey);
      if (slot === undefined) continue;
      const base = slot * LIGHT_FUNCTION_INFO_STRIDE_FLOATS;
      words[base + 1] =
        ((words[base + 1] ?? 0) | LIGHT_FUNCTION_INFO_FLAG_DEFERRED_SCREEN_SPACE) >>> 0;
    }
  }

  return {
    floats,
    byteLength: slotCount * LIGHT_FUNCTION_INFO_STRIDE_BYTES,
    slotCount,
  };
}

export interface PackedLightFunctionBakeUniforms {
  readonly floats: Float32Array;
  readonly byteLength: number;
  readonly slotCount: number;
}

/**
 * Pack per-slot 256B dynamic-offset bake uniforms for `light-function-atlas-bake.wgsl`.
 * Each slot `i` sits at dynamic offset `i * 256` bytes.
 */
export function packLightFunctionBakeUniforms(
  slots: readonly LightFunctionAtlasBakeSlot[],
  frameTimeSeconds: number,
  formatFlags: 0 | 1 | 2,
  out?: Float32Array,
  supersample = false,
): PackedLightFunctionBakeUniforms {
  const slotCount = slots.length;
  const requiredFloats = slotCount * LIGHT_FUNCTION_BAKE_UBO_STRIDE_FLOATS;
  const floats =
    out !== undefined && out.length >= requiredFloats ? out : new Float32Array(requiredFloats);
  const words = new Uint32Array(floats.buffer, floats.byteOffset, requiredFloats);
  const safeTime = Number.isFinite(frameTimeSeconds) ? Math.fround(frameTimeSeconds) : 0;
  const packedFlags =
    ((formatFlags & 0xff) | (supersample ? LIGHT_FUNCTION_BAKE_FLAG_SUPERSAMPLE : 0)) >>> 0;

  for (let i = 0; i < slotCount; i += 1) {
    const slot = slots[i] as LightFunctionAtlasBakeSlot;
    const base = i * LIGHT_FUNCTION_BAKE_UBO_STRIDE_FLOATS;
    const scale = 1 / Math.max(1, slot.slotResolution - 1);
    const invRes = 1 / Math.max(1, slot.slotResolution);
    // svPositionToUvScaleBias: (scale, scale, -(originX + 0.5) * scale, -(originY + 0.5) * scale)
    floats[base] = scale;
    floats[base + 1] = scale;
    floats[base + 2] = -(slot.originX + 0.5) * scale;
    floats[base + 3] = -(slot.originY + 0.5) * scale;
    // texelSizeTimeFlags: (1/slotRes, 1/slotRes, frameTime, bitcast<f32>(formatFlags | supersampleFlag))
    floats[base + 4] = invRes;
    floats[base + 5] = invRes;
    floats[base + 6] = safeTime;
    words[base + 7] = packedFlags;
  }

  return {
    floats,
    byteLength: slotCount * LIGHT_FUNCTION_BAKE_UBO_STRIDE_BYTES,
    slotCount,
  };
}

interface MutableSortEntry {
  index: number;
  rank: number;
  distSq: number;
}

interface MutableBakeSlot {
  slotIndex: number;
  gridX: number;
  gridY: number;
  originX: number;
  originY: number;
  slotResolution: LightFunctionAtlasSlotResolution;
  materialHandle: number;
  materialInstanceId: number;
  primaryEntityKey: number;
  materialGuid: string | undefined;
  bakeShaderKey: string | undefined;
}

interface MutableLightRecord {
  lfIndex: number;
  entityKey: number;
  slotIndex: number;
  lightType: LightFunctionAtlasLightTypeCode;
  uvMode: 0 | 1;
  fadeDistance: number;
  disabledBrightness: number;
  minU: number;
  minV: number;
  tanOuter: number;
  readonly worldToLight: Float32Array;
}

interface MutableSlotAssignment {
  slotIndex: number;
  gridX: number;
  gridY: number;
  materialHandle: number;
  materialInstanceId: number;
  materialGuid: string | undefined;
  lightCount: number;
  primaryLightKind: LightFunctionLightKind;
}

function lightTypeCodeOf(kind: LightFunctionLightKind): LightFunctionAtlasLightTypeCode {
  switch (kind) {
    case 'point':
      return LightFunctionAtlasLightType.POINT;
    case 'spot':
      return LightFunctionAtlasLightType.SPOT;
    case 'rect-area':
      return LightFunctionAtlasLightType.RECT;
    case 'directional':
      return LightFunctionAtlasLightType.DIRECTIONAL;
  }
}

function computeTanOuter(candidate: LightFunctionAtlasCandidate): number {
  if (candidate.kind === 'spot') {
    const cosOuter = candidate.cosOuter ?? 0.5;
    const clampedCos = Math.min(0.999999, Math.max(1e-4, cosOuter));
    const sinOuter = Math.sqrt(Math.max(0, 1 - clampedCos * clampedCos));
    return sinOuter / clampedCos;
  }
  if (candidate.kind === 'rect-area') {
    const deg = candidate.lightFunction.rectConeAngleDeg;
    if (deg > 0) {
      return Math.tan(Math.min(89, deg) * DEG_TO_RAD);
    }
    return 0;
  }
  return 0;
}

function compareSortEntries(a: MutableSortEntry, b: MutableSortEntry): number {
  if (a.rank !== b.rank) return a.rank - b.rank;
  if (a.distSq !== b.distSq) return a.distSq - b.distSq;
  return a.index - b.index;
}

function selectBakeShaderKey(
  format: LightFunctionAtlasStatsData['format'],
  bakeShaderKeys: LightFunctionAtlasCandidate['lightFunction']['bakeShaderKeys'],
): string | undefined {
  if (format === 'r8unorm') return bakeShaderKeys?.r8unorm;
  if (format === 'rgba8unorm') return bakeShaderKeys?.rgba8unorm;
  return bakeShaderKeys?.rgba16float;
}

function minDistanceSqToViews(
  position: ArrayLike<number> | undefined,
  cameraPosition: ArrayLike<number>,
  cameraPositions: readonly ArrayLike<number>[] | undefined,
): number {
  const px = position?.[0] ?? 0;
  const py = position?.[1] ?? 0;
  const pz = position?.[2] ?? 0;
  if (cameraPositions !== undefined && cameraPositions.length > 0) {
    let minDistSq = Number.POSITIVE_INFINITY;
    for (let v = 0; v < cameraPositions.length; v += 1) {
      const vp = cameraPositions[v];
      if (vp === undefined) continue;
      const dx = px - (vp[0] ?? 0);
      const dy = py - (vp[1] ?? 0);
      const dz = pz - (vp[2] ?? 0);
      const dSq = dx * dx + dy * dy + dz * dz;
      if (dSq < minDistSq) minDistSq = dSq;
    }
    return Number.isFinite(minDistSq) ? minDistSq : 0;
  }
  const dx = px - (cameraPosition[0] ?? 0);
  const dy = py - (cameraPosition[1] ?? 0);
  const dz = pz - (cameraPosition[2] ?? 0);
  return dx * dx + dy * dy + dz * dz;
}

interface MutableScreenLightRecord {
  entityKey: number;
  sourceEntity: number;
  kind: LightFunctionLightKind;
  lightType: LightFunctionAtlasLightTypeCode;
  uvMode: 0 | 1;
  fadeDistance: number;
  disabledBrightness: number;
  fadeFraction: number;
  tanOuter: number;
  readonly boundsCenter: [number, number, number];
  boundsRadius: number;
  materialHandle: number;
  materialGuid: string | undefined;
  screenShaderKey: string | undefined;
  readonly worldToLight: Float32Array;
}

function computeCandidateBoundsRadius(candidate: LightFunctionAtlasCandidate): number {
  if (candidate.kind === 'directional') return Number.POSITIVE_INFINITY;
  const range = candidate.range;
  if (range === undefined || !Number.isFinite(range) || range <= 0) {
    return Number.POSITIVE_INFINITY;
  }
  if (candidate.kind === 'rect-area') {
    const hw = (candidate.rectWidth ?? 1) * 0.5;
    const hh = (candidate.rectHeight ?? 1) * 0.5;
    return Math.hypot(range, hw, hh);
  }
  return range;
}

/**
 * Per-renderer stateless Light Function Atlas slot allocator.
 *
 * Reuses internal entry/record pools across frames to keep steady-state
 * per-frame heap allocations at zero within established capacity.
 */
export class LightFunctionAtlasAllocator {
  private readonly sortPool: MutableSortEntry[] = [];
  private readonly activeSortEntries: MutableSortEntry[] = [];
  private readonly slotPool: MutableBakeSlot[] = [];
  private readonly activeSlots: MutableBakeSlot[] = [];
  private readonly recordPool: MutableLightRecord[] = [];
  private readonly activeRecords: MutableLightRecord[] = [];
  private readonly screenRecordPool: MutableScreenLightRecord[] = [];
  private readonly activeScreenRecords: MutableScreenLightRecord[] = [];
  private readonly assignmentPool: MutableSlotAssignment[] = [];
  private readonly activeAssignments: MutableSlotAssignment[] = [];
  private readonly slotByMaterialKey = new Map<number, number>();
  private readonly entityVideoSlotsByMaterial = new Map<number, Map<number, number>>();
  private readonly assignmentIndexBySlot = new Map<number, number>();
  private readonly localLfIndexByEntity = new Map<number, number>();
  private readonly fallbackBrightnessByEntity = new Map<number, number>();
  private emittedDegradedDiagnostic = false;

  /** Reset one-shot diagnostic state (for example on device loss / recreation). */
  resetDiagnostics(): void {
    this.emittedDegradedDiagnostic = false;
  }

  private buildPlanResult(params: {
    readonly enabled: boolean;
    readonly degraded: boolean;
    readonly emitDegradedDiagnostic: boolean;
    readonly format: LightFunctionAtlasFormat;
    readonly formatFlags: 0 | 1 | 2;
    readonly supersample: boolean;
    readonly deferredUsesAtlas: boolean;
    readonly edgeSize: number;
    readonly slotResolution: number;
    readonly atlasResolution: number;
    readonly maxSlots: number;
    readonly uvScale: number;
    readonly activeLights: number;
    readonly deduplicatedCount: number;
    readonly evictedCount: number;
    readonly primaryDirectionalLfIndex: number;
    readonly primaryFallbackBrightness: number;
    readonly hasPhysicalAtlas: boolean;
  }): LightFunctionAtlasFramePlan {
    const stats = this.buildStats({
      activeLights: params.activeLights,
      uniqueSlots: this.activeSlots.length,
      deduplicatedCount: params.deduplicatedCount,
      evictedCount: params.evictedCount,
      screenSpaceCount: this.activeScreenRecords.length,
      degraded: params.degraded,
      enabled: params.enabled,
      supersample: params.supersample,
      deferredUsesAtlas: params.deferredUsesAtlas,
      format: params.format,
      edgeSize: params.edgeSize,
      slotResolution: params.slotResolution,
      atlasResolution: params.atlasResolution,
      maxSlots: params.maxSlots,
      hasPhysicalAtlas: params.hasPhysicalAtlas,
    });
    return {
      enabled: params.enabled,
      degraded: params.degraded,
      emitDegradedDiagnostic: params.emitDegradedDiagnostic,
      format: params.format,
      formatFlags: params.formatFlags,
      supersample: params.supersample,
      deferredUsesAtlas: params.deferredUsesAtlas,
      edgeSize: params.edgeSize,
      slotResolution: params.slotResolution,
      atlasResolution: params.atlasResolution,
      uvScale: params.uvScale,
      loadOp: 'clear',
      slotsToBake: this.activeSlots as readonly LightFunctionAtlasBakeSlot[],
      lightRecords: this.activeRecords as readonly LightFunctionAtlasLightRecord[],
      screenSpaceLights: this.activeScreenRecords as readonly LightFunctionScreenSpaceLightRecord[],
      primaryDirectionalLfIndex: params.primaryDirectionalLfIndex,
      localLfIndexByEntity: this.localLfIndexByEntity,
      fallbackBrightnessByEntity: this.fallbackBrightnessByEntity,
      primaryFallbackBrightness: params.primaryFallbackBrightness,
      stats,
    };
  }

  private assignCandidate(
    candidate: LightFunctionAtlasCandidate,
    edgeSize: number,
    slotResolution: number,
    atlasResolution: number,
    maxSlots: number,
    format: LightFunctionAtlasFormat,
    deferredScreenSpaceAvailable: boolean,
    deferredUsesAtlas: boolean,
    screenView: LightFunctionScreenViewInput | undefined,
    counters: {
      deduplicatedCount: number;
      evictedCount: number;
      primaryDirectionalLfIndex: number;
      primaryFallbackBrightness: number;
    },
  ): void {
    const lf = candidate.lightFunction;
    const atlasCompatible = lf.atlasCompatible !== false;
    let hasAtlasSlot = false;
    let evicted = false;

    if (atlasCompatible) {
      let slotIndex = this.lookupAssignedSlot(candidate);
      if (slotIndex !== undefined) {
        counters.deduplicatedCount += 1;
        this.incrementSlotLightCount(slotIndex);
        hasAtlasSlot = true;
      } else if (this.activeSlots.length >= maxSlots) {
        counters.evictedCount += 1;
        evicted = true;
      } else {
        slotIndex = this.allocateBakeSlot(candidate, edgeSize, slotResolution, format);
        hasAtlasSlot = true;
      }
      if (hasAtlasSlot && slotIndex !== undefined) {
        const lfIndex = this.appendLightRecord(
          candidate,
          slotIndex,
          edgeSize,
          slotResolution,
          atlasResolution,
        );
        if (candidate.isPrimaryDirectional) {
          counters.primaryDirectionalLfIndex = lfIndex;
        } else {
          this.localLfIndexByEntity.set(candidate.entityKey, lfIndex);
        }
      }
    }

    const wantsScreenSpace =
      deferredScreenSpaceAvailable && (!deferredUsesAtlas || !atlasCompatible || evicted);
    const routedToScreenSpace =
      wantsScreenSpace && this.tryRouteCandidateToScreenSpace(candidate, screenView);

    if (!hasAtlasSlot && !routedToScreenSpace) {
      if (candidate.isPrimaryDirectional) {
        counters.primaryFallbackBrightness = lf.disabledBrightness;
      } else {
        this.fallbackBrightnessByEntity.set(candidate.entityKey, lf.disabledBrightness);
      }
    }
  }

  private tryRouteCandidateToScreenSpace(
    candidate: LightFunctionAtlasCandidate,
    screenView: LightFunctionScreenViewInput | undefined,
  ): boolean {
    const boundsRadius = computeCandidateBoundsRadius(candidate);
    const fadeFraction =
      candidate.kind === 'directional' || screenView === undefined
        ? 1
        : computeLightFunctionFadeFraction(
            screenView.viewProj,
            screenView.proj,
            screenView.width,
            screenView.height,
            candidate.position ?? [0, 0, 0],
            boundsRadius,
          );
    if (fadeFraction <= LIGHT_FUNCTION_FADE_SKIP_THRESHOLD) {
      return false;
    }
    this.appendScreenSpaceRecord(candidate, fadeFraction, boundsRadius);
    return true;
  }

  planFrame(input: LightFunctionAtlasPlanInput): LightFunctionAtlasFramePlan {
    const {
      settings,
      extendedLightingAvailable,
      maxTextureDimension2D,
      deferredScreenSpaceAvailable = false,
      screenView,
      cameraPosition,
      cameraPositions,
      candidates,
    } = input;
    const edgeSize = settings.edgeSize;
    const slotResolution = clampLightFunctionSlotResolution(
      settings.slotResolution,
      edgeSize,
      maxTextureDimension2D,
    );
    const atlasResolution = edgeSize * slotResolution;
    const maxSlots = edgeSize * edgeSize;
    const format = settings.format;
    const formatFlags = lightFunctionAtlasFormatFlags(format);
    const supersample = settings.supersample === true;
    const deferredUsesAtlas = settings.deferredUsesAtlas !== false;
    // Power-of-two atlases (up to 32768) have exact u16/65536 minUv encoding and use the
    // exact half-texel span; non-power-of-two edgeSizes deduct 2/65536 to offset ceil rounding.
    const isPowerOfTwoAtlas =
      atlasResolution > 0 && (atlasResolution & (atlasResolution - 1)) === 0;
    const uvScale = isPowerOfTwoAtlas
      ? (slotResolution - 1) / atlasResolution
      : Math.max(0, (slotResolution - 1) / atlasResolution - 2 / 65536);

    this.activeSortEntries.length = 0;
    this.activeSlots.length = 0;
    this.activeRecords.length = 0;
    this.activeScreenRecords.length = 0;
    this.activeAssignments.length = 0;
    this.slotByMaterialKey.clear();
    for (const byEntity of this.entityVideoSlotsByMaterial.values()) {
      byEntity.clear();
    }
    this.assignmentIndexBySlot.clear();
    this.localLfIndexByEntity.clear();
    this.fallbackBrightnessByEntity.clear();

    const activeLights = candidates.length;
    if (!settings.enabled || activeLights === 0) {
      return this.buildPlanResult({
        enabled: settings.enabled,
        degraded: false,
        emitDegradedDiagnostic: false,
        format,
        formatFlags,
        supersample,
        deferredUsesAtlas,
        edgeSize,
        slotResolution,
        atlasResolution,
        maxSlots,
        uvScale,
        activeLights,
        deduplicatedCount: 0,
        evictedCount: 0,
        primaryDirectionalLfIndex: 0,
        primaryFallbackBrightness: 1,
        hasPhysicalAtlas: false,
      });
    }

    // Capability gate (<28 sampled textures per stage): skip Atlas and attenuate
    // affected lights on CPU by `disabledBrightness` + emit one-shot diagnostic.
    if (!extendedLightingAvailable) {
      const emitDegradedDiagnostic = !this.emittedDegradedDiagnostic;
      this.emittedDegradedDiagnostic = true;
      let primaryFallbackBrightness = 1;
      for (let i = 0; i < activeLights; i += 1) {
        const candidate = candidates[i] as LightFunctionAtlasCandidate;
        const brightness = candidate.lightFunction.disabledBrightness;
        if (candidate.isPrimaryDirectional) {
          primaryFallbackBrightness = brightness;
        } else {
          this.fallbackBrightnessByEntity.set(candidate.entityKey, brightness);
        }
      }
      return this.buildPlanResult({
        enabled: true,
        degraded: true,
        emitDegradedDiagnostic,
        format,
        formatFlags,
        supersample,
        deferredUsesAtlas,
        edgeSize,
        slotResolution,
        atlasResolution,
        maxSlots,
        uvScale,
        activeLights,
        deduplicatedCount: 0,
        evictedCount: activeLights,
        primaryDirectionalLfIndex: 0,
        primaryFallbackBrightness,
        hasPhysicalAtlas: false,
      });
    }

    this.sortCandidates(candidates, cameraPosition, cameraPositions, activeLights);

    const counters = {
      deduplicatedCount: 0,
      evictedCount: 0,
      primaryDirectionalLfIndex: 0,
      primaryFallbackBrightness: 1,
    };
    for (let s = 0; s < this.activeSortEntries.length; s += 1) {
      const entry = this.activeSortEntries[s] as MutableSortEntry;
      this.assignCandidate(
        candidates[entry.index] as LightFunctionAtlasCandidate,
        edgeSize,
        slotResolution,
        atlasResolution,
        maxSlots,
        format,
        deferredScreenSpaceAvailable,
        deferredUsesAtlas,
        screenView,
        counters,
      );
    }

    return this.buildPlanResult({
      enabled: true,
      degraded: false,
      emitDegradedDiagnostic: false,
      format,
      formatFlags,
      supersample,
      deferredUsesAtlas,
      edgeSize,
      slotResolution,
      atlasResolution,
      maxSlots,
      uvScale,
      activeLights,
      deduplicatedCount: counters.deduplicatedCount,
      evictedCount: counters.evictedCount,
      primaryDirectionalLfIndex: counters.primaryDirectionalLfIndex,
      primaryFallbackBrightness: counters.primaryFallbackBrightness,
      hasPhysicalAtlas: this.activeSlots.length > 0,
    });
  }

  private appendScreenSpaceRecord(
    candidate: LightFunctionAtlasCandidate,
    fadeFraction: number,
    boundsRadius: number,
  ): void {
    const lf = candidate.lightFunction;
    const poolIdx = this.activeScreenRecords.length;
    const tanOuter = computeTanOuter(candidate);
    const lightType = lightTypeCodeOf(candidate.kind);
    const uvMode: 0 | 1 = lf.uvMode === 'clamp' ? 1 : 0;
    const sourceEntity = candidate.sourceEntity ?? candidate.entityKey;
    const cx = candidate.position?.[0] ?? 0;
    const cy = candidate.position?.[1] ?? 0;
    const cz = candidate.position?.[2] ?? 0;

    let rec = this.screenRecordPool[poolIdx];
    if (rec === undefined) {
      rec = {
        entityKey: candidate.entityKey,
        sourceEntity,
        kind: candidate.kind,
        lightType,
        uvMode,
        fadeDistance: lf.fadeDistance,
        disabledBrightness: lf.disabledBrightness,
        fadeFraction,
        tanOuter,
        boundsCenter: [cx, cy, cz],
        boundsRadius,
        materialHandle: lf.materialHandle,
        materialGuid: lf.materialGuid,
        screenShaderKey: lf.screenShaderKey,
        worldToLight: new Float32Array(16),
      };
      this.screenRecordPool[poolIdx] = rec;
    } else {
      rec.entityKey = candidate.entityKey;
      rec.sourceEntity = sourceEntity;
      rec.kind = candidate.kind;
      rec.lightType = lightType;
      rec.uvMode = uvMode;
      rec.fadeDistance = lf.fadeDistance;
      rec.disabledBrightness = lf.disabledBrightness;
      rec.fadeFraction = fadeFraction;
      rec.tanOuter = tanOuter;
      rec.boundsCenter[0] = cx;
      rec.boundsCenter[1] = cy;
      rec.boundsCenter[2] = cz;
      rec.boundsRadius = boundsRadius;
      rec.materialHandle = lf.materialHandle;
      rec.materialGuid = lf.materialGuid;
      rec.screenShaderKey = lf.screenShaderKey;
    }

    buildLightFunctionWorldToLight(
      {
        kind: candidate.kind,
        position: candidate.position,
        direction: candidate.direction,
        axisX: candidate.axisX,
        axisY: candidate.axisY,
        anchor: lf.anchor,
        scale: lf.scale,
        rollDeg: lf.rollDeg,
      },
      rec.worldToLight,
    );
    this.activeScreenRecords.push(rec);
  }

  private lookupAssignedSlot(candidate: LightFunctionAtlasCandidate): number | undefined {
    const lf = candidate.lightFunction;
    const materialKey = lf.materialInstanceId;
    if (lf.usesEntityVideo === true) {
      return this.entityVideoSlotsByMaterial
        .get(materialKey)
        ?.get(candidate.sourceEntity ?? candidate.entityKey);
    }
    return this.slotByMaterialKey.get(materialKey);
  }

  private incrementSlotLightCount(slotIndex: number): void {
    const assignmentIdx = this.assignmentIndexBySlot.get(slotIndex);
    if (assignmentIdx !== undefined) {
      (this.activeAssignments[assignmentIdx] as MutableSlotAssignment).lightCount += 1;
    }
  }

  private allocateBakeSlot(
    candidate: LightFunctionAtlasCandidate,
    edgeSize: number,
    slotResolution: LightFunctionAtlasSlotResolution,
    format: LightFunctionAtlasStatsData['format'],
  ): number {
    const lf = candidate.lightFunction;
    const materialKey = lf.materialInstanceId;
    const slotIdxInPool = this.activeSlots.length;
    const slotIndex = slotIdxInPool;
    const gridX = slotIndex % edgeSize;
    const gridY = Math.floor(slotIndex / edgeSize);
    const originX = gridX * slotResolution;
    const originY = gridY * slotResolution;
    const bakeShaderKey = selectBakeShaderKey(format, lf.bakeShaderKeys);
    const sourceEntity = candidate.sourceEntity ?? candidate.entityKey;

    let slot = this.slotPool[slotIdxInPool];
    if (slot === undefined) {
      slot = {
        slotIndex,
        gridX,
        gridY,
        originX,
        originY,
        slotResolution,
        materialHandle: lf.materialHandle,
        materialInstanceId: materialKey,
        primaryEntityKey: sourceEntity,
        materialGuid: lf.materialGuid,
        bakeShaderKey,
      };
      this.slotPool[slotIdxInPool] = slot;
    } else {
      slot.slotIndex = slotIndex;
      slot.gridX = gridX;
      slot.gridY = gridY;
      slot.originX = originX;
      slot.originY = originY;
      slot.slotResolution = slotResolution;
      slot.materialHandle = lf.materialHandle;
      slot.materialInstanceId = materialKey;
      slot.primaryEntityKey = sourceEntity;
      slot.materialGuid = lf.materialGuid;
      slot.bakeShaderKey = bakeShaderKey;
    }
    this.activeSlots.push(slot);

    if (lf.usesEntityVideo === true) {
      let byEntity = this.entityVideoSlotsByMaterial.get(materialKey);
      if (byEntity === undefined) {
        byEntity = new Map<number, number>();
        this.entityVideoSlotsByMaterial.set(materialKey, byEntity);
      }
      byEntity.set(sourceEntity, slotIndex);
    } else {
      this.slotByMaterialKey.set(materialKey, slotIndex);
    }

    let assignment = this.assignmentPool[slotIdxInPool];
    if (assignment === undefined) {
      assignment = {
        slotIndex,
        gridX,
        gridY,
        materialHandle: lf.materialHandle,
        materialInstanceId: materialKey,
        materialGuid: lf.materialGuid,
        lightCount: 1,
        primaryLightKind: candidate.kind,
      };
      this.assignmentPool[slotIdxInPool] = assignment;
    } else {
      assignment.slotIndex = slotIndex;
      assignment.gridX = gridX;
      assignment.gridY = gridY;
      assignment.materialHandle = lf.materialHandle;
      assignment.materialInstanceId = materialKey;
      assignment.materialGuid = lf.materialGuid;
      assignment.lightCount = 1;
      assignment.primaryLightKind = candidate.kind;
    }
    this.assignmentIndexBySlot.set(slotIndex, this.activeAssignments.length);
    this.activeAssignments.push(assignment);
    return slotIndex;
  }

  private appendLightRecord(
    candidate: LightFunctionAtlasCandidate,
    slotIndex: number,
    edgeSize: number,
    slotResolution: number,
    atlasResolution: number,
  ): number {
    const lf = candidate.lightFunction;
    const recPoolIdx = this.activeRecords.length;
    const lfIndex = recPoolIdx + 1;
    const gridX = slotIndex % edgeSize;
    const gridY = Math.floor(slotIndex / edgeSize);
    const minU = (gridX * slotResolution + 0.5) / atlasResolution;
    const minV = (gridY * slotResolution + 0.5) / atlasResolution;
    const tanOuter = computeTanOuter(candidate);
    const lightType = lightTypeCodeOf(candidate.kind);
    const uvMode: 0 | 1 = lf.uvMode === 'clamp' ? 1 : 0;

    let record = this.recordPool[recPoolIdx];
    if (record === undefined) {
      record = {
        lfIndex,
        entityKey: candidate.entityKey,
        slotIndex,
        lightType,
        uvMode,
        fadeDistance: lf.fadeDistance,
        disabledBrightness: lf.disabledBrightness,
        minU,
        minV,
        tanOuter,
        worldToLight: new Float32Array(16),
      };
      this.recordPool[recPoolIdx] = record;
    } else {
      record.lfIndex = lfIndex;
      record.entityKey = candidate.entityKey;
      record.slotIndex = slotIndex;
      record.lightType = lightType;
      record.uvMode = uvMode;
      record.fadeDistance = lf.fadeDistance;
      record.disabledBrightness = lf.disabledBrightness;
      record.minU = minU;
      record.minV = minV;
      record.tanOuter = tanOuter;
    }

    buildLightFunctionWorldToLight(
      {
        kind: candidate.kind,
        position: candidate.position,
        direction: candidate.direction,
        axisX: candidate.axisX,
        axisY: candidate.axisY,
        anchor: lf.anchor,
        scale: lf.scale,
        rollDeg: lf.rollDeg,
      },
      record.worldToLight,
    );
    this.activeRecords.push(record);
    return lfIndex;
  }

  private sortCandidates(
    candidates: LightFunctionAtlasPlanInput['candidates'],
    cameraPosition: LightFunctionAtlasPlanInput['cameraPosition'],
    cameraPositions: LightFunctionAtlasPlanInput['cameraPositions'],
    activeLights: number,
  ): void {
    // Build reusable sort keys: primary directional rank 0, additional directional rank 1,
    // punctual/rect lights rank 2 sorted by minimum squared distance across active scene views.
    for (let i = 0; i < activeLights; i += 1) {
      const candidate = candidates[i] as LightFunctionAtlasCandidate;
      let entry = this.sortPool[i];
      if (entry === undefined) {
        entry = { index: i, rank: 2, distSq: 0 };
        this.sortPool[i] = entry;
      }
      entry.index = i;
      if (candidate.isPrimaryDirectional) {
        entry.rank = 0;
        entry.distSq = 0;
      } else if (candidate.kind === 'directional') {
        entry.rank = 1;
        entry.distSq = 0;
      } else {
        entry.rank = 2;
        entry.distSq = minDistanceSqToViews(candidate.position, cameraPosition, cameraPositions);
      }
      this.activeSortEntries.push(entry);
    }
    if (this.activeSortEntries.length > 1) {
      this.activeSortEntries.sort(compareSortEntries);
    }
  }

  private buildStats(input: {
    readonly activeLights: number;
    readonly uniqueSlots: number;
    readonly deduplicatedCount: number;
    readonly evictedCount: number;
    readonly screenSpaceCount: number;
    readonly degraded: boolean;
    readonly enabled: boolean;
    readonly supersample: boolean;
    readonly deferredUsesAtlas: boolean;
    readonly format: LightFunctionAtlasStatsData['format'];
    readonly edgeSize: number;
    readonly slotResolution: LightFunctionAtlasStatsData['slotResolution'];
    readonly atlasResolution: number;
    readonly maxSlots: number;
    readonly hasPhysicalAtlas: boolean;
  }): LightFunctionAtlasStatsData {
    const atlasMemoryBytes = input.hasPhysicalAtlas
      ? input.atlasResolution *
        input.atlasResolution *
        lightFunctionAtlasBytesPerPixel(input.format)
      : 0;
    return {
      activeLights: input.activeLights,
      uniqueSlots: input.uniqueSlots,
      deduplicatedCount: input.deduplicatedCount,
      evictedCount: input.evictedCount,
      screenSpaceCount: input.screenSpaceCount,
      degraded: input.degraded,
      enabled: input.enabled,
      supersample: input.supersample,
      deferredUsesAtlas: input.deferredUsesAtlas,
      format: input.format,
      edgeSize: input.edgeSize,
      slotResolution: input.slotResolution,
      atlasResolution: input.atlasResolution,
      atlasMemoryBytes,
      maxSlots: input.maxSlots,
      slotAssignments: this.activeAssignments as readonly LightFunctionAtlasSlotAssignment[],
    };
  }
}
