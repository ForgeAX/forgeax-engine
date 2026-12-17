// Video, skeleton, skin, and vertex attribute contracts.
/// <reference types="@webgpu/types" />

/** Video asset POD shape -- pure `{url}` descriptor. */
export interface VideoAsset {
  readonly kind: 'video';
  readonly url: string;
}

/** Skeleton asset POD shape — pure rig data, no mesh attachment. */
export interface SkeletonAsset {
  readonly kind: 'skeleton';
  readonly inverseBindMatrices: Float32Array;
  readonly jointCount: number;
  /** Optional producer-authored enclosure for imported animation clips. */
  readonly bounds?: Float32Array;
  /** Optional directional shadow proxy in mesh bind space. */
  readonly shadowCapsules?: ShadowCapsuleSet;
}

/** Capsules approximating a skinned mesh volume for shadow casting. */
export interface ShadowCapsuleSet {
  /** One joint index per capsule, each `< jointCount`. */
  readonly joints: Uint16Array;
  /** `joints.length * 7` floats. */
  readonly shapes: Float32Array;
}

/** Upper bound on `SkeletonAsset.shadowCapsules` entries, checked at load. */
export const MAX_SHADOW_CAPSULES_PER_SKELETON = 64;

/** Floats per capsule in `ShadowCapsuleSet.shapes`: start xyz, end xyz, radius. */
export const SHADOW_CAPSULE_STRIDE = 7;

function numbers(value: unknown): readonly number[] | ArrayLike<number> | undefined {
  if (value instanceof Float32Array || value instanceof Uint16Array) return value;
  if (Array.isArray(value) && value.every((item) => typeof item === 'number')) return value;
  return undefined;
}

/** Validate a skeleton's shadow capsules and copy them into the runtime POD. */
export function parseShadowCapsuleSet(
  value: unknown,
  jointCount: number,
): ShadowCapsuleSet | undefined {
  if (value === null || typeof value !== 'object') return undefined;
  const record = value as { readonly joints?: unknown; readonly shapes?: unknown };
  const joints = numbers(record.joints);
  const shapes = numbers(record.shapes);
  if (joints === undefined || shapes === undefined) return undefined;
  const count = joints.length;
  if (count > MAX_SHADOW_CAPSULES_PER_SKELETON || shapes.length !== count * SHADOW_CAPSULE_STRIDE)
    return undefined;
  for (let index = 0; index < count; index++) {
    const joint = joints[index] as number;
    if (!Number.isInteger(joint) || joint < 0 || joint >= jointCount) return undefined;
    for (let lane = 0; lane < SHADOW_CAPSULE_STRIDE; lane++) {
      if (!Number.isFinite(shapes[index * SHADOW_CAPSULE_STRIDE + lane])) return undefined;
    }
    if ((shapes[index * SHADOW_CAPSULE_STRIDE + 6] as number) <= 0) return undefined;
  }
  return { joints: Uint16Array.from(joints), shapes: Float32Array.from(shapes) };
}

/** Skin sub-asset — the binding between a skeleton and a scene node hierarchy. */
export interface SkinAsset {
  readonly kind: 'skin';
  readonly skeletonGuid: string;
  readonly jointPaths: readonly string[];
}

/** VertexAttributeMap — 14-key closed set. */
export interface VertexAttributeMap {
  position?: ArrayBuffer | Float32Array | Uint16Array;
  normal?: ArrayBuffer | Float32Array | Uint16Array;
  uv?: ArrayBuffer | Float32Array | Uint16Array;
  tangent?: ArrayBuffer | Float32Array | Uint16Array;
  skinIndex?: ArrayBuffer | Float32Array | Uint16Array;
  /** Float weights or normalized unsigned integer weights decoded by the vertex input. */
  skinWeight?: ArrayBuffer | Float32Array | Uint8Array | Uint16Array;
  /** UV set 1. */
  uv1?: ArrayBuffer | Float32Array | Uint16Array;
  /** UV set 2 */
  uv2?: ArrayBuffer | Float32Array | Uint16Array;
  /** UV set 3 */
  uv3?: ArrayBuffer | Float32Array | Uint16Array;
  /** UV set 4 */
  uv4?: ArrayBuffer | Float32Array | Uint16Array;
  /** UV set 5 */
  uv5?: ArrayBuffer | Float32Array | Uint16Array;
  /** UV set 6 */
  uv6?: ArrayBuffer | Float32Array | Uint16Array;
  /** UV set 7 */
  uv7?: ArrayBuffer | Float32Array | Uint16Array;
  /** Optional per-vertex linear RGBA color, exactly four finite floats per vertex. */
  color?: Float32Array;
  /** Orthonormal normal/tangent frame: oct11x2 + diamond9 + handedness.
   * Mutually exclusive with the normal and tangent channels. */
  tangentFrame?: Uint32Array;
}

/** Closed storage vocabulary used by the geometry pack boundary. */
export type VertexAttributeStorage =
  | 'array-buffer'
  | 'float32'
  | 'uint8'
  | 'uint16'
  | 'uint32'
  | 'other';

/** Lossless detail for one rejected canonical vertex attribute pack. */
export type VertexAttributePackDetail =
  | {
      readonly field: 'tangentFrame';
      readonly reason: 'attribute-conflict';
      readonly actualKeys: readonly string[];
    }
  | {
      readonly field: 'vertexCount';
      readonly reason: 'vertex-count-invalid';
      readonly actual: number;
    }
  | {
      readonly field: 'attributes';
      readonly reason: 'attributes-empty';
      readonly actualCount: 0;
    }
  | {
      readonly field: keyof VertexAttributeMap;
      readonly reason: 'attribute-storage-invalid';
      readonly expectedStorage: 'float32' | 'uint8' | 'uint16' | 'uint32';
      readonly actualStorage: VertexAttributeStorage;
    }
  | {
      readonly field: keyof VertexAttributeMap;
      readonly reason: 'attribute-cardinality-mismatch';
      readonly vertexCount: number;
      readonly componentsPerVertex: number;
      readonly expectedLength: number;
      readonly actualLength: number;
    }
  | {
      readonly field: keyof VertexAttributeMap;
      readonly reason: 'attribute-non-finite';
      readonly elementIndex: number;
      readonly actual: 'nan' | 'positive-infinity' | 'negative-infinity';
    };

export const UV_ATTRIBUTE_KEYS = ['uv', 'uv1', 'uv2', 'uv3', 'uv4', 'uv5', 'uv6', 'uv7'] as const;

/** Structural input for the UV-set counters: any object that may carry the canonical UV attribute keys. */
export type UvAttributeSource = Partial<Record<(typeof UV_ATTRIBUTE_KEYS)[number], unknown>>;

export function countUvSets(attrs: UvAttributeSource | undefined): number {
  if (attrs === undefined) return 0;
  for (let i = UV_ATTRIBUTE_KEYS.length - 1; i >= 0; i--) {
    // biome-ignore lint/style/noNonNullAssertion: bounded index on const tuple
    const v = attrs[UV_ATTRIBUTE_KEYS[i]!];
    if (
      v instanceof Float32Array ||
      v instanceof Uint16Array ||
      v instanceof ArrayBuffer ||
      Array.isArray(v)
    ) {
      return i + 1;
    }
  }
  return 0;
}

/** Extra UV sets beyond set 0 (= `countUvSets - 1`, floored at 0). */
export function countExtraUvSets(attrs: UvAttributeSource | undefined): number {
  const total = countUvSets(attrs);
  return total > 0 ? total - 1 : 0;
}
