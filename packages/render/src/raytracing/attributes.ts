import { ok, type Result } from '@forgeax/engine-types';
import {
  buildRayRasterTriangles,
  buildRayReferenceScene,
  finite32,
  finiteF32Array,
  type RayMeshInstance,
  type RayRasterSection,
  type RayRasterTriangles,
  type RayReferenceError,
  type RayReferenceScene,
  rayReferenceFailure,
} from './scene';

export interface RaySurfaceInstance extends RayMeshInstance {
  /** Indexed vertex data. Missing sets are absent, not invented authored UVs. */
  readonly uvSets?: readonly ArrayLike<number>[];
  readonly colors?: ArrayLike<number>;
  readonly normals?: ArrayLike<number>;
  /** Object-space xyz plus authored tangent handedness (+1 or -1). */
  readonly tangents?: ArrayLike<number>;
}
export interface RayRasterSurface extends RayRasterTriangles {
  /** Three 128-byte vertices: object position, RGBA, UV0..7, world normal/winding, world tangent. */
  readonly attributes: Uint8Array;
}
export interface RaySurfaceScene extends RayReferenceScene, RayRasterSurface {
  readonly instanceAttributes: ReadonlyMap<
    number,
    { readonly uvCount: number; readonly tangentFrame: boolean }
  >;
}
export const RAY_ATTRIBUTE_TRIANGLE_STRIDE = 384;
export const RAY_MATERIAL_INPUT_STRIDE = 224;
export const RAY_MATERIAL_SURFACE_STRIDE = 96;

/** Geometry facts remain derived from the same indexed source as traversal. */
export function buildRaySurfaceScene(
  instances: readonly RaySurfaceInstance[],
): Result<RaySurfaceScene, RayReferenceError> {
  const scene = buildRayReferenceScene(instances);
  if (!scene.ok) return scene;
  const surface = packRaySurfaceAttributes(instances, scene.value);
  if (!surface.ok) return surface;
  const instanceAttributes = new Map(
    instances.map(
      ({ instanceId, uvSets, normals, tangents }) =>
        [
          instanceId,
          {
            uvCount: uvSets?.length ?? 0,
            tangentFrame: normals !== undefined && tangents !== undefined,
          },
        ] as const,
    ),
  );
  return ok({ ...scene.value, attributes: surface.value, instanceAttributes });
}

export function buildRayRasterSurface(
  instance: RaySurfaceInstance,
  section?: RayRasterSection,
): Result<RayRasterSurface, RayReferenceError> {
  const triangles = buildRayRasterTriangles(instance, section);
  if (!triangles.ok) return triangles;
  const surface = packRaySurfaceAttributes([instance], triangles.value);
  if (!surface.ok) return surface;
  return ok({ ...triangles.value, attributes: surface.value });
}

/** An instance supplies one forward and normal basis for all its primitives. */
function surfaceBasis(instance: RaySurfaceInstance) {
  const m = instance.transform;
  const columns = [read3(m, 0), read3(m, 4), read3(m, 8)] as const;
  const cofactor = [
    cross(columns[1], columns[2]),
    cross(columns[2], columns[0]),
    cross(columns[0], columns[1]),
  ] as const;
  return { instance, columns, cofactor, winding: Math.sign(dot(columns[0], cofactor[0])) };
}

function validateSurfaceAttributes(i: RaySurfaceInstance): Result<void, RayReferenceError> {
  const count = i.positions.length / 3;
  if (
    (i.uvSets?.length ?? 0) > 8 ||
    i.uvSets?.some((uv) => uv.length !== count * 2 || !finiteF32Array(uv)) ||
    (i.colors !== undefined &&
      (i.colors.length !== count * 4 ||
        !Array.from(i.colors).every((v) => finite32(v) && v >= 0 && v <= 1)))
  )
    return rayReferenceFailure(
      'expected 0..8 finite per-vertex UV sets and optional linear RGBA in [0,1]',
    );
  for (const [data, stride] of [
    [i.normals, 3],
    [i.tangents, 4],
  ] as const) {
    if (data === undefined) continue;
    if (data.length !== count * stride || !finiteF32Array(data))
      return rayReferenceFailure('expected finite per-vertex normals and xyzw tangents');
    for (let v = 0; v < count; v++) {
      if (
        Math.hypot(data[v * stride] ?? 0, data[v * stride + 1] ?? 0, data[v * stride + 2] ?? 0) ===
          0 ||
        (stride === 4 && Math.abs(data[v * stride + 3] ?? 0) !== 1)
      )
        return rayReferenceFailure(
          'normal/tangent directions must be nonzero; handedness is +1 or -1',
        );
    }
  }
  return ok(undefined);
}

function packRaySurfaceAttributes(
  instances: readonly RaySurfaceInstance[],
  triangles: RayRasterTriangles,
): Result<Uint8Array, RayReferenceError> {
  const byId = new Map<number, ReturnType<typeof surfaceBasis>>();
  for (const instance of instances) {
    const validated = validateSurfaceAttributes(instance);
    if (!validated.ok) return validated;
    byId.set(instance.instanceId, surfaceBasis(instance));
  }
  const attributes = new Uint8Array(
    Math.max(1, triangles.triangleCount) * RAY_ATTRIBUTE_TRIANGLE_STRIDE,
  );
  const out = new DataView(attributes.buffer);
  const rows = new DataView(triangles.triangles.buffer);
  for (let triangle = 0; triangle < triangles.triangleCount; triangle++) {
    const instanceId = rows.getUint32(triangle * 80 + 48, true);
    const primitive = rows.getUint32(triangle * 80 + 56, true);
    const basis = byId.get(instanceId);
    if (basis === undefined) return rayReferenceFailure('missing source instance');
    const { instance, columns, cofactor, winding } = basis;
    const base = primitive * 3;
    const a = read3(instance.positions, (instance.indices[base] ?? 0) * 3);
    const b = read3(instance.positions, (instance.indices[base + 1] ?? 0) * 3);
    const c = read3(instance.positions, (instance.indices[base + 2] ?? 0) * 3);
    const face = cross(sub(b, a), sub(c, a));
    for (let corner = 0; corner < 3; corner++) {
      const vertex = instance.indices[primitive * 3 + corner] ?? -1;
      const offset = triangle * RAY_ATTRIBUTE_TRIANGLE_STRIDE + corner * 128;
      for (let axis = 0; axis < 3; axis++)
        out.setFloat32(offset + axis * 4, instance.positions[vertex * 3 + axis] ?? 0, true);
      for (let c = 0; c < 4; c++)
        out.setFloat32(offset + 16 + c * 4, instance.colors?.[vertex * 4 + c] ?? 1, true);
      for (let set = 0; set < 8; set++) {
        const uv = instance.uvSets?.[Math.min(set, (instance.uvSets?.length ?? 1) - 1)];
        for (let c = 0; c < 2; c++)
          out.setFloat32(offset + 32 + set * 8 + c * 4, uv?.[vertex * 2 + c] ?? 0, true);
      }
      // Normalized cofactor * sign(det) is inverse-transpose without an unstable division.
      const localNormal =
        instance.normals === undefined ? face : read3(instance.normals, vertex * 3);
      const normal = multiply(cofactor, localNormal);
      const norm = Math.hypot(...normal);
      for (const axis of axes) normal[axis] = (normal[axis] * winding) / norm;
      const tangent =
        instance.tangents === undefined
          ? cross(Math.abs(normal[2]) > 0.9 ? [0, 1, 0] : [0, 0, 1], normal)
          : multiply(columns, read3(instance.tangents, vertex * 4));
      const alongNormal = dot(normal, tangent);
      const tangentLength = Math.hypot(...tangent);
      for (const axis of axes) tangent[axis] -= normal[axis] * alongNormal;
      const projectedLength = Math.hypot(...tangent);
      if (!normal.every(finite32) || projectedLength <= tangentLength * 1e-8)
        return rayReferenceFailure(
          `instance ${instanceId} primitive ${primitive} vertex ${vertex} normal/tangent frame degenerates under the instance transform`,
        );
      for (const axis of axes) {
        out.setFloat32(offset + 96 + axis * 4, normal[axis], true);
        out.setFloat32(offset + 112 + axis * 4, tangent[axis] / projectedLength, true);
      }
      out.setFloat32(offset + 108, winding, true);
      out.setFloat32(
        offset + 124,
        instance.tangents === undefined ? 1 : (instance.tangents[vertex * 4 + 3] ?? 1) * winding,
        true,
      );
    }
  }
  return ok(attributes);
}
type V3 = [number, number, number];
const axes = [0, 1, 2] as const;
const read3 = (v: ArrayLike<number>, o: number): V3 => [v[o] ?? 0, v[o + 1] ?? 0, v[o + 2] ?? 0];
const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: V3, b: V3): V3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const multiply = (m: readonly [V3, V3, V3], v: V3): V3 => [
  m[0][0] * v[0] + m[1][0] * v[1] + m[2][0] * v[2],
  m[0][1] * v[0] + m[1][1] * v[1] + m[2][1] * v[2],
  m[0][2] * v[0] + m[1][2] * v[1] + m[2][2] * v[2],
];
