// pick-core.ts — shared picking skeleton for pick() / pickVertex*() (feat-20260705 M2 M0).
//
// `pick.ts` (screen-to-entity ray-AABB) and `pick-vertex.ts` (vertex-level) share a
// verbatim skeleton (F11): the `GlobalTransform.world` row type, the row reader, and the
// camera-validation → view=invert(worldMatrix) → projection-branch → screenToRay
// sequence. This module is the single source of truth for that skeleton
// (architecture-principles §2 Derive, Don't Duplicate; AC-201). pick.ts and
// pick-vertex.ts import from here rather than each maintaining their own copy.
//
// Error channel (charter P3): a `cameraEntity` that carries no `Camera` is the one
// unrecoverable precondition — `computeScreenRay` throws a structured `PickError`
// (`code: 'camera-component-missing'`). A camera entity that carries no resolvable
// `GlobalTransform.world` is a degenerate miss (no view matrix can be built) — signalled by
// a `undefined` return, which callers translate to their own miss shape
// (`undefined` for pick, `[]`/`undefined` for the vertex queries).

import { runtimeAssets } from '@forgeax/engine-assets-runtime/internal';
import { Entity, type EntityHandle, type World } from '@forgeax/engine-ecs';
import { decodeTileBits } from '@forgeax/engine-graphics-extras';
import { box3, mat4, ray, type Vec3Like, vec3 } from '@forgeax/engine-math';
import {
  Camera,
  cameraProjectionFromF32,
  glyphTextGeometry,
  MeshFilter,
  MeshRenderer,
  tilemapGeometry,
} from '@forgeax/engine-render';
import { GlyphText, Tilemap } from '@forgeax/engine-render/authoring';
import { GlobalTransform, Transform } from '@forgeax/engine-scene';
import {
  type AssetError,
  type AssetHandle,
  err,
  type MeshAsset,
  ok,
  type Result,
} from '@forgeax/engine-types';

export interface PickCameraMissingDetail {
  readonly cameraEntity: number;
}

export class PickError extends Error {
  readonly code = 'camera-component-missing';
  readonly expected = 'cameraEntity holds a Camera component';
  readonly hint: string;
  readonly detail: PickCameraMissingDetail;

  constructor(cameraEntity: number) {
    super(`pick: cameraEntity ${cameraEntity} has no Camera component`);
    this.name = 'PickError';
    this.hint =
      `cameraEntity ${cameraEntity} has no Camera component; spawn or attach one before ` +
      'picking, e.g. world.set(cameraEntity, Camera, { fov: Math.PI / 4, aspect, near, far })';
    this.detail = { cameraEntity };
  }
}

export type PickErrorCode = PickError['code'];

export function* meshQueryEntities(world: World): Generator<EntityHandle> {
  for (const row of world
    .query({ read: [Transform, GlobalTransform, MeshFilter, MeshRenderer] })
    .unwrap())
    if (!world.hasComponent(row.entity, GlyphText) && !world.hasComponent(row.entity, Tilemap))
      yield row.entity;
  for (const row of world.query({ read: [Transform, GlobalTransform, GlyphText] }).unwrap())
    yield row.entity;
  for (const row of world.query({ read: [Transform, GlobalTransform, Tilemap] }).unwrap())
    yield row.entity;
}

export function queryMesh(
  world: World,
  entity: EntityHandle,
):
  | { readonly mesh: MeshAsset; readonly assetHandle?: AssetHandle<'mesh'> }
  | { readonly bounds: MeshAsset['aabb']; readonly unavailable: AssetError }
  | undefined {
  if (world.hasComponent(entity, Tilemap)) {
    const mesh = tilemapGeometry(world, entity);
    return mesh === undefined ? undefined : { mesh };
  }
  if (world.hasComponent(entity, GlyphText)) {
    const mesh = glyphTextGeometry(world, entity);
    return mesh === undefined ? undefined : { mesh };
  }
  const binding = world.get(entity, MeshFilter);
  if (!binding.ok || binding.value.assetHandle === 0) return undefined;
  const records = runtimeAssets(world.assets);
  const handle = binding.value.assetHandle;
  const resolved = records.resolveAsset<MeshAsset>(handle);
  if (resolved.ok) return { mesh: resolved.value, assetHandle: handle };
  if (resolved.error.code !== 'asset-cpu-data-unavailable') return undefined;
  return { bounds: records.meshDraw(handle).unwrap().aabb, unavailable: resolved.error };
}

/** Same look-at billboard basis as msdf-text.wgsl; label rotation/scale do not deform glyphs. */
export function queryMeshMatrix(world: World, entity: EntityHandle, screen: ScreenRay) {
  const matrix = readWorldMatrix(world, entity);
  if (matrix === undefined || !world.hasComponent(entity, GlyphText)) return matrix;
  const glyph = world.get(entity, GlyphText);
  if (glyph.ok && glyph.value.worldOriented) return matrix;
  const camera = mat4.invert(mat4.create(), screen.view);
  const forward = vec3.normalize(
    vec3.create(),
    vec3.create(
      (camera[12] ?? 0) - (matrix[12] ?? 0),
      (camera[13] ?? 0) - (matrix[13] ?? 0),
      (camera[14] ?? 0) - (matrix[14] ?? 0),
    ),
  );
  const reference = Math.abs(forward[1] ?? 0) > 0.999 ? vec3.create(0, 0, 1) : vec3.create(0, 1, 0);
  const right = vec3.normalize(vec3.create(), vec3.cross(vec3.create(), reference, forward));
  const up = vec3.cross(vec3.create(), forward, right);
  const result = mat4.identity(mat4.create());
  result.set(right, 0);
  result.set(up, 4);
  result.set(forward, 8);
  result[12] = matrix[12] ?? 0;
  result[13] = matrix[13] ?? 0;
  result[14] = matrix[14] ?? 0;
  return result;
}

/**
 * Read an entity's resolved world mat4 (16 column-major floats) from the
 * `GlobalTransform.world` column array view. Returns a fresh copy (the view
 * aliases live slot bytes); `undefined` when the entity has no derived world.
 */
export function readWorldMatrix(world: World, entity: EntityHandle): Float32Array | undefined {
  const result = world.get(entity, GlobalTransform);
  return result.ok ? new Float32Array(result.value.world) : undefined;
}

/**
 * The screen-to-world ray plus the camera matrices used to build it.
 *
 *   - `ray`  — the unprojected world-space pick ray (origin + direction).
 *   - `view` — `invert(camera GlobalTransform.world)`.
 *   - `proj` — the camera projection matrix (perspective / orthographic).
 *
 * `view` and `proj` are returned separately so vertex picking can build its own
 * `viewProj = proj * view` for `worldToScreen` without recomputing the branch.
 */
export interface ScreenRay {
  readonly ray: ray.Ray;
  readonly view: mat4.Mat4;
  readonly proj: mat4.Mat4;
}

/** Build a screen ray from matrices captured with the accepted render frame. */
export function computeScreenRayFromMatrices(
  screenX: number,
  screenY: number,
  viewportWidth: number,
  viewportHeight: number,
  viewMatrix: ArrayLike<number>,
  projectionMatrix: ArrayLike<number>,
): ScreenRay | undefined {
  if (
    !Number.isFinite(screenX) ||
    !Number.isFinite(screenY) ||
    !Number.isFinite(viewportWidth) ||
    !Number.isFinite(viewportHeight) ||
    viewportWidth <= 0 ||
    viewportHeight <= 0 ||
    viewMatrix.length !== 16 ||
    projectionMatrix.length !== 16 ||
    !Array.from(viewMatrix).every((value) => Number.isFinite(value)) ||
    !Array.from(projectionMatrix).every((value) => Number.isFinite(value))
  ) {
    return undefined;
  }
  const view = mat4.create();
  const proj = mat4.create();
  view.set(viewMatrix);
  proj.set(projectionMatrix);
  const r = ray.create(new Float32Array(6));
  ray.screenToRay(r, screenX, screenY, viewportWidth, viewportHeight, view, proj);
  return { ray: r, view, proj };
}

/**
 * Build the screen-to-world ray for `cameraEntity` at the viewport-relative
 * `(screenX, screenY)` coordinate: validate the camera component, read its world
 * transform, invert it to a view matrix, branch the projection on the camera
 * discriminant, and unproject the coordinate into a world-space ray.
 *
 * @returns The `ScreenRay`, or `undefined` when the camera entity carries no
 *   resolvable `GlobalTransform.world` (a degenerate miss — no view matrix can be built).
 * @throws {PickError} `code: 'camera-component-missing'` when `cameraEntity` has no `Camera`.
 */
export function computeScreenRay(
  world: World,
  cameraEntity: EntityHandle,
  screenX: number,
  screenY: number,
  viewportWidth: number,
  viewportHeight: number,
): ScreenRay | undefined {
  // An invalid viewport cannot define a screen ray; refuse it before the lower
  // math layer's safe fallback can become a fabricated origin hit.
  if (
    !Number.isFinite(viewportWidth) ||
    !Number.isFinite(viewportHeight) ||
    viewportWidth <= 0 ||
    viewportHeight <= 0
  ) {
    return undefined;
  }

  // --- precondition: camera component present (structured error, charter P3) ---
  const camRes = world.get(cameraEntity, Camera);
  if (!camRes.ok) {
    throw new PickError(cameraEntity as unknown as number);
  }
  const cam = camRes.value;

  // --- camera world transform (feat-20260601 D-3: read GlobalTransform.world mat4) ---
  const camWorld = readWorldMatrix(world, cameraEntity);
  if (camWorld === undefined) {
    // A camera entity without a Transform cannot define a view matrix; treat the
    // degenerate case as a miss rather than fabricating an identity view (no spurious hit).
    return undefined;
  }

  // --- view = invert(camera world mat4) ---
  const view = mat4.create();
  mat4.invert(view, camWorld as unknown as mat4.Mat4Like);

  // --- projection: branch on the camera discriminant (research Finding 5a) ---
  const projectionKind = cameraProjectionFromF32(cam.projection);
  const proj = mat4.create();
  if (projectionKind === 'orthographic') {
    mat4.orthographicReverseZ(proj, cam.left, cam.right, cam.top, cam.bottom, cam.near, cam.far);
  } else {
    mat4.perspectiveReverseZ(proj, cam.fov, cam.aspect, cam.near, cam.far);
  }

  // --- screen -> world ray (two-point unproject; clamp + NaN/Inf sanitized inside) ---
  const r = ray.create(new Float32Array(6));
  ray.screenToRay(r, screenX, screenY, viewportWidth, viewportHeight, view, proj);

  return { ray: r, view, proj };
}

/** The point kernel and corner order shared by precise picking queries. */
export function visitMeshBoundsCorners(
  bounds: NonNullable<MeshAsset['aabb']>,
  matrix: mat4.Mat4Like,
  visit: (point: Vec3Like) => void,
): void {
  // Keep the point kernel's w=0 convention, Float32 rounding and corner order.
  // transformBox3 intentionally has a different perspective-degenerate rule.
  const point = vec3.create();
  for (let corner = 0; corner < 8; corner++) {
    point[0] = bounds[corner & 1 ? 3 : 0] as number;
    point[1] = bounds[corner & 2 ? 4 : 1] as number;
    point[2] = bounds[corner & 4 ? 5 : 2] as number;
    mat4.transformPoint(point, matrix, point);
    visit(point);
  }
}

/** Triangle bounds retain Math.min/max's propagation of invalid coordinates. */
export function rayHitsMeshBounds(
  screenRay: ray.Ray,
  bounds: MeshAsset['aabb'],
  matrix: mat4.Mat4Like,
): boolean {
  return meshBoundsEntry(screenRay, bounds, matrix) !== undefined;
}

/** Earliest possible hit of the world-space bounds. Unknown bounds can contain the ray origin. */
export function meshBoundsEntry(
  screenRay: ray.Ray,
  bounds: MeshAsset['aabb'],
  matrix: mat4.Mat4Like,
): number | undefined {
  if (bounds === undefined || (bounds[0] as number) > (bounds[3] as number)) return 0;
  const worldBounds = box3.create();
  worldBounds[0] = worldBounds[1] = worldBounds[2] = Infinity;
  worldBounds[3] = worldBounds[4] = worldBounds[5] = -Infinity;
  visitMeshBoundsCorners(bounds, matrix, (point) => {
    for (let axis = 0; axis < 3; axis++) {
      worldBounds[axis] = Math.min(worldBounds[axis] as number, point[axis] as number);
      worldBounds[axis + 3] = Math.max(worldBounds[axis + 3] as number, point[axis] as number);
    }
  });
  const hit = ray.rayAabbIntersects(screenRay, worldBounds);
  return hit.hit ? Math.max(hit.tmin, 0) : undefined;
}

/** Unproject a viewport pixel into a world-space ray. */
export function viewportToWorld(
  world: World,
  cameraEntity: EntityHandle,
  screenX: number,
  screenY: number,
  viewportWidth: number,
  viewportHeight: number,
): ray.Ray | undefined {
  return computeScreenRay(world, cameraEntity, screenX, screenY, viewportWidth, viewportHeight)
    ?.ray;
}

/** Private primitive traversal. Callers select supported topologies and own hit policy. */
export function visitSubmeshTriangles(
  submesh: MeshAsset['submeshes'][number],
  indices: MeshAsset['indices'],
  firstTriangle: number,
  visit: (i0: number, i1: number, i2: number, triangleIndex: number) => void,
): number {
  const strip = submesh.topology === 'triangle-strip';
  const indexed = indices !== undefined && indices.length > 0 && submesh.indexCount > 0;
  const size = indexed ? submesh.indexCount : submesh.vertexCount;
  const count = strip ? Math.max(0, size - 2) : Math.floor(size / 3);
  for (let triangle = 0; triangle < count; triangle++) {
    const base = (indexed ? submesh.indexOffset : 0) + triangle * (strip ? 1 : 3);
    const i0 = indexed ? (indices[base] as number) : base;
    const i1 = indexed ? (indices[base + 1] as number) : base + 1;
    const i2 = indexed ? (indices[base + 2] as number) : base + 2;
    if (strip && (triangle & 1) !== 0) visit(i2, i1, i0, firstTriangle + triangle);
    else visit(i0, i1, i2, firstTriangle + triangle);
  }
  return firstTriangle + count;
}

/** Transform one packed XYZ vertex in the caller's query-local scratch. */
export function transformMeshVertex(
  out: vec3.Vec3,
  positions: Float32Array,
  index: number,
  matrix: mat4.Mat4Like,
  offset = 0,
  stride = 3,
): void {
  out[0] = positions[offset + index * stride] as number;
  out[1] = positions[offset + index * stride + 1] as number;
  out[2] = positions[offset + index * stride + 2] as number;
  mat4.transformPoint(out, matrix, out);
}

export interface PickHit {
  readonly entity: EntityHandle;
  readonly point: Vec3Like;
  readonly distance: number;
}

export function pick(
  world: World,
  cameraEntity: EntityHandle,
  screenX: number,
  screenY: number,
  viewportWidth: number,
  viewportHeight: number,
): PickHit | undefined {
  const screenRay = computeScreenRay(
    world,
    cameraEntity,
    screenX,
    screenY,
    viewportWidth,
    viewportHeight,
  );
  return screenRay === undefined ? undefined : pickWithScreenRay(world, screenRay);
}

export function pickWithScreenRay(world: World, screenRay: ScreenRay): PickHit | undefined {
  const r = screenRay.ray;
  const worldAabb = box3.create();
  let bestDistance = Number.POSITIVE_INFINITY;
  let bestEntity: EntityHandle | undefined;
  for (const entity of meshQueryEntities(world)) {
    const value = queryMesh(world, entity);
    const localAabb =
      value === undefined ? undefined : 'mesh' in value ? value.mesh.aabb : value.bounds;
    if (localAabb === undefined || (localAabb[0] as number) > (localAabb[3] as number)) continue;
    const entityWorld = queryMeshMatrix(world, entity, screenRay);
    if (entityWorld === undefined) continue;
    box3.transformBox3(
      worldAabb,
      localAabb,
      entityWorld as unknown as Parameters<typeof box3.transformBox3>[2],
    );
    const result = ray.rayAabbIntersects(r, worldAabb);
    if (result.hit && result.tmin < bestDistance) {
      bestDistance = result.tmin;
      bestEntity = entity;
    }
  }
  if (bestEntity === undefined) return undefined;
  const point = vec3.create(
    (r[0] as number) + (r[3] as number) * bestDistance,
    (r[1] as number) + (r[4] as number) * bestDistance,
    (r[2] as number) + (r[5] as number) * bestDistance,
  );
  return { entity: bestEntity, point, distance: bestDistance };
}

export type PickTileError =
  | { readonly code: 'tilemap-not-found'; readonly tilemapEntity: EntityHandle }
  | { readonly code: 'tilemap-component-missing'; readonly tilemapEntity: EntityHandle };

export interface PickTileHit {
  readonly tilemapEntity: EntityHandle;
  readonly cellX: number;
  readonly cellY: number;
  readonly tileId: number;
}

export function pickTile(
  world: World,
  tilemapEntity: EntityHandle,
  worldX: number,
  worldY: number,
): Result<PickTileHit | null, PickTileError> {
  if (!world.get(tilemapEntity, Entity).ok)
    return err({ code: 'tilemap-not-found', tilemapEntity });
  const row = world.get(tilemapEntity, Tilemap);
  if (!row.ok) return err({ code: 'tilemap-component-missing', tilemapEntity });
  const tilemap = row.value;
  const transform = world.get(tilemapEntity, GlobalTransform);
  const local = transform.ok
    ? mat4.transformPoint(vec3.create(), mat4.invert(mat4.create(), transform.value.world), [
        worldX,
        worldY,
        0,
      ])
    : ([worldX, worldY] as const);
  const width = tilemap.tileSize[0] ?? 0,
    height = tilemap.tileSize[1] ?? 0;
  if (!(width > 0) || !(height > 0) || !local.every(Number.isFinite)) return ok(null);
  const cellX = Math.floor(local[0] / width),
    cellY = Math.floor(local[1] / height);
  if (cellX < 0 || cellY < 0 || cellX >= tilemap.cols || cellY >= tilemap.rows) return ok(null);
  const tileId = decodeTileBits(tilemap.tiles[cellY * tilemap.cols + cellX] ?? 0).tileId;
  return ok(tileId === 0 ? null : { tilemapEntity, cellX, cellY, tileId });
}
