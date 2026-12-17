import { err, ok, type Result } from '@forgeax/engine-types';

/** Experimental opaque reference profile. Distances are ray parameters, not normalized lengths. */
export interface RayMeshInstance {
  readonly instanceId: number;
  readonly geometryId: number;
  readonly materialId: number;
  readonly mask: number;
  readonly positions: ArrayLike<number>;
  readonly indices: ArrayLike<number>;
  /** Column-major affine object-to-world transform. */
  readonly transform: ArrayLike<number>;
}

/** Geometry/pose identity shared by traversal and capture; representation settings are separate. */
export function rayGeometryKey(
  instance: Pick<RayMeshInstance, 'instanceId' | 'geometryId' | 'mask' | 'transform'>,
  meshDigest: string,
): string {
  return JSON.stringify([
    instance.instanceId,
    instance.geometryId,
    instance.mask,
    Array.from(instance.transform),
    meshDigest,
  ]);
}

export interface ReferenceRay {
  readonly origin: readonly [number, number, number];
  readonly direction: readonly [number, number, number];
  readonly tMin: number;
  readonly tMax: number;
  readonly mask: number;
}

export interface ReferenceHit {
  readonly instanceId: number;
  readonly geometryId: number;
  readonly primitiveId: number;
  readonly materialId: number;
  readonly t: number;
  readonly barycentrics: readonly [number, number];
  readonly frontFace: boolean;
}

export interface RayReferenceError {
  readonly code: 'ray-reference-invalid' | 'ray-reference-limit' | 'ray-reference-stale';
  readonly expected: string;
  readonly hint: string;
  readonly detail: { readonly cause: string };
}

export const RAY_REFERENCE_LIMIT = 65_536;
export const RAY_INPUT_STRIDE = 48;
export const RAY_HIT_STRIDE = 32;

/** Owned f32 world-space snapshot; rebuilding replaces all geometry, masks and identities atomically. */
export interface RayRasterTriangles {
  readonly triangles: Uint8Array;
  readonly triangleCount: number;
}

export interface RayReferenceScene extends RayRasterTriangles {
  readonly nodes: Uint8Array;
}

export function rayReferenceFailure(
  cause: string,
  limit = false,
): Result<never, RayReferenceError> {
  return err({
    code: limit ? 'ray-reference-limit' : 'ray-reference-invalid',
    expected:
      'finite opaque indexed triangles and finite nonzero rays within the reference profile',
    hint: 'Inspect the input; rebuild a bounded scene snapshot before submitting queries.',
    detail: { cause },
  });
}

const uint = (value: number, max = 0xffffffff) =>
  Number.isInteger(value) && value >= 0 && value <= max;
export const finite32 = (value: number) =>
  Number.isFinite(value) && Number.isFinite(Math.fround(value));

const finiteVector = (v: ReferenceRay['origin']) =>
  v.length === 3 && finite32(v[0]) && finite32(v[1]) && finite32(v[2]);

export function packReferenceRays(
  rays: readonly ReferenceRay[],
): Result<Uint8Array, RayReferenceError> {
  if (!rays.length || rays.length > RAY_REFERENCE_LIMIT)
    return rayReferenceFailure('ray count must be 1..65536', true);
  const bytes = new Uint8Array(rays.length * RAY_INPUT_STRIDE),
    view = new DataView(bytes.buffer);
  for (let i = 0; i < rays.length; i++) {
    const { origin, direction, tMin, tMax, mask } = item(rays, i);
    if (
      !finiteVector(origin) ||
      !finiteVector(direction) ||
      direction.every((v) => Math.fround(v) === 0) ||
      !finite32(tMin) ||
      !finite32(tMax) ||
      tMin < 0 ||
      Math.fround(tMax) <= Math.fround(tMin) ||
      !uint(mask, 255)
    )
      return rayReferenceFailure(`invalid ray ${i}`);
    const offset = i * RAY_INPUT_STRIDE;
    for (let axis = 0; axis < 3; axis++) {
      view.setFloat32(offset + axis * 4, item(origin, axis), true);
      view.setFloat32(offset + 16 + axis * 4, item(direction, axis), true);
    }
    view.setFloat32(offset + 12, tMin, true);
    view.setFloat32(offset + 28, tMax, true);
    view.setUint32(offset + 32, mask, true);
  }
  return ok(bytes);
}

/** Independent f64 plane/Gram-matrix oracle: deliberately does not traverse the GPU BVH. */
export function traceReferenceRay(
  scene: RayReferenceScene,
  ray: ReferenceRay,
): ReferenceHit | null {
  const view = new DataView(
    scene.triangles.buffer,
    scene.triangles.byteOffset,
    scene.triangles.byteLength,
  );
  let best: ReferenceHit | null = null;
  for (let i = 0; i < scene.triangleCount; i++) {
    const base = i * 80;
    if (!(view.getUint32(base + 64, true) & ray.mask)) continue;
    const point = (offset: number) =>
      [0, 4, 8].map((a) => view.getFloat32(base + offset + a, true));
    const a = point(0),
      b = point(16),
      c = point(32);
    const ab = sub(b, a),
      ac = sub(c, a),
      normal = cross(ab, ac);
    const denom = dot(normal, ray.direction);
    if (denom === 0) continue;
    const t = dot(normal, sub(a, ray.origin)) / denom;
    if (t < ray.tMin || t > ray.tMax || (best !== null && t >= best.t)) continue;
    const q = ray.origin.map((o, axis) => o + item(ray.direction, axis) * t - item(a, axis));
    const bb = dot(ab, ab),
      cc = dot(ac, ac),
      bc = dot(ab, ac),
      qb = dot(q, ab),
      qc = dot(q, ac);
    const d = bb * cc - bc * bc;
    const u = (qb * cc - qc * bc) / d,
      v = (qc * bb - qb * bc) / d;
    if (u < 0 || v < 0 || u + v > 1) continue;
    best = {
      instanceId: view.getUint32(base + 48, true),
      geometryId: view.getUint32(base + 52, true),
      primitiveId: view.getUint32(base + 56, true),
      materialId: view.getUint32(base + 60, true),
      t,
      barycentrics: [u, v],
      frontFace: denom < 0,
    };
  }
  return best;
}

function sub(a: ArrayLike<number>, b: ArrayLike<number>) {
  return [0, 1, 2].map((i) => item(a, i) - item(b, i));
}
function dot(a: ArrayLike<number>, b: ArrayLike<number>) {
  return item(a, 0) * item(b, 0) + item(a, 1) * item(b, 1) + item(a, 2) * item(b, 2);
}
function cross(a: ArrayLike<number>, b: ArrayLike<number>) {
  return [
    item(a, 1) * item(b, 2) - item(a, 2) * item(b, 1),
    item(a, 2) * item(b, 0) - item(a, 0) * item(b, 2),
    item(a, 0) * item(b, 1) - item(a, 1) * item(b, 0),
  ];
}

// Inputs are validated once; this assertion also protects internal BVH indexing invariants.
function item<T>(values: ArrayLike<T>, index: number): T {
  const value = values[index];
  if (value === undefined)
    throw new RangeError(`reference kernel index ${index} is outside its validated span`);
  return value;
}
