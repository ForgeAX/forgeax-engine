// Load-time joint pruning. A skin's palette only needs the joints that carry weight
// in at least one vertex of the meshes bound to it; the rest still exist as scene
// entities but cost a palette slot, a matrix product and an upload each frame.

/** Per-vertex influences of one mesh bound to the skin: 4 joints and weights per vertex. */
export interface SkinInfluences {
  readonly joints: ArrayLike<number>;
  readonly weights: ArrayLike<number>;
}

/** Kept joints and the old-to-new index map of a compacted skin. */
export interface SkinJointCompaction {
  /** Old joint index of each kept joint, in the original order. */
  readonly kept: Uint16Array;
  /** New index of each old joint, or -1 when dropped. */
  readonly remap: Int32Array;
}

/**
 * Joints with non-zero weight in any influence, in their original order. Returns
 * undefined when every joint is used, when none is, or when an influence names a
 * joint outside `jointCount` (the skin is left as authored).
 */
export function compactSkinJoints(
  jointCount: number,
  meshes: readonly SkinInfluences[],
): SkinJointCompaction | undefined {
  const used = new Uint8Array(jointCount);
  for (const mesh of meshes) {
    const n = Math.min(mesh.joints.length, mesh.weights.length);
    for (let i = 0; i < n; i++) {
      if (!((mesh.weights[i] as number) > 0)) continue;
      const joint = mesh.joints[i] as number;
      if (!(joint >= 0 && joint < jointCount)) return undefined;
      used[joint] = 1;
    }
  }
  let keptCount = 0;
  for (let j = 0; j < jointCount; j++) keptCount += used[j] as number;
  if (keptCount === 0 || keptCount === jointCount) return undefined;
  const kept = new Uint16Array(keptCount);
  const remap = new Int32Array(jointCount).fill(-1);
  for (let j = 0, k = 0; j < jointCount; j++) {
    if (used[j] === 0) continue;
    kept[k] = j;
    remap[j] = k;
    k++;
  }
  return { kept, remap };
}

/**
 * Joint indices rewritten through `remap`. A zero-weight slot naming a dropped joint
 * points at joint 0 instead: it contributes nothing either way.
 */
export function remapSkinJoints(
  joints: Uint16Array,
  weights: ArrayLike<number>,
  remap: Int32Array,
): Uint16Array {
  const out = new Uint16Array(joints.length);
  for (let i = 0; i < joints.length; i++) {
    const mapped = remap[joints[i] as number] ?? -1;
    out[i] = mapped >= 0 ? mapped : 0;
    if (mapped < 0 && (weights[i] as number) > 0)
      throw new RangeError(`weighted joint ${joints[i]} was dropped by the compaction`);
  }
  return out;
}

/** The kept joints' rows of a per-joint table with `stride` values per joint. */
export function compactJointRows<T extends Float32Array | Float64Array>(
  rows: T,
  stride: number,
  kept: Uint16Array,
): T {
  const out = new (rows.constructor as new (length: number) => T)(kept.length * stride);
  for (let k = 0; k < kept.length; k++) {
    const from = (kept[k] as number) * stride;
    out.set(rows.subarray(from, from + stride), k * stride);
  }
  return out;
}
