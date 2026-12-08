import type { EntityHandle, World } from '@forgeax/engine-ecs';
import { box3, mat4, ray, type Vec3Like, vec2, vec3 } from '@forgeax/engine-math';
import { Instances } from '@forgeax/engine-render';
import { ok } from '@forgeax/engine-types';
import { currentMeshPositions } from './current-positions';
import {
  computeScreenRay,
  meshQueryEntities,
  queryMesh,
  queryMeshMatrix,
  type ScreenRay,
  transformMeshVertex,
  visitMeshBoundsCorners,
  visitSubmeshTriangles,
} from './pick-core';

// Screen vertex queries use the same current Morph -> Skin projection as exact
// triangle picking. Only vertices of ray-intersected triangle-list primitives
// participate; unavailable CPU poses and explicit instances yield no candidates.

// ── types ────────────────────────────────────────────────────────────────

/** A current-pose vertex on a ray-intersected triangle, sorted in screen space.
 * deformed is true when Morph or Skin was evaluated, never a rest-pose fallback.
 */
export interface VertexHit {
  readonly entity: EntityHandle;
  readonly vertexIndex: number;
  readonly worldPos: Vec3Like;
  readonly screenDist: number;
  readonly worldDist: number;
  readonly deformed: boolean;
}

// ── helpers ──────────────────────────────────────────────────────────────

const _scratchVec2 = vec2.create();
const _viewProj = mat4.create();
const _worldAabb = box3.create();
const _worldA = vec3.create();
const _worldB = vec3.create();
const _worldC = vec3.create();
const _identity = mat4.identity(mat4.create());

function pointToRayDist(r: ray.Ray, px: number, py: number, pz: number): number {
  const ex = px - (r[0] as number),
    ey = py - (r[1] as number),
    ez = pz - (r[2] as number);
  const dx = r[3] as number,
    dy = r[4] as number,
    dz = r[5] as number;
  return Math.hypot(ey * dz - ez * dy, ez * dx - ex * dz, ex * dy - ey * dx);
}

/** Vertex bounds preserve their comparison-based invalid-coordinate behavior. */
function rayHitsWorldAabb(r: ray.Ray, localAabb: Float32Array, worldMat: mat4.Mat4Like): boolean {
  if ((localAabb[0] as number) > (localAabb[3] as number)) return true;
  _worldAabb.set([Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity]);
  visitMeshBoundsCorners(localAabb, worldMat, (point) => {
    for (let axis = 0; axis < 3; axis++) {
      const v = point[axis] as number;
      if (v < (_worldAabb[axis] as number)) _worldAabb[axis] = v;
      if (v > (_worldAabb[axis + 3] as number)) _worldAabb[axis + 3] = v;
    }
  });
  return ray.rayAabbIntersects(r, _worldAabb).hit;
}

function collectVertexHits(
  world: World,
  screenRay: ScreenRay,
  screenX: number,
  screenY: number,
  viewportWidth: number,
  viewportHeight: number,
  entity: EntityHandle,
): VertexHit[] {
  if (!world.frameArena.isActive)
    return world
      .withFrameArena(() =>
        ok(
          collectVertexHits(
            world,
            screenRay,
            screenX,
            screenY,
            viewportWidth,
            viewportHeight,
            entity,
          ),
        ),
      )
      .unwrap();
  const { ray: r, view, proj } = screenRay;
  mat4.multiply(_viewProj, proj as unknown as mat4.Mat4Like, view as unknown as mat4.Mat4Like);
  const value = queryMesh(world, entity);
  if (value === undefined) return [];
  if ('unavailable' in value) throw value.unavailable;
  const mesh = value.mesh;
  if (world.hasComponent(entity, Instances)) return [];
  const pose = currentMeshPositions(world, entity, mesh, world.frameArena);
  if ('reason' in pose) return [];
  const {
    positions,
    bounds,
    deformed,
    worldSpace,
    offset = 0,
    stride = 3,
    count = positions.length / 3,
  } = pose;
  const entityWorld = queryMeshMatrix(world, entity, screenRay);
  if (!entityWorld) return [];
  const entityWMLike = worldSpace ? _identity : entityWorld;
  if (bounds !== undefined && !rayHitsWorldAabb(r, bounds, entityWMLike)) return [];

  const candidates: VertexHit[] = [];
  const seen = new Set<number>();
  const maxVertexIndex = count - 1;
  const emitVertex = (vi: number, worldVec: vec3.Vec3): void => {
    const base = offset + vi * stride;
    if (
      seen.has(vi) ||
      !Number.isFinite(positions[base]) ||
      !Number.isFinite(positions[base + 1]) ||
      !Number.isFinite(positions[base + 2])
    )
      return;
    const screenRes = ray.worldToScreen(
      _scratchVec2,
      worldVec,
      _viewProj,
      viewportWidth,
      viewportHeight,
    );
    if (screenRes.behind) return;
    seen.add(vi);
    const wx = worldVec[0] as number,
      wy = worldVec[1] as number,
      wz = worldVec[2] as number;
    candidates.push({
      entity,
      vertexIndex: vi,
      worldPos: [wx, wy, wz] as unknown as Vec3Like,
      screenDist: Math.hypot(
        (_scratchVec2[0] as number) - screenX,
        (_scratchVec2[1] as number) - screenY,
      ),
      worldDist: pointToRayDist(r, wx, wy, wz),
      deformed,
    });
  };
  for (const submesh of mesh.submeshes) {
    if (submesh.topology !== 'triangle-list') continue;
    visitSubmeshTriangles(submesh, mesh.indices, 0, (i0, i1, i2) => {
      if (i0 > maxVertexIndex || i1 > maxVertexIndex || i2 > maxVertexIndex) return;
      transformMeshVertex(_worldA, positions, i0, entityWMLike, offset, stride);
      transformMeshVertex(_worldB, positions, i1, entityWMLike, offset, stride);
      transformMeshVertex(_worldC, positions, i2, entityWMLike, offset, stride);
      if (!ray.rayTriangleIntersects(r, _worldA, _worldB, _worldC).hit) return;
      emitVertex(i0, _worldA);
      emitVertex(i1, _worldB);
      emitVertex(i2, _worldC);
    });
  }
  return candidates;
}

// ── overload signatures: pickVertexOnEntity (D-2: three-state static dispatch) ──

/**
 * Query the nearest vertex on a single entity.
 *
 * Without options: returns `VertexHit | undefined` (nearest hit, or `undefined` on miss).
 *
 * @param world The ECS world (propagateTransforms must have been called this frame).
 * @param cameraEntity Entity carrying the Camera component (and Transform).
 * @param screenX Horizontal pixel coordinate (viewport top-left, y-down).
 * @param screenY Vertical pixel coordinate.
 * @param viewportWidth Viewport width in pixels.
 * @param viewportHeight Viewport height in pixels.
 * @param entity The mesh entity to query (must carry MeshFilter + MeshRenderer).
 * @returns The nearest `VertexHit`, or `undefined` when nothing is hit.
 * @throws {PickError} `code: 'camera-component-missing'` when cameraEntity has no Camera.
 */
export function pickVertexOnEntity(
  world: World,
  cameraEntity: EntityHandle,
  screenX: number,
  screenY: number,
  viewportWidth: number,
  viewportHeight: number,
  entity: EntityHandle,
): VertexHit | undefined;

/**
 * Query up to `limit` nearest vertices on a single entity.
 *
 * With `{ limit }`: returns `VertexHit[]` sorted by `screenDist` ascending.
 *
 * @param options.limit Maximum number of candidates to return (returns all available
 *   vertices when limit exceeds the hit count).
 * @returns Sorted array of `VertexHit` (empty on miss).
 */
export function pickVertexOnEntity(
  world: World,
  cameraEntity: EntityHandle,
  screenX: number,
  screenY: number,
  viewportWidth: number,
  viewportHeight: number,
  entity: EntityHandle,
  options: { limit: number },
): VertexHit[];

export function pickVertexOnEntity(
  world: World,
  cameraEntity: EntityHandle,
  screenX: number,
  screenY: number,
  viewportWidth: number,
  viewportHeight: number,
  entity: EntityHandle,
  options?: { limit: number },
): VertexHit | VertexHit[] | undefined {
  return pickVertexOnEntityWithScreenRay(
    world,
    computeScreenRay(world, cameraEntity, screenX, screenY, viewportWidth, viewportHeight),
    screenX,
    screenY,
    viewportWidth,
    viewportHeight,
    entity,
    options,
  );
}

/** Query one entity using a receipt-bound screen ray from the accepted frame. */
export function pickVertexOnEntityWithScreenRay(
  world: World,
  screenRay: ScreenRay | undefined,
  screenX: number,
  screenY: number,
  viewportWidth: number,
  viewportHeight: number,
  entity: EntityHandle,
  options?: { limit: number },
): VertexHit | VertexHit[] | undefined {
  if (screenRay === undefined) return options === undefined ? undefined : [];
  return selectVertexHits(
    collectVertexHits(world, screenRay, screenX, screenY, viewportWidth, viewportHeight, entity),
    options,
  );
}

// ── overload signatures: pickVertex (full-scene, D-2: three-state static dispatch) ──

/**
 * Query the nearest vertex across all pickable mesh entities in the world.
 *
 * Without options: returns `VertexHit | undefined` (globally nearest, or `undefined` on miss).
 *
 * Walks all renderable archetypes, does an AABB coarse cull (R-2), then calls
 * `pickVertexOnEntity` on each ray-intersecting entity. Builtin meshes without AABB
 * fall through to walk-all-vertices (AC-07).
 *
 * @param world The ECS world (propagateTransforms must have been called this frame).
 * @param cameraEntity Entity carrying the Camera component (and Transform).
 * @param screenX Horizontal pixel coordinate (viewport top-left, y-down).
 * @param screenY Vertical pixel coordinate.
 * @param viewportWidth Viewport width in pixels.
 * @param viewportHeight Viewport height in pixels.
 * @returns The globally nearest `VertexHit`, or `undefined` when nothing is hit.
 * @throws {PickError} `code: 'camera-component-missing'` when cameraEntity has no Camera.
 */
export function pickVertex(
  world: World,
  cameraEntity: EntityHandle,
  screenX: number,
  screenY: number,
  viewportWidth: number,
  viewportHeight: number,
): VertexHit | undefined;

/**
 * Query up to `limit` nearest vertices across all pickable mesh entities.
 *
 * With `{ limit }`: returns `VertexHit[]` globally sorted by `screenDist` ascending.
 *
 * @param options.limit Maximum number of candidates to return.
 * @returns Sorted array of `VertexHit` (empty on miss).
 */
export function pickVertex(
  world: World,
  cameraEntity: EntityHandle,
  screenX: number,
  screenY: number,
  viewportWidth: number,
  viewportHeight: number,
  options: { limit: number },
): VertexHit[];

export function pickVertex(
  world: World,
  cameraEntity: EntityHandle,
  screenX: number,
  screenY: number,
  viewportWidth: number,
  viewportHeight: number,
  options?: { limit: number },
): VertexHit | VertexHit[] | undefined {
  return pickVertexWithScreenRay(
    world,
    computeScreenRay(world, cameraEntity, screenX, screenY, viewportWidth, viewportHeight),
    screenX,
    screenY,
    viewportWidth,
    viewportHeight,
    options,
  );
}

/** Query all entities using a receipt-bound screen ray from the accepted frame. */
export function pickVertexWithScreenRay(
  world: World,
  screenRay: ScreenRay | undefined,
  screenX: number,
  screenY: number,
  viewportWidth: number,
  viewportHeight: number,
  options?: { limit: number },
): VertexHit | VertexHit[] | undefined {
  if (screenRay === undefined) return options ? [] : undefined;
  const allCandidates: VertexHit[] = [];
  for (const entity of meshQueryEntities(world))
    allCandidates.push(
      ...collectVertexHits(
        world,
        screenRay,
        screenX,
        screenY,
        viewportWidth,
        viewportHeight,
        entity,
      ),
    );
  return selectVertexHits(allCandidates, options);
}

function selectVertexHits(
  candidates: VertexHit[],
  options: { limit: number } | undefined,
): VertexHit | VertexHit[] | undefined {
  candidates.sort((a, b) => a.screenDist - b.screenDist);
  return options?.limit === undefined ? candidates[0] : candidates.slice(0, options.limit);
}
