// Dual-quaternion joint palette slots.
//
// A skin palette is a run of 16-float joint slots. A linear-blend slot is the
// column-major affine matrix `jointWorld * inverseBind`, whose last float is 1.
// A dual-quaternion slot stores the same rigid transform as
//
//   [qx, qy, qz, qw,  dx, dy, dz, dw,  s, 0, 0, 0,  0, 0, 0, -1]
//
// where q is the unit rotation, d = 0.5 * (t, 0) * q is the dual part, s is the
// uniform scale applied before the rotation, and the trailing -1 marks the
// encoding. Every palette reader tests that marker on the slot it already
// loads, so a palette carries its own blend mode and no per-draw flag exists.

/** Value of the last float of every dual-quaternion palette slot. */
export const DUAL_QUATERNION_SLOT_MARKER = -1;

/** Relative tolerance for a joint transform to count as rigid with uniform scale. */
const RIGID_TOLERANCE = 1e-3;

/**
 * Returns the index of the first joint in `palette` whose transform is not a
 * rotation, translation and positive uniform scale, or -1 when every joint is.
 */
function findNonRigidJoint(palette: Float32Array, jointCount: number): number {
  for (let joint = 0; joint < jointCount; joint++) {
    if (!isRigidSlot(palette, joint * 16)) return joint;
  }
  return -1;
}

/**
 * Rewrites the first `jointCount` linear-blend slots of `palette` as
 * dual-quaternion slots. Returns -1 on success. When a joint is not rigid with
 * uniform scale, returns its index and leaves the palette unchanged, so the
 * caller keeps linear blending for the whole skin.
 */
export function encodeDualQuaternionPalette(palette: Float32Array, jointCount: number): number {
  const failed = findNonRigidJoint(palette, jointCount);
  if (failed >= 0) return failed;
  for (let joint = 0; joint < jointCount; joint++) encodeSlot(palette, joint * 16);
  return -1;
}

/** True when the slot at `offset` holds a dual quaternion. */
export function isDualQuaternionSlot(palette: ArrayLike<number>, offset: number): boolean {
  return (palette[offset + 15] as number) < -0.5;
}

function isRigidSlot(m: Float32Array, o: number): boolean {
  const ax = m[o] as number,
    ay = m[o + 1] as number,
    az = m[o + 2] as number;
  const bx = m[o + 4] as number,
    by = m[o + 5] as number,
    bz = m[o + 6] as number;
  const cx = m[o + 8] as number,
    cy = m[o + 9] as number,
    cz = m[o + 10] as number;
  if (
    Math.abs(m[o + 3] as number) > RIGID_TOLERANCE ||
    Math.abs(m[o + 7] as number) > RIGID_TOLERANCE ||
    Math.abs(m[o + 11] as number) > RIGID_TOLERANCE ||
    Math.abs((m[o + 15] as number) - 1) > RIGID_TOLERANCE
  ) {
    return false;
  }
  const la = Math.sqrt(ax * ax + ay * ay + az * az);
  const lb = Math.sqrt(bx * bx + by * by + bz * bz);
  const lc = Math.sqrt(cx * cx + cy * cy + cz * cz);
  const scale = (la + lb + lc) / 3;
  if (!(scale > 0) || !Number.isFinite(scale)) return false;
  const limit = RIGID_TOLERANCE * scale;
  if (Math.abs(la - scale) > limit || Math.abs(lb - scale) > limit) return false;
  if (Math.abs(lc - scale) > limit) return false;
  const square = limit * scale;
  if (Math.abs(ax * bx + ay * by + az * bz) > square) return false;
  if (Math.abs(ax * cx + ay * cy + az * cz) > square) return false;
  if (Math.abs(bx * cx + by * cy + bz * cz) > square) return false;
  // A reflection has no rotation quaternion.
  const det = ax * (by * cz - bz * cy) - bx * (ay * cz - az * cy) + cx * (ay * bz - az * by);
  return det > 0;
}

function encodeSlot(m: Float32Array, o: number): void {
  const ax = m[o] as number,
    ay = m[o + 1] as number,
    az = m[o + 2] as number;
  const bx = m[o + 4] as number,
    by = m[o + 5] as number,
    bz = m[o + 6] as number;
  const cx = m[o + 8] as number,
    cy = m[o + 9] as number,
    cz = m[o + 10] as number;
  const s =
    (Math.sqrt(ax * ax + ay * ay + az * az) +
      Math.sqrt(bx * bx + by * by + bz * bz) +
      Math.sqrt(cx * cx + cy * cy + cz * cz)) /
    3;
  const inv = 1 / s;
  const r00 = ax * inv,
    r10 = ay * inv,
    r20 = az * inv;
  const r01 = bx * inv,
    r11 = by * inv,
    r21 = bz * inv;
  const r02 = cx * inv,
    r12 = cy * inv,
    r22 = cz * inv;
  const tx = m[o + 12] as number,
    ty = m[o + 13] as number,
    tz = m[o + 14] as number;
  let qx: number, qy: number, qz: number, qw: number;
  const trace = r00 + r11 + r22;
  if (trace > 0) {
    const k = 0.5 / Math.sqrt(trace + 1);
    qw = 0.25 / k;
    qx = (r21 - r12) * k;
    qy = (r02 - r20) * k;
    qz = (r10 - r01) * k;
  } else if (r00 > r11 && r00 > r22) {
    const k = 2 * Math.sqrt(1 + r00 - r11 - r22);
    qw = (r21 - r12) / k;
    qx = 0.25 * k;
    qy = (r01 + r10) / k;
    qz = (r02 + r20) / k;
  } else if (r11 > r22) {
    const k = 2 * Math.sqrt(1 + r11 - r00 - r22);
    qw = (r02 - r20) / k;
    qx = (r01 + r10) / k;
    qy = 0.25 * k;
    qz = (r12 + r21) / k;
  } else {
    const k = 2 * Math.sqrt(1 + r22 - r00 - r11);
    qw = (r10 - r01) / k;
    qx = (r02 + r20) / k;
    qy = (r12 + r21) / k;
    qz = 0.25 * k;
  }
  const n = 1 / Math.sqrt(qx * qx + qy * qy + qz * qz + qw * qw);
  qx *= n;
  qy *= n;
  qz *= n;
  qw *= n;
  m[o] = qx;
  m[o + 1] = qy;
  m[o + 2] = qz;
  m[o + 3] = qw;
  m[o + 4] = 0.5 * (tx * qw + ty * qz - tz * qy);
  m[o + 5] = 0.5 * (-tx * qz + ty * qw + tz * qx);
  m[o + 6] = 0.5 * (tx * qy - ty * qx + tz * qw);
  m[o + 7] = -0.5 * (tx * qx + ty * qy + tz * qz);
  m[o + 8] = s;
  m[o + 9] = 0;
  m[o + 10] = 0;
  m[o + 11] = 0;
  m[o + 12] = 0;
  m[o + 13] = 0;
  m[o + 14] = 0;
  m[o + 15] = DUAL_QUATERNION_SLOT_MARKER;
}

/** Real part, dual part and scale accumulated for one vertex. */
const BLEND = new Float64Array(9);

/**
 * Blends the dual-quaternion slots that influence `vertex`, aligned to the
 * hemisphere of its first influence, and writes the skinned position of
 * `(x, y, z)` to `out`. Returns false when the influences cancel.
 */
export function blendDualQuaternionPosition(
  out: Float64Array,
  indices: ArrayLike<number>,
  weights: ArrayLike<number>,
  palette: ArrayLike<number>,
  vertex: number,
  x: number,
  y: number,
  z: number,
): boolean {
  BLEND.fill(0);
  const p = (indices[vertex * 4] as number) * 16;
  const px = palette[p] as number,
    py = palette[p + 1] as number,
    pz = palette[p + 2] as number,
    pw = palette[p + 3] as number;
  let total = 0;
  for (let lane = 0; lane < 4; lane++) {
    const w = weights[vertex * 4 + lane] as number;
    if (w === 0) continue;
    const b = (indices[vertex * 4 + lane] as number) * 16;
    const dot =
      px * (palette[b] as number) +
      py * (palette[b + 1] as number) +
      pz * (palette[b + 2] as number) +
      pw * (palette[b + 3] as number);
    const aligned = dot < 0 ? -w : w;
    for (let k = 0; k < 8; k++) {
      BLEND[k] = (BLEND[k] as number) + aligned * (palette[b + k] as number);
    }
    BLEND[8] = (BLEND[8] as number) + w * (palette[b + 8] as number);
    total += w;
  }
  const rx = BLEND[0] as number,
    ry = BLEND[1] as number,
    rz = BLEND[2] as number,
    rw = BLEND[3] as number;
  const length = Math.sqrt(rx * rx + ry * ry + rz * rz + rw * rw);
  if (!(length > 1e-8) || total === 0) return false;
  const inv = 1 / length;
  const qx = (BLEND[0] as number) * inv,
    qy = (BLEND[1] as number) * inv,
    qz = (BLEND[2] as number) * inv,
    qw = (BLEND[3] as number) * inv;
  const dx = (BLEND[4] as number) * inv,
    dy = (BLEND[5] as number) * inv,
    dz = (BLEND[6] as number) * inv,
    dw = (BLEND[7] as number) * inv;
  const s = (BLEND[8] as number) / total;
  const sx = s * x,
    sy = s * y,
    sz = s * z;
  // Rotation: v + 2 q x (q x v + w v). Translation: 2 (w d - dw q + q x d).
  const cx = qy * sz - qz * sy + qw * sx;
  const cy = qz * sx - qx * sz + qw * sy;
  const cz = qx * sy - qy * sx + qw * sz;
  out[0] = sx + 2 * (qy * cz - qz * cy) + 2 * (qw * dx - dw * qx + qy * dz - qz * dy);
  out[1] = sy + 2 * (qz * cx - qx * cz) + 2 * (qw * dy - dw * qy + qz * dx - qx * dz);
  out[2] = sz + 2 * (qx * cy - qy * cx) + 2 * (qw * dz - dw * qz + qx * dy - qy * dx);
  out[3] = 1;
  return true;
}
