// Allocation-explicit matrix and mesh packing for the unified RenderKernel pipeline.
// Follows AGENTS.md required-output convention (never defaults `out = new Float32Array(...)`).

/** Column-major WebGPU Reverse-Z [1, 0] NDC perspective projection matrix (near -> 1, far -> 0). */
export function kernelMat4Perspective(
  fovYRad: number,
  aspect: number,
  near: number,
  far: number,
  out: Float32Array,
): Float32Array;
export function kernelMat4Perspective(
  out: Float32Array,
  fovYRad: number,
  aspect: number,
  near: number,
  far: number,
): Float32Array;
export function kernelMat4Perspective(
  a0: number | Float32Array,
  a1: number,
  a2: number,
  a3: number,
  a4: number | Float32Array,
): Float32Array {
  const outFirst = typeof a0 !== 'number';
  const fovYRad = outFirst ? a1 : a0;
  const aspect = outFirst ? a2 : a1;
  const near = outFirst ? a3 : a2;
  const far = outFirst ? (a4 as number) : a3;
  const out = outFirst ? a0 : (a4 as Float32Array);
  const f = 1.0 / Math.tan(fovYRad * 0.5);
  const nf = 1.0 / (far - near);
  out.fill(0, 0, 16);
  out[0] = f / Math.max(aspect, 1e-5);
  out[5] = f;
  out[10] = near * nf;
  out[11] = -1;
  // The infinite Reverse-Z limit is near. Evaluating Infinity * 0 yields NaN.
  out[14] = far === Infinity ? near : far * near * nf;
  return out;
}

/** Projection range for depth decoding. The scene's logical culling distance can stay finite. */
export function projectionFar(camera: {
  readonly proj?: ArrayLike<number> | undefined;
  readonly far?: number | undefined;
}): number | undefined {
  const p = camera.proj;
  return p?.[10] === 0 && p[11] === -1 && p[15] === 0 ? Infinity : camera.far;
}

/** Column-major WebGPU Standard-Z [0, 1] NDC perspective projection matrix (for shadow maps). */
export function kernelMat4PerspectiveStandard(
  fovYRad: number,
  aspect: number,
  near: number,
  far: number,
  out: Float32Array,
): Float32Array {
  const f = 1.0 / Math.tan(fovYRad * 0.5);
  const nf = 1.0 / (near - far);
  out.fill(0, 0, 16);
  out[0] = f / Math.max(aspect, 1e-5);
  out[5] = f;
  out[10] = far * nf;
  out[11] = -1;
  out[14] = far * near * nf;
  return out;
}

/** Column-major WebGPU Standard-Z [0, 1] NDC orthographic projection matrix (for shadow maps). */
export function kernelMat4Ortho(
  left: number,
  right: number,
  bottom: number,
  top: number,
  near: number,
  far: number,
  out: Float32Array,
): Float32Array {
  const rl = 1 / (right - left);
  const tb = 1 / (top - bottom);
  const nf = 1 / (near - far);
  out.fill(0, 0, 16);
  out[0] = 2 * rl;
  out[5] = 2 * tb;
  out[10] = nf;
  out[12] = -(right + left) * rl;
  out[13] = -(top + bottom) * tb;
  out[14] = near * nf;
  out[15] = 1;
  return out;
}

/** Column-major WebGPU Reverse-Z [1, 0] NDC orthographic projection matrix (near -> 1, far -> 0). */
export function kernelMat4OrthoReverseZ(
  left: number,
  right: number,
  bottom: number,
  top: number,
  near: number,
  far: number,
  out: Float32Array,
): Float32Array {
  const rl = 1 / (right - left);
  const tb = 1 / (top - bottom);
  const nf = 1 / (far - near);
  out.fill(0, 0, 16);
  out[0] = 2 * rl;
  out[5] = 2 * tb;
  out[10] = nf;
  out[12] = -(right + left) * rl;
  out[13] = -(top + bottom) * tb;
  out[14] = far * nf;
  out[15] = 1;
  return out;
}

/**
 * Precomputes `InvDeviceZToWorldZTransform` + `ScreenToViewSpace` coefficients from a
 * column-major 4x4 projection matrix in float64 precision, writing 8 floats (2 `vec4<f32>`) into
 * `out[offset..offset+7]`:
 *
 * - `out[offset + 0..3]` (`invDeviceZToViewZ`):
 *   - Perspective: `(0, 0, c0, c1)` where `1 / z_view = c0 * (1 - d) + c1 * d`
 *     (`c0 = -P22 / P32`, `c1 = (P23 - P22) / P32`). Both terms share the same sign on both
 *     Forward-Z and Reverse-Z `[0, 1]` depth buffers, avoiding `O(1/near)` cancellation.
 *   - Orthographic: `(P33 / P22, -P32 / P22, 0, 0)` where `z_view = V0 * d + V1`.
 * - `out[offset + 4..7]` (`screenToViewSpace`):
 *   `(scaleX, scaleY, biasX, biasY)` mapping top-left UV `(u, v) in [0, 1]^2` to:
 *   - Perspective: `viewPos.xy = (uv * scale + bias) * z_view` (supports asymmetric/TAA frustums).
 *   - Orthographic: `viewPos.xy = uv * scale + bias`.
 */
export function packViewUnprojectParams(
  proj: Float32Array | undefined,
  out: Float32Array,
  offset = 0,
): Float32Array {
  if (proj === undefined || proj.length < 16) {
    // Default ~55 deg RH WebGPU [0, 1] perspective fallback (near = 0.1, far = 1000).
    const invF = 0.52;
    out[offset] = 0;
    out[offset + 1] = 0;
    out[offset + 2] = -10.0;
    out[offset + 3] = -0.001;
    out[offset + 4] = -2 * invF;
    out[offset + 5] = 2 * invF;
    out[offset + 6] = invF;
    out[offset + 7] = -invF;
    return out;
  }

  const p00 = proj[0] ?? 1;
  const p11 = proj[5] ?? 1;
  const p20 = proj[8] ?? 0;
  const p21 = proj[9] ?? 0;
  const p22 = proj[10] ?? -1;
  const p23 = proj[11] ?? -1;
  const p30 = proj[12] ?? 0;
  const p31 = proj[13] ?? 0;
  const p32 = proj[14] ?? -0.1;
  const p33 = proj[15] ?? 0;

  const invP00 = Math.abs(p00) > 1e-6 ? 1 / p00 : 1;
  const invP11 = Math.abs(p11) > 1e-6 ? 1 / p11 : 1;

  if (Math.abs(p23) > 1e-6 && Math.abs(p33) < 1e-6) {
    // Perspective projection: w_clip = p23 * z_view.
    const invP32 = Math.abs(p32) > 1e-12 ? 1 / p32 : -10;
    out[offset] = 0;
    out[offset + 1] = 0;
    out[offset + 2] = -p22 * invP32;
    out[offset + 3] = (p23 - p22) * invP32;
    out[offset + 4] = 2 * p23 * invP00;
    out[offset + 5] = -2 * p23 * invP11;
    out[offset + 6] = (-p23 - p20) * invP00;
    out[offset + 7] = (p23 - p21) * invP11;
    return out;
  }

  // Orthographic projection: w_clip = p33.
  const wClip = Math.abs(p33) > 1e-6 ? p33 : 1;
  const invP22 = Math.abs(p22) > 1e-6 ? 1 / p22 : -1;
  out[offset] = wClip * invP22;
  out[offset + 1] = -p32 * invP22;
  out[offset + 2] = 0;
  out[offset + 3] = 0;
  out[offset + 4] = 2 * wClip * invP00;
  out[offset + 5] = -2 * wClip * invP11;
  out[offset + 6] = (-wClip - p30) * invP00;
  out[offset + 7] = (wClip - p31) * invP11;
  return out;
}

/** Column-major right-handed look-at view matrix. */
export function kernelMat4LookAt(
  eye: readonly [number, number, number],
  target: readonly [number, number, number],
  up: readonly [number, number, number],
  out: Float32Array,
): Float32Array;
export function kernelMat4LookAt(
  out: Float32Array,
  eye: readonly [number, number, number],
  target: readonly [number, number, number],
  up: readonly [number, number, number],
): Float32Array;
export function kernelMat4LookAt(
  a0: readonly [number, number, number] | Float32Array,
  a1: readonly [number, number, number],
  a2: readonly [number, number, number],
  a3: readonly [number, number, number] | Float32Array,
): Float32Array {
  const outFirst = a0 instanceof Float32Array && a0.length >= 16;
  const eye = (outFirst ? a1 : a0) as readonly [number, number, number];
  const target = (outFirst ? a2 : a1) as readonly [number, number, number];
  const up = (outFirst ? a3 : a2) as readonly [number, number, number];
  const out = (outFirst ? a0 : a3) as Float32Array;
  let zx = eye[0] - target[0];
  let zy = eye[1] - target[1];
  let zz = eye[2] - target[2];
  const zSq = zx * zx + zy * zy + zz * zz;
  let len = zSq > 1e-200 && zSq < 1e200 ? Math.sqrt(zSq) : Math.hypot(zx, zy, zz);
  if (len < 1e-6) {
    zz = 1;
    len = 1;
  }
  zx /= len;
  zy /= len;
  zz /= len;
  return writeViewBasis(eye, up, out, zx, zy, zz);
}

function writeViewBasis(
  eye: readonly [number, number, number],
  up: readonly [number, number, number],
  out: Float32Array,
  zx: number,
  zy: number,
  zz: number,
): Float32Array {
  let xx = up[1] * zz - up[2] * zy;
  let xy = up[2] * zx - up[0] * zz;
  let xz = up[0] * zy - up[1] * zx;
  const xSq = xx * xx + xy * xy + xz * xz;
  const len = xSq > 1e-200 && xSq < 1e200 ? Math.sqrt(xSq) : Math.hypot(xx, xy, xz);
  if (len < 1e-6) {
    xx = 1;
    xy = 0;
    xz = 0;
  } else {
    xx /= len;
    xy /= len;
    xz /= len;
  }
  const yx = zy * xz - zz * xy;
  const yy = zz * xx - zx * xz;
  const yz = zx * xy - zy * xx;
  out[0] = xx;
  out[1] = yx;
  out[2] = zx;
  out[3] = 0;
  out[4] = xy;
  out[5] = yy;
  out[6] = zy;
  out[7] = 0;
  out[8] = xz;
  out[9] = yz;
  out[10] = zz;
  out[11] = 0;
  out[12] = -(xx * eye[0] + xy * eye[1] + xz * eye[2]);
  out[13] = -(yx * eye[0] + yy * eye[1] + yz * eye[2]);
  out[14] = -(zx * eye[0] + zy * eye[1] + zz * eye[2]);
  out[15] = 1;
  return out;
}

/** Column-major 4x4 matrix multiply (`out = a * b`). */
function isAllZeroMat4(m: ArrayLike<number>): boolean {
  for (let i = 0; i < 16; i++) {
    if ((m[i] ?? 0) !== 0) return false;
  }
  return true;
}

export function kernelMat4Multiply(
  a: ArrayLike<number>,
  b: ArrayLike<number>,
  out: Float32Array,
): Float32Array;
export function kernelMat4Multiply(
  out: Float32Array,
  a: ArrayLike<number>,
  b: ArrayLike<number>,
): Float32Array;
export function kernelMat4Multiply(
  m0: ArrayLike<number> | Float32Array,
  m1: ArrayLike<number>,
  m2: ArrayLike<number> | Float32Array,
): Float32Array {
  const outFirst = m0 instanceof Float32Array && isAllZeroMat4(m0) && !isAllZeroMat4(m2);
  const a = outFirst ? m1 : m0;
  const b = outFirst ? m2 : m1;
  const out = (outFirst ? m0 : m2) as Float32Array;
  const a0 = a[0] as number;
  const a1 = a[1] as number;
  const a2 = a[2] as number;
  const a3 = a[3] as number;
  const a4 = a[4] as number;
  const a5 = a[5] as number;
  const a6 = a[6] as number;
  const a7 = a[7] as number;
  const a8 = a[8] as number;
  const a9 = a[9] as number;
  const a10 = a[10] as number;
  const a11 = a[11] as number;
  const a12 = a[12] as number;
  const a13 = a[13] as number;
  const a14 = a[14] as number;
  const a15 = a[15] as number;
  const b0 = b[0] as number;
  const b1 = b[1] as number;
  const b2 = b[2] as number;
  const b3 = b[3] as number;
  const b4 = b[4] as number;
  const b5 = b[5] as number;
  const b6 = b[6] as number;
  const b7 = b[7] as number;
  const b8 = b[8] as number;
  const b9 = b[9] as number;
  const b10 = b[10] as number;
  const b11 = b[11] as number;
  const b12 = b[12] as number;
  const b13 = b[13] as number;
  const b14 = b[14] as number;
  const b15 = b[15] as number;
  out[0] = a0 * b0 + a4 * b1 + a8 * b2 + a12 * b3;
  out[1] = a1 * b0 + a5 * b1 + a9 * b2 + a13 * b3;
  out[2] = a2 * b0 + a6 * b1 + a10 * b2 + a14 * b3;
  out[3] = a3 * b0 + a7 * b1 + a11 * b2 + a15 * b3;
  out[4] = a0 * b4 + a4 * b5 + a8 * b6 + a12 * b7;
  out[5] = a1 * b4 + a5 * b5 + a9 * b6 + a13 * b7;
  out[6] = a2 * b4 + a6 * b5 + a10 * b6 + a14 * b7;
  out[7] = a3 * b4 + a7 * b5 + a11 * b6 + a15 * b7;
  out[8] = a0 * b8 + a4 * b9 + a8 * b10 + a12 * b11;
  out[9] = a1 * b8 + a5 * b9 + a9 * b10 + a13 * b11;
  out[10] = a2 * b8 + a6 * b9 + a10 * b10 + a14 * b11;
  out[11] = a3 * b8 + a7 * b9 + a11 * b10 + a15 * b11;
  out[12] = a0 * b12 + a4 * b13 + a8 * b14 + a12 * b15;
  out[13] = a1 * b12 + a5 * b13 + a9 * b14 + a13 * b15;
  out[14] = a2 * b12 + a6 * b13 + a10 * b14 + a14 * b15;
  out[15] = a3 * b12 + a7 * b13 + a11 * b14 + a15 * b15;
  return out;
}

/** Column-major 4x4 matrix inversion; a singular input writes identity to the first 16 elements. */
export function kernelMat4Invert(m: ArrayLike<number>, out: Float32Array): Float32Array {
  const m00 = m[0] as number;
  const m01 = m[1] as number;
  const m02 = m[2] as number;
  const m03 = m[3] as number;
  const m10 = m[4] as number;
  const m11 = m[5] as number;
  const m12 = m[6] as number;
  const m13 = m[7] as number;
  const m20 = m[8] as number;
  const m21 = m[9] as number;
  const m22 = m[10] as number;
  const m23 = m[11] as number;
  const m30 = m[12] as number;
  const m31 = m[13] as number;
  const m32 = m[14] as number;
  const m33 = m[15] as number;

  const b00 = m00 * m11 - m01 * m10;
  const b01 = m00 * m12 - m02 * m10;
  const b02 = m00 * m13 - m03 * m10;
  const b03 = m01 * m12 - m02 * m11;
  const b04 = m01 * m13 - m03 * m11;
  const b05 = m02 * m13 - m03 * m12;
  const b06 = m20 * m31 - m21 * m30;
  const b07 = m20 * m32 - m22 * m30;
  const b08 = m20 * m33 - m23 * m30;
  const b09 = m21 * m32 - m22 * m31;
  const b10 = m21 * m33 - m23 * m31;
  const b11 = m22 * m33 - m23 * m32;

  let det = b00 * b11 - b01 * b10 + b02 * b09 + b03 * b08 - b04 * b07 + b05 * b06;
  if (Math.abs(det) < 1e-12) {
    out.fill(0, 0, 16);
    out[0] = 1;
    out[5] = 1;
    out[10] = 1;
    out[15] = 1;
    return out;
  }
  det = 1 / det;
  out[0] = (m11 * b11 - m12 * b10 + m13 * b09) * det;
  out[1] = (m02 * b10 - m01 * b11 - m03 * b09) * det;
  out[2] = (m31 * b05 - m32 * b04 + m33 * b03) * det;
  out[3] = (m22 * b04 - m21 * b05 - m23 * b03) * det;
  out[4] = (m12 * b08 - m10 * b11 - m13 * b07) * det;
  out[5] = (m00 * b11 - m02 * b08 + m03 * b07) * det;
  out[6] = (m32 * b02 - m30 * b05 - m33 * b01) * det;
  out[7] = (m20 * b05 - m22 * b02 + m23 * b01) * det;
  out[8] = (m10 * b10 - m11 * b08 + m13 * b06) * det;
  out[9] = (m01 * b08 - m00 * b10 - m03 * b06) * det;
  out[10] = (m30 * b04 - m31 * b02 + m33 * b00) * det;
  out[11] = (m21 * b02 - m20 * b04 - m23 * b00) * det;
  out[12] = (m11 * b07 - m10 * b09 - m12 * b06) * det;
  out[13] = (m00 * b09 - m01 * b07 + m02 * b06) * det;
  out[14] = (m31 * b01 - m30 * b03 - m32 * b00) * det;
  out[15] = (m20 * b03 - m21 * b01 + m22 * b00) * det;
  return out;
}

/** Only adaptive scaling uses percentage steps. A fixed pixel target must keep its exact ratio. */
export function normalizeSceneScale(value: number, fixed = false): number {
  return fixed ? value : Math.max(0.5, Math.min(1, Math.round(value * 100) / 100));
}

/**
 * Scene color, depth, velocity, jitter and TemporalUpscaler share the active view rectangle.
 * Fixed percentages round up each axis (SceneRendering.cpp, PrepareViewRectsForRendering).
 * WebGPU textures use this extent directly. Workgroup padding is never part of the view.
 * Adaptive DRS retains its 8-pixel grid.
 */
export function resolveRenderScaledExtent(
  surfaceWidth: number,
  surfaceHeight: number,
  renderScale: number | undefined,
  fixedSceneScale = false,
): { readonly width: number; readonly height: number } {
  const w = Math.max(1, surfaceWidth | 0);
  const h = Math.max(1, surfaceHeight | 0);
  if (renderScale === undefined || renderScale >= 0.999) {
    return { width: w, height: h };
  }
  // An explicit pixel budget must survive percentage quantization and DRS alignment.
  if (fixedSceneScale)
    return {
      width: Math.max(1, Math.ceil(Math.fround(w * renderScale))),
      height: Math.max(1, Math.ceil(Math.fround(h * renderScale))),
    };
  const s = Math.max(0.5, Math.min(1, renderScale));
  if (w < 8 || h < 8) return { width: w, height: h };
  return {
    width: Math.max(8, Math.floor((w * s) / 8) * 8),
    height: Math.max(8, Math.floor((h * s) / 8) * 8),
  };
}

/** Packs separate position/normal/uv/tangent streams into 12-float (48B) standard kernel vertices. */
export function packKernelMeshVertices(
  positions: ArrayLike<number>,
  normals?: ArrayLike<number> | undefined,
  uvs?: ArrayLike<number> | undefined,
  tangents?: ArrayLike<number> | undefined,
): Float32Array {
  const count = Math.floor(positions.length / 3);
  const out = new Float32Array(count * 12);
  for (let i = 0; i < count; i++) {
    const b = i * 12;
    const p = i * 3;
    out[b] = positions[p] as number;
    out[b + 1] = positions[p + 1] as number;
    out[b + 2] = positions[p + 2] as number;
    const nx = normals !== undefined ? (normals[p] as number) : 0;
    const ny = normals !== undefined ? (normals[p + 1] as number) : 1;
    const nz = normals !== undefined ? (normals[p + 2] as number) : 0;
    out[b + 3] = nx;
    out[b + 4] = ny;
    out[b + 5] = nz;
    out[b + 6] = uvs !== undefined ? (uvs[i * 2] as number) : 0;
    out[b + 7] = uvs !== undefined ? (uvs[i * 2 + 1] as number) : 0;
    if (tangents !== undefined && i * 4 + 3 < tangents.length) {
      out[b + 8] = tangents[i * 4] as number;
      out[b + 9] = tangents[i * 4 + 1] as number;
      out[b + 10] = tangents[i * 4 + 2] as number;
      out[b + 11] = tangents[i * 4 + 3] as number;
    } else {
      const refX = Math.abs(ny) < 0.9 ? 0 : 1;
      const refY = Math.abs(ny) < 0.9 ? 1 : 0;
      let tx = refY * nz;
      let ty = -refX * nz;
      let tz = refX * ny - refY * nx;
      const len = Math.hypot(tx, ty, tz);
      if (len > 1e-5) {
        tx /= len;
        ty /= len;
        tz /= len;
      } else {
        tx = 1;
        ty = 0;
        tz = 0;
      }
      out[b + 8] = tx;
      out[b + 9] = ty;
      out[b + 10] = tz;
      out[b + 11] = 1;
    }
  }
  return out;
}

/** Computes axis-aligned local bounds from interleaved vertices of the given float stride. */
export function computeInterleavedBounds(
  vertices: Float32Array,
  strideFloats: number,
): { readonly min: [number, number, number]; readonly max: [number, number, number] } {
  const count = Math.floor(vertices.length / strideFloats);
  if (count <= 0) {
    return { min: [-0.5, -0.5, -0.5], max: [0.5, 0.5, 0.5] };
  }
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let minZ = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  let maxZ = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < count; i++) {
    const b = i * strideFloats;
    const x = vertices[b] as number;
    const y = vertices[b + 1] as number;
    const z = vertices[b + 2] as number;
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }
  return { min: [minX, minY, minZ], max: [maxX, maxY, maxZ] };
}

const DESKTOP_VERTEX_STRIDE_FLOATS = 12;
const DESKTOP_SKINNED_VERTEX_STRIDE_FLOATS = 20;

function writeFallbackTangent(
  nx: number,
  ny: number,
  nz: number,
  out: Float32Array,
  offset: number,
  packedRows: boolean,
  floatNormals: boolean,
): void {
  out[offset] = 1;
  out[offset + 1] = 0;
  out[offset + 2] = 0;
  if (Math.abs(ny) < 0.99) {
    // Every finite float32 square and their sum fit in a double, including subnormal inputs.
    const squared = nz * nz + nx * nx;
    const len = floatNormals && Number.isFinite(squared) ? Math.sqrt(squared) : Math.hypot(nz, -nx);
    if (packedRows || len > 1e-6) {
      const divisor = len || 1;
      out[offset] = nz / divisor;
      out[offset + 2] = -nx / divisor;
    }
  }
  out[offset + 3] = 1;
}

// Both public array packers also accept borrowed component windows. Their offsets and
// strides are expressed in elements of the underlying typed array.
interface DesktopVertexChannel {
  readonly data: ArrayLike<number>;
  readonly offset: number;
  readonly stride: number;
  readonly count: number;
}

type DesktopVertexInput = ArrayLike<number> | DesktopVertexChannel;

function vertexChannel(input: DesktopVertexInput, width: number): DesktopVertexChannel {
  if ('length' in input)
    return { data: input, offset: 0, stride: width, count: Math.floor(input.length / width) };
  return input;
}

function writeBaseVertexAttributes(
  out: Float32Array,
  base: number,
  index: number,
  px: number,
  py: number,
  pz: number,
  normals: DesktopVertexChannel | undefined,
  uvs: DesktopVertexChannel | undefined,
  tangents: DesktopVertexChannel | undefined,
  packedRows: boolean,
  floatNormals: boolean,
): void {
  let nx = 0;
  let ny = 1;
  let nz = 0;
  if (normals !== undefined) {
    const start = normals.offset + index * normals.stride;
    nx = (normals.data[start + 0] as number | undefined) ?? 0;
    ny = (normals.data[start + 1] as number | undefined) ?? 1;
    nz = (normals.data[start + 2] as number | undefined) ?? 0;
  }
  let u = 0;
  let v = 0;
  if (uvs !== undefined) {
    const start = uvs.offset + index * uvs.stride;
    u = (uvs.data[start + 0] as number | undefined) ?? 0;
    v = (uvs.data[start + 1] as number | undefined) ?? 0;
  }
  out[base + 0] = px;
  out[base + 1] = py;
  out[base + 2] = pz;
  out[base + 3] = nx;
  out[base + 4] = ny;
  out[base + 5] = nz;
  out[base + 6] = u;
  out[base + 7] = v;
  if (tangents !== undefined && index < tangents.count) {
    const start = tangents.offset + index * tangents.stride;
    out[base + 8] = tangents.data[start + 0] as number;
    out[base + 9] = tangents.data[start + 1] as number;
    out[base + 10] = tangents.data[start + 2] as number;
    out[base + 11] = tangents.data[start + 3] as number;
  } else {
    writeFallbackTangent(nx, ny, nz, out, base + 8, packedRows, floatNormals);
  }
}

function writeSkinnedVertexAttributes(
  out: Float32Array,
  base: number,
  index: number,
  skinIndices: DesktopVertexChannel | undefined,
  skinWeights: DesktopVertexChannel | undefined,
): void {
  if (skinIndices !== undefined) {
    const start = skinIndices.offset + index * skinIndices.stride;
    out[base + 12] = (skinIndices.data[start + 0] as number | undefined) ?? 0;
    out[base + 13] = (skinIndices.data[start + 1] as number | undefined) ?? 0;
    out[base + 14] = (skinIndices.data[start + 2] as number | undefined) ?? 0;
    out[base + 15] = (skinIndices.data[start + 3] as number | undefined) ?? 0;
  } else {
    out[base + 12] = 0;
    out[base + 13] = 0;
    out[base + 14] = 0;
    out[base + 15] = 0;
  }
  let w0 = 1;
  let w1 = 0;
  let w2 = 0;
  let w3 = 0;
  if (skinWeights !== undefined) {
    const start = skinWeights.offset + index * skinWeights.stride;
    w0 = (skinWeights.data[start + 0] as number | undefined) ?? 1;
    w1 = (skinWeights.data[start + 1] as number | undefined) ?? 0;
    w2 = (skinWeights.data[start + 2] as number | undefined) ?? 0;
    w3 = (skinWeights.data[start + 3] as number | undefined) ?? 0;
  }
  const wSum = w0 + w1 + w2 + w3;
  if (wSum > 1e-6) {
    out[base + 16] = w0 / wSum;
    out[base + 17] = w1 / wSum;
    out[base + 18] = w2 / wSum;
    out[base + 19] = w3 / wSum;
  } else {
    out[base + 16] = 1;
    out[base + 17] = 0;
    out[base + 18] = 0;
    out[base + 19] = 0;
  }
}

function packDesktopChannels(
  stride: number,
  positionInput: DesktopVertexInput,
  normalInput?: DesktopVertexInput,
  uvInput?: DesktopVertexInput,
  tangentInput?: DesktopVertexInput,
  indexInput?: DesktopVertexInput,
  weightInput?: DesktopVertexInput,
) {
  const packedRows = !('length' in positionInput);
  const positions = vertexChannel(positionInput, 3);
  const normals = normalInput === undefined ? undefined : vertexChannel(normalInput, 3);
  const uvs = uvInput === undefined ? undefined : vertexChannel(uvInput, 2);
  const tangents = tangentInput === undefined ? undefined : vertexChannel(tangentInput, 4);
  const indices = indexInput === undefined ? undefined : vertexChannel(indexInput, 4);
  const weights = weightInput === undefined ? undefined : vertexChannel(weightInput, 4);
  const floatNormals = normals?.data instanceof Float32Array;
  const vertexCount = positions.count;
  const vertices = new Float32Array(vertexCount * stride);
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let minZ = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  let maxZ = Number.NEGATIVE_INFINITY;

  for (let i = 0; i < vertexCount; i++) {
    const start = positions.offset + i * positions.stride;
    const px = positions.data[start + 0] as number;
    const py = positions.data[start + 1] as number;
    const pz = positions.data[start + 2] as number;
    if (px < minX) minX = px;
    if (py < minY) minY = py;
    if (pz < minZ) minZ = pz;
    if (px > maxX) maxX = px;
    if (py > maxY) maxY = py;
    if (pz > maxZ) maxZ = pz;

    const base = i * stride;
    writeBaseVertexAttributes(
      vertices,
      base,
      i,
      px,
      py,
      pz,
      normals,
      uvs,
      tangents,
      packedRows,
      floatNormals,
    );
    if (stride === DESKTOP_SKINNED_VERTEX_STRIDE_FLOATS) {
      writeSkinnedVertexAttributes(vertices, base, i, indices, weights);
    }
  }

  if (vertexCount === 0) {
    return { vertices, boundsMin: [0, 0, 0] as const, boundsMax: [0, 0, 0] as const };
  }
  return {
    vertices,
    boundsMin: [minX, minY, minZ] as const,
    boundsMax: [maxX, maxY, maxZ] as const,
  };
}

export function packKernelMeshChannels(
  positions: DesktopVertexInput,
  normals?: DesktopVertexInput | undefined,
  uvs?: DesktopVertexInput | undefined,
  tangents?: DesktopVertexInput | undefined,
): {
  readonly vertices: Float32Array;
  readonly boundsMin: readonly [number, number, number];
  readonly boundsMax: readonly [number, number, number];
} {
  return packDesktopChannels(DESKTOP_VERTEX_STRIDE_FLOATS, positions, normals, uvs, tangents);
}

export function packKernelSkinnedMeshChannels(
  positions: DesktopVertexInput,
  normals?: DesktopVertexInput | undefined,
  uvs?: DesktopVertexInput | undefined,
  tangents?: DesktopVertexInput | undefined,
  skinIndices?: DesktopVertexInput | undefined,
  skinWeights?: DesktopVertexInput | undefined,
): {
  readonly vertices: Float32Array;
  readonly boundsMin: readonly [number, number, number];
  readonly boundsMax: readonly [number, number, number];
} {
  return packDesktopChannels(
    DESKTOP_SKINNED_VERTEX_STRIDE_FLOATS,
    positions,
    normals,
    uvs,
    tangents,
    skinIndices,
    skinWeights,
  );
}

export function hasPositiveLightRadiance(lt: {
  readonly intensity: number;
  readonly color: readonly [number, number, number];
}): boolean {
  return (
    lt.intensity > 0 && ((lt.color[0] ?? 0) > 0 || (lt.color[1] ?? 0) > 0 || (lt.color[2] ?? 0) > 0)
  );
}

interface ShadowLight {
  readonly kind?: string | undefined;
  readonly castShadow?: boolean | undefined;
  readonly intensity?: number | undefined;
  readonly cascadeCount?: number | undefined;
}

/** A zero directional budget disables CSM. Local lights use the field as a slot hint. */
export function isSceneShadowCaster(light: ShadowLight): boolean {
  return (
    light.castShadow === true &&
    (light.intensity ?? 0) > 0 &&
    (light.kind !== 'directional' || light.cascadeCount !== 0)
  );
}

/** Scene packing and the forward view must agree on the first eligible shadow caster. */
export function isDirectionalShadowCaster(light: ShadowLight): boolean {
  return light.kind === 'directional' && isSceneShadowCaster(light);
}
