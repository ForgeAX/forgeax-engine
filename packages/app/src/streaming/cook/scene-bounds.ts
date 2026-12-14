import { withMeshAabb } from '@forgeax/engine-geometry';
import { Collider, ColliderShapeValue } from '@forgeax/engine-physics';
import { Instances, MeshFilter } from '@forgeax/engine-render';
import { ChildOf, Transform } from '@forgeax/engine-scene';
import type { Asset, MeshAsset, SceneAsset, SceneEntity } from '@forgeax/engine-types';

/** Column-major 4x4, as the engine stores world matrices. */
export type Mat4 = Float64Array;

/** Minimum x, y, z then maximum x, y, z. Empty while the minimum is above the maximum. */
export type Box = [number, number, number, number, number, number];

export const IDENTITY: Mat4 = new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

export function emptyBox(): Box {
  return [
    Number.POSITIVE_INFINITY,
    Number.POSITIVE_INFINITY,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
  ];
}

export function isEmptyBox(box: Box): boolean {
  return box[0] > box[3];
}

export function growBox(box: Box, x: number, y: number, z: number): void {
  if (x < box[0]) box[0] = x;
  if (y < box[1]) box[1] = y;
  if (z < box[2]) box[2] = z;
  if (x > box[3]) box[3] = x;
  if (y > box[4]) box[4] = y;
  if (z > box[5]) box[5] = z;
}

export function uniteBox(into: Box, other: Box): void {
  if (isEmptyBox(other)) return;
  growBox(into, other[0], other[1], other[2]);
  growBox(into, other[3], other[4], other[5]);
}

function number(value: unknown, index: number, fallback: number): number {
  if (value === undefined || value === null) return fallback;
  const item = Number((value as ArrayLike<number>)[index]);
  return Number.isFinite(item) ? item : fallback;
}

/** The local matrix an authored `Transform` declares; `undefined` without the component. */
export function localMatrix(entity: SceneEntity): Mat4 | undefined {
  const transform = (entity.components as Record<string, unknown>)[Transform.name] as
    | { pos?: unknown; quat?: unknown; scale?: unknown }
    | undefined;
  if (transform === undefined) return undefined;
  const x = number(transform.quat, 0, 0);
  const y = number(transform.quat, 1, 0);
  const z = number(transform.quat, 2, 0);
  const w = number(transform.quat, 3, 1);
  const sx = number(transform.scale, 0, 1);
  const sy = number(transform.scale, 1, 1);
  const sz = number(transform.scale, 2, 1);
  return new Float64Array([
    (1 - 2 * (y * y + z * z)) * sx,
    2 * (x * y + z * w) * sx,
    2 * (x * z - y * w) * sx,
    0,
    2 * (x * y - z * w) * sy,
    (1 - 2 * (x * x + z * z)) * sy,
    2 * (y * z + x * w) * sy,
    0,
    2 * (x * z + y * w) * sz,
    2 * (y * z - x * w) * sz,
    (1 - 2 * (x * x + y * y)) * sz,
    0,
    number(transform.pos, 0, 0),
    number(transform.pos, 1, 0),
    number(transform.pos, 2, 0),
    1,
  ]);
}

export function multiply(a: Mat4, b: ArrayLike<number>, offset = 0): Mat4 {
  const out = new Float64Array(16);
  for (let column = 0; column < 4; column++)
    for (let row = 0; row < 4; row++) {
      let sum = 0;
      for (let k = 0; k < 4; k++)
        sum += (a[k * 4 + row] as number) * (b[offset + column * 4 + k] as number);
      out[column * 4 + row] = sum;
    }
  return out;
}

export function transformPoint(m: Mat4, x: number, y: number, z: number, out: number[]): void {
  out[0] = (m[0] as number) * x + (m[4] as number) * y + (m[8] as number) * z + (m[12] as number);
  out[1] = (m[1] as number) * x + (m[5] as number) * y + (m[9] as number) * z + (m[13] as number);
  out[2] = (m[2] as number) * x + (m[6] as number) * y + (m[10] as number) * z + (m[14] as number);
}

const corner = [0, 0, 0];

/** Grows `box` by a local box under `world`. */
function growByLocalBox(box: Box, world: Mat4, local: ArrayLike<number>): void {
  for (let i = 0; i < 8; i++) {
    transformPoint(
      world,
      local[i & 1 ? 3 : 0] as number,
      local[i & 2 ? 4 : 1] as number,
      local[i & 4 ? 5 : 2] as number,
      corner,
    );
    growBox(box, corner[0] as number, corner[1] as number, corner[2] as number);
  }
}

/** The key of the entity another entity names, whichever address form was authored. */
export function referencedKey(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && typeof value[0] === 'string') return value[0];
  return undefined;
}

/** A GUID an authored field names, as text. */
export function guidText(value: unknown): string | undefined {
  if (typeof value === 'string') return value.toLowerCase();
  if (value instanceof Uint8Array && value.length === 16) {
    const hex = Array.from(value, (byte) => byte.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }
  return undefined;
}

export type ResolveAsset = (guid: string) => Asset | undefined;

const measured = new WeakMap<MeshAsset, ArrayLike<number> | undefined>();

/** Local bounds of a mesh; measured once for a mesh published without them. */
function meshBox(mesh: MeshAsset): ArrayLike<number> | undefined {
  if (mesh.aabb !== undefined) return mesh.aabb;
  if (!measured.has(mesh)) measured.set(mesh, withMeshAabb(mesh).aabb);
  return measured.get(mesh);
}

function colliderBox(
  collider: Record<string, unknown>,
  resolve: ResolveAsset,
): ArrayLike<number> | undefined {
  const shape = collider.shape ?? ColliderShapeValue.cuboid;
  if (shape === ColliderShapeValue.cuboid) {
    const x = number(collider.halfExtents, 0, 0.5);
    const y = number(collider.halfExtents, 1, 0.5);
    const z = number(collider.halfExtents, 2, 0.5);
    return [-x, -y, -z, x, y, z];
  }
  const radius = Number(collider.radius ?? 0.5);
  if (shape === ColliderShapeValue.sphere)
    return [-radius, -radius, -radius, radius, radius, radius];
  if (shape === ColliderShapeValue.capsule) {
    const half = Number(collider.halfHeight ?? 0.5) + radius;
    return [-radius, -half, -radius, radius, half, radius];
  }
  const guid = guidText(collider.mesh);
  const mesh = guid === undefined ? undefined : resolve(guid);
  return mesh?.kind === 'mesh' ? meshBox(mesh) : undefined;
}

/**
 * Bounds of a group of entities. Meshes, colliders and nested Scenes give it its extent. The
 * origins of entities, such as a light, a marker or an empty parent, count only when the group
 * places nothing else: an instance root at the world origin must not stretch the bounds of the
 * content it places elsewhere.
 */
export class BoundsBuilder {
  readonly extent: Box = emptyBox();
  private readonly origins: Box = emptyBox();

  add(entity: SceneEntity, world: Mat4, resolve: ResolveAsset, nesting?: readonly string[]): void {
    growBox(this.origins, world[12] as number, world[13] as number, world[14] as number);
    growByEntity(this.extent, entity, world, resolve, nesting);
  }

  finish(): Box {
    return isEmptyBox(this.extent) ? ([...this.origins] as Box) : this.extent;
  }
}

/** Grows `box` by what one entity places in the world, given its world matrix. */
function growByEntity(
  box: Box,
  entity: SceneEntity,
  world: Mat4,
  resolve: ResolveAsset,
  nesting: readonly string[] = [],
): void {
  const components = entity.components as Record<string, Record<string, unknown> | undefined>;
  const filter = components[MeshFilter.name];
  const meshGuid = guidText(filter?.assetHandle);
  const mesh = meshGuid === undefined ? undefined : resolve(meshGuid);
  const local = mesh?.kind === 'mesh' ? meshBox(mesh) : undefined;
  if (local !== undefined) {
    const instances = components[Instances.name]?.transforms as ArrayLike<number> | undefined;
    if (instances === undefined || instances.length < 16) growByLocalBox(box, world, local);
    else
      for (let at = 0; at + 16 <= instances.length; at += 16)
        growByLocalBox(box, multiply(world, instances, at), local);
  }
  const collider = components[Collider.name];
  if (collider !== undefined) {
    const shape = colliderBox(collider, resolve);
    if (shape !== undefined) growByLocalBox(box, world, shape);
  }
  const source = guidText(entity.instance?.source);
  if (source !== undefined && !nesting.includes(source)) {
    const nested = resolve(source);
    if (nested?.kind === 'scene')
      uniteBox(box, sceneBox(nested, world, resolve, [...nesting, source]));
  }
}

/** Parent and children of every entity whose authored parent is another entity of the Scene. */
export function sceneHierarchy(scene: SceneAsset): {
  readonly keys: readonly string[];
  readonly parentOf: ReadonlyMap<string, string>;
  readonly children: ReadonlyMap<string, readonly string[]>;
} {
  const keys = Object.keys(scene.entities).sort();
  const parentOf = new Map<string, string>();
  const children = new Map<string, string[]>();
  for (const key of keys) {
    const entity = scene.entities[key] as SceneEntity;
    const parent = referencedKey(
      (entity.components as Record<string, { parent?: unknown } | undefined>)[ChildOf.name]?.parent,
    );
    if (parent === undefined || parent === key || scene.entities[parent] === undefined) continue;
    parentOf.set(key, parent);
    const list = children.get(parent);
    if (list === undefined) children.set(parent, [key]);
    else list.push(key);
  }
  return { keys, parentOf, children };
}

/** World bounds of a whole Scene placed under `parent`. */
export function sceneBox(
  scene: SceneAsset,
  parent: Mat4,
  resolve: ResolveAsset,
  nesting: readonly string[] = [],
): Box {
  const bounds = new BoundsBuilder();
  const { keys, parentOf, children } = sceneHierarchy(scene);
  for (const root of keys) {
    if (parentOf.has(root)) continue;
    const stack: { key: string; parent: Mat4 }[] = [{ key: root, parent }];
    for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
      const entity = scene.entities[next.key] as SceneEntity;
      const local = localMatrix(entity);
      const world = local === undefined ? next.parent : multiply(next.parent, local);
      bounds.add(entity, world, resolve, nesting);
      for (const child of children.get(next.key) ?? []) stack.push({ key: child, parent: world });
    }
  }
  return bounds.finish();
}
