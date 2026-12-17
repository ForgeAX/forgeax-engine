// @forgeax/engine-render — Light Function Atlas GPU ABI packers and worldToLight builder.
//
// Byte-frozen ABI matching `packages/shader/src/lighting-light-function.wgsl`
// and `packages/shader/src/light-function-atlas-bake.wgsl`:
//   - `LightFunctionAtlasLightInfo` SSBO (@group(0) @binding(42)): 80 bytes / light (std430)
//       [0..3]  params       : vec4<f32>
//                 .x = fadeDistance (m; <= 0 disables fade)
//                 .y = bitcast<f32>(lightType | (uvMode << 8) | (f16(disabledBrightness) << 16))
//                 .z = bitcast<f32>(u16(minU * 65536) | (u16(minV * 65536) << 16))
//                 .w = tanOuter (Spot tan(outer) or Rect tan(cone); 0 for ortho/point/directional)
//       [4..19] worldToLight : mat4x4<f32> (column-major, +Z outgoing, +X right, +Y up)
//   - `LightFunctionBakeUniform` dynamic UBO (@group(0) @binding(0)): 256-byte stride / slot
//       [0..3]  svPositionToUvScaleBias : vec4<f32> (scale, scale, -(originX+0.5)*scale, -(originY+0.5)*scale)
//       [4..7]  texelSizeTimeFlags      : vec4<f32> (1/slotRes, 1/slotRes, frameTime, bitcast<f32>(formatFlags))

import type {
  LightFunctionAtlasBakeSlot,
  LightFunctionAtlasLightRecord,
  LightFunctionLightKind,
} from '../prepare/light-function-atlas/types';

/** Byte size of one `LightFunctionAtlasLightInfo` record in std430 storage layout. */
export const LIGHT_FUNCTION_INFO_STRIDE_BYTES = 80;
export const LIGHT_FUNCTION_INFO_STRIDE_FLOATS = LIGHT_FUNCTION_INFO_STRIDE_BYTES / 4;

/** Buffer growth step in lights for the persistent SSBO (aligned with UE5 32-light step). */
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
 * values (matching UE5 LightFunctionAtlas).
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

  if (sceneOrder === undefined) {
    words.fill(0, 0, LIGHT_FUNCTION_INFO_STRIDE_FLOATS);
  } else {
    words.fill(0);
    floats[0] = sceneOrder.uvScale;
    floats[1] = sceneOrder.formatFlags;
  }

  for (let i = 0; i < records.length; i += 1) {
    const rec = records[i] as LightFunctionAtlasLightRecord;
    const slot = sceneOrder === undefined ? i + 1 : sceneOrder.slotByLight.get(rec.entityKey);
    if (slot === undefined) continue;
    const base = slot * LIGHT_FUNCTION_INFO_STRIDE_FLOATS;
    floats[base] = rec.fadeDistance;
    words[base + 1] = packLightFunctionInfoParamsY(
      rec.lightType,
      rec.uvMode,
      rec.disabledBrightness,
    );
    words[base + 2] = packAtlasMinUvPair(rec.minU, rec.minV);
    floats[base + 3] = rec.tanOuter;
    floats.set(rec.worldToLight, base + 4);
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
): PackedLightFunctionBakeUniforms {
  const slotCount = slots.length;
  const requiredFloats = slotCount * LIGHT_FUNCTION_BAKE_UBO_STRIDE_FLOATS;
  const floats =
    out !== undefined && out.length >= requiredFloats ? out : new Float32Array(requiredFloats);
  const words = new Uint32Array(floats.buffer, floats.byteOffset, requiredFloats);
  const safeTime = Number.isFinite(frameTimeSeconds) ? Math.fround(frameTimeSeconds) : 0;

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
    // texelSizeTimeFlags: (1/slotRes, 1/slotRes, frameTime, bitcast<f32>(formatFlags))
    floats[base + 4] = invRes;
    floats[base + 5] = invRes;
    floats[base + 6] = safeTime;
    words[base + 7] = formatFlags >>> 0;
  }

  return {
    floats,
    byteLength: slotCount * LIGHT_FUNCTION_BAKE_UBO_STRIDE_BYTES,
    slotCount,
  };
}
