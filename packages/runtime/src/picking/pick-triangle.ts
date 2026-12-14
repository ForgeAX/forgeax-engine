import type { EntityHandle, World } from '@forgeax/engine-ecs';
import { mat4, ray, type Vec3Like, vec3 } from '@forgeax/engine-math';
import { Instances } from '@forgeax/engine-render';
import type { AssetHandle, MeshAsset } from '@forgeax/engine-types';
import { isTriangleTopology, ok } from '@forgeax/engine-types';
import { currentMeshPositions, type PoseUnavailableReason } from './current-positions';
import {
  computeScreenRay,
  meshBoundsEntry,
  meshQueryEntities,
  queryMesh,
  queryMeshMatrix,
  rayHitsMeshBounds,
  type ScreenRay,
  transformMeshVertex,
  visitSubmeshTriangles,
} from './pick-core';

// pick-triangle.ts — precise screen ray / triangle query.
//
// This is the precise companion to pick()'s inexpensive world-AABB query. CPU
// triangle vertices are transformed into world space before testing the shared
// world ray. That keeps non-uniformly transformed instances and nearest-
// occluder ordering correct.

export interface TriangleHit {
  readonly entity: EntityHandle;
  /** Zero-based triangle index across supported triangle submeshes. */
  readonly triangleIndex: number;
  /** Zero-based index into `MeshAsset.submeshes` of the hit triangle. */
  readonly submeshIndex: number;
  /** Exact world-space intersection point. */
  readonly point: Vec3Like;
  /** Distance from the screen ray origin in world units. */
  readonly distance: number;
  /** Barycentric weights for the triangle's first, second, and third vertices. */
  readonly barycentric: readonly [number, number, number];
  /** Runtime identity of the queried Mesh asset; resolve provenance through its asset owner. */
  readonly assetHandle?: AssetHandle<'mesh'>;
  /** Zero-based explicit instance ordinal when the entity owns Instances. */
  readonly instanceIndex?: number;
  readonly precision: 'triangle';
}

export type TrianglePickUnavailableReason =
  | PoseUnavailableReason
  | 'instance-transforms-unavailable';

export type TrianglePickResult =
  | { readonly status: 'hit'; readonly hit: TriangleHit }
  | { readonly status: 'miss'; readonly precision: 'triangle' }
  | {
      readonly status: 'unavailable';
      readonly precision: 'unavailable';
      readonly reason: TrianglePickUnavailableReason;
      readonly entities: readonly EntityHandle[];
    };

type MeshInstances = readonly [transforms: Float32Array | undefined, count: number];

const _triA = vec3.create();
const _triB = vec3.create();
const _triC = vec3.create();
const _triPoint = vec3.create();
const _drawMat = mat4.create();
const _idMat = mat4.identity(mat4.create());

const pointOnRay = (r: ray.Ray, p: Vec3Like): number =>
  ((p[0] as number) - (r[0] as number)) * (r[3] as number) +
  ((p[1] as number) - (r[1] as number)) * (r[4] as number) +
  ((p[2] as number) - (r[2] as number)) * (r[5] as number);

function queryInstances(world: World, entity: EntityHandle): MeshInstances | undefined {
  const result = world.get(entity, Instances);
  if (!result.ok) return [undefined, 1];
  const { transforms } = result.value;
  return transforms.length % 16 === 0 && transforms.every(Number.isFinite)
    ? [transforms, transforms.length / 16]
    : undefined;
}

const drawWorldMatrix = (
  entityWorldMatrix: mat4.Mat4Like,
  transforms: Float32Array | undefined,
  instanceIndex: number,
  worldSpace = false,
): mat4.Mat4Like =>
  worldSpace
    ? _idMat
    : transforms === undefined
      ? entityWorldMatrix
      : mat4.multiply(
          _drawMat,
          entityWorldMatrix,
          transforms.subarray(instanceIndex * 16, instanceIndex * 16 + 16),
        );

function cpuUnavailableBoundsEntry(
  origin: ray.Ray,
  bounds: MeshAsset['aabb'],
  entityWorldMatrix: mat4.Mat4Like,
  [transforms, count]: MeshInstances,
): number {
  let first = Number.POSITIVE_INFINITY;
  for (let i = 0; i < count; i++) {
    const distance = meshBoundsEntry(
      origin,
      bounds,
      drawWorldMatrix(entityWorldMatrix, transforms, i),
    );
    if (distance !== undefined) first = Math.min(first, distance);
  }
  return first;
}

export function pickTriangle(
  world: World,
  cameraEntity: EntityHandle,
  screenX: number,
  screenY: number,
  viewportWidth: number,
  viewportHeight: number,
): TrianglePickResult {
  const screen = computeScreenRay(
    world,
    cameraEntity,
    screenX,
    screenY,
    viewportWidth,
    viewportHeight,
  );
  return screen === undefined
    ? { status: 'miss', precision: 'triangle' }
    : pickTriangleWithScreenRay(world, screen);
}

/** Query exact triangles against a ray derived from the accepted display frame. */
export function pickTriangleWithScreenRay(world: World, screen: ScreenRay): TrianglePickResult {
  if (!world.frameArena.isActive)
    return world.withFrameArena(() => ok(pickTriangleWithScreenRay(world, screen))).unwrap();
  const origin = screen.ray;
  let best: TriangleHit | undefined;
  let unsupportedReason: TrianglePickUnavailableReason | undefined;
  const unsupportedEntities: EntityHandle[] = [];
  const withoutCpu: { entity: EntityHandle; distance: number }[] = [];

  for (const entity of meshQueryEntities(world)) {
    const value = queryMesh(world, entity);
    if (value === undefined) continue;
    const entityWorldMatrix = queryMeshMatrix(world, entity, screen) as mat4.Mat4Like | undefined;
    if (entityWorldMatrix === undefined) continue;
    const instances = queryInstances(world, entity);
    if (instances === undefined) {
      unsupportedReason ??= 'instance-transforms-unavailable';
      unsupportedEntities.push(entity);
      continue;
    }
    const [instanceTransforms, instanceCount] = instances;
    if ('unavailable' in value) {
      const distance = cpuUnavailableBoundsEntry(
        origin,
        value.bounds,
        entityWorldMatrix,
        instances,
      );
      if (Number.isFinite(distance)) withoutCpu.push({ entity, distance });
      continue;
    }

    const { mesh, assetHandle } = value;
    const pose = currentMeshPositions(world, entity, mesh, world.frameArena);
    if ('reason' in pose) {
      if (pose.reason !== 'cpu-geometry-unavailable') {
        unsupportedReason ??= pose.reason;
        unsupportedEntities.push(entity);
        continue;
      }
      const distance = cpuUnavailableBoundsEntry(origin, mesh.aabb, entityWorldMatrix, instances);
      if (Number.isFinite(distance)) withoutCpu.push({ entity, distance });
      continue;
    }

    const {
      positions,
      bounds,
      worldSpace,
      offset = 0,
      stride = 3,
      count = positions.length / 3,
    } = pose;
    for (let instanceIndex = 0; instanceIndex < instanceCount; instanceIndex += 1) {
      const drawWorld = drawWorldMatrix(
        entityWorldMatrix,
        instanceTransforms,
        instanceIndex,
        worldSpace,
      );
      if (!rayHitsMeshBounds(origin, bounds, drawWorld)) continue;
      let triangleIndex = 0;
      let submeshIndex = 0;
      const maxVertex = count - 1;
      const test = (i0: number, i1: number, i2: number, index: number): void => {
        if (i0 < 0 || i1 < 0 || i2 < 0 || i0 > maxVertex || i1 > maxVertex || i2 > maxVertex)
          return;
        transformMeshVertex(_triA, positions, i0, drawWorld, offset, stride);
        transformMeshVertex(_triB, positions, i1, drawWorld, offset, stride);
        transformMeshVertex(_triC, positions, i2, drawWorld, offset, stride);
        const hit = ray.rayTriangleIntersects(origin, _triA, _triB, _triC);
        if (!hit.hit) return;
        _triPoint[0] = (origin[0] as number) + (origin[3] as number) * hit.t;
        _triPoint[1] = (origin[1] as number) + (origin[4] as number) * hit.t;
        _triPoint[2] = (origin[2] as number) + (origin[5] as number) * hit.t;
        const distance = pointOnRay(origin, _triPoint);
        if (
          !Number.isFinite(distance) ||
          distance < 0 ||
          (best !== undefined && distance >= best.distance)
        )
          return;
        best = {
          entity,
          ...(assetHandle === undefined ? {} : { assetHandle }),
          triangleIndex: index,
          submeshIndex,
          point: [_triPoint[0], _triPoint[1], _triPoint[2]] as unknown as Vec3Like,
          distance,
          barycentric: [1 - hit.u - hit.v, hit.u, hit.v],
          ...(instanceTransforms === undefined ? {} : { instanceIndex }),
          precision: 'triangle',
        };
      };
      for (const [index, submesh] of mesh.submeshes.entries()) {
        if (!isTriangleTopology(submesh.topology)) continue;
        submeshIndex = index;
        triangleIndex = visitSubmeshTriangles(submesh, mesh.indices, triangleIndex, test);
      }
    }
  }

  return finishTrianglePick(best, unsupportedReason, unsupportedEntities, withoutCpu);
}

function finishTrianglePick(
  best: TriangleHit | undefined,
  unsupportedReason: TrianglePickUnavailableReason | undefined,
  unsupportedEntities: EntityHandle[],
  withoutCpu: readonly { entity: EntityHandle; distance: number }[],
): TrianglePickResult {
  for (const { entity, distance } of withoutCpu) {
    if (best !== undefined && distance > best.distance) continue;
    unsupportedReason ??= 'cpu-geometry-unavailable';
    unsupportedEntities.push(entity);
  }
  if (unsupportedReason !== undefined) {
    return {
      status: 'unavailable',
      precision: 'unavailable',
      reason: unsupportedReason,
      entities: unsupportedEntities,
    };
  }
  return best === undefined
    ? { status: 'miss', precision: 'triangle' }
    : { status: 'hit', hit: best };
}
