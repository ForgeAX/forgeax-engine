import { runtimeAssets } from '@forgeax/engine-assets-runtime/internal';
import type { EntityHandle, FrameArena, World } from '@forgeax/engine-ecs';
import { copyMeshAttribute, meshAttributeWindow } from '@forgeax/engine-geometry';
import {
  encodeDualQuaternionPalette,
  Skin,
  skinVertexPosition,
} from '@forgeax/engine-geometry/skinning';
import { mat4 } from '@forgeax/engine-math';
import { Instances } from '@forgeax/engine-render';
import { GlobalTransform, MorphWeights, readPresentationWorldMatrix } from '@forgeax/engine-scene';
import type { MeshAsset, SkeletonAsset } from '@forgeax/engine-types';

export type PoseUnavailableReason =
  | 'cpu-geometry-unavailable'
  | 'skinned-pose-unavailable'
  | 'morph-pose-unavailable';

function expandAabb(bounds: Float32Array, x: number, y: number, z: number): boolean {
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return false;
  if (x < (bounds[0] as number)) bounds[0] = x;
  if (y < (bounds[1] as number)) bounds[1] = y;
  if (z < (bounds[2] as number)) bounds[2] = z;
  if (x > (bounds[3] as number)) bounds[3] = x;
  if (y > (bounds[4] as number)) bounds[4] = y;
  if (z > (bounds[5] as number)) bounds[5] = z;
  return true;
}

const emptyAabb = () =>
  new Float32Array([Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity]);

function deformationStorage(count: number, arena?: FrameArena): Float32Array {
  return arena ? arena.alloc(Float32Array, count).unwrap() : new Float32Array(count);
}

function buildSkinPalette(
  world: World,
  joints: ArrayLike<number>,
  inverseBindMatrices: Float32Array,
  arena?: FrameArena,
): Float32Array | undefined {
  const palette = deformationStorage(joints.length * 16, arena);
  const matrix = mat4.create();
  for (let joint = 0; joint < joints.length; joint++) {
    const jointWorld = world.get(joints[joint] as unknown as EntityHandle, GlobalTransform);
    if (!jointWorld.ok) return undefined;
    mat4.multiply(
      matrix,
      jointWorld.value.world,
      inverseBindMatrices.subarray(joint * 16, joint * 16 + 16),
    );
    if (!matrix.every(Number.isFinite)) return undefined;
    palette.set(matrix, joint * 16);
  }
  return palette;
}

function readSkinAttributes(mesh: MeshAsset, count: number) {
  const { skinIndex: indices, skinWeight: weights } =
    mesh.attributeStorage === undefined && mesh.attributes.skinWeight instanceof Float32Array
      ? mesh.attributes
      : {
          skinIndex: copyMeshAttribute(mesh, 'skinIndex'),
          skinWeight: copyMeshAttribute(mesh, 'skinWeight'),
        };
  return indices instanceof Uint16Array &&
    weights instanceof Float32Array &&
    indices.length === count * 4 &&
    weights.length === count * 4
    ? { indices, weights }
    : undefined;
}

export function skinnedPositions(
  world: World,
  entity: EntityHandle,
  mesh: MeshAsset,
  positions: Float32Array,
  out: Float32Array,
  arena?: FrameArena,
): { positions: Float32Array; bounds: Float32Array } | undefined {
  const skin = world.get(entity, Skin);
  if (!skin.ok) return undefined;
  const resolved = runtimeAssets(world.assets).resolveAsset<SkeletonAsset>(skin.value.skeleton);
  if (!resolved.ok || resolved.value.kind !== 'skeleton') return undefined;
  const { jointCount, inverseBindMatrices } = resolved.value;
  const joints = skin.value.joints;
  const count = positions.length / 3;
  const attrs = Number.isInteger(count) ? readSkinAttributes(mesh, count) : undefined;
  if (
    !attrs ||
    !Number.isInteger(jointCount) ||
    jointCount <= 0 ||
    joints.length !== jointCount ||
    inverseBindMatrices.length !== jointCount * 16
  )
    return undefined;
  const palette = buildSkinPalette(world, joints, inverseBindMatrices, arena);
  if (!palette) return undefined;
  if (skin.value.dualQuaternion) encodeDualQuaternionPalette(palette, jointCount);
  const meshWorld = skin.value.affinePoint ? readPresentationWorldMatrix(world, entity) : undefined;
  if (skin.value.affinePoint && meshWorld === undefined) return undefined;
  const bounds = emptyAabb();
  const point = new Float64Array(4);
  for (let vertex = 0; vertex < count; vertex++) {
    const offset = vertex * 3;
    if (
      !skinVertexPosition(
        point,
        positions,
        attrs.indices,
        attrs.weights,
        palette,
        vertex,
        meshWorld,
      )
    )
      return undefined;
    out[offset] = point[0] as number;
    out[offset + 1] = point[1] as number;
    out[offset + 2] = point[2] as number;
    if (
      !expandAabb(
        bounds,
        out[offset] as number,
        out[offset + 1] as number,
        out[offset + 2] as number,
      )
    )
      return undefined;
  }
  return { positions: out, bounds };
}

/** Morph only private query storage; preserve lazy copies and authored neutral weights. */
function morphMeshPositions(
  original: Float32Array,
  targets: NonNullable<MeshAsset['morphTargets']>,
  weights: readonly number[] | Float32Array,
  owned: boolean,
  computeBounds: boolean,
  initialBounds: MeshAsset['aabb'],
  arena?: FrameArena,
) {
  let positions = original;
  let morphed = false;
  let bounds = initialBounds;
  if (weights.length !== targets.length || !weights.every(Number.isFinite)) return undefined;
  for (let k = 0; k < targets.length; k++) {
    // Normal/tangent-only targets do not change the geometric query surface.
    const delta = targets[k]?.position;
    if (delta === undefined) continue;
    if (!(delta instanceof Float32Array) || delta.length !== positions.length) return undefined;
    if (weights[k] === 0) continue;
    if (!morphed) {
      if (!owned) {
        const copy: Float32Array = deformationStorage(positions.length, arena);
        copy.set(positions);
        positions = copy;
      }
      morphed = true;
    }
    for (let i = 0; i < positions.length; i++) {
      const value = (positions[i] as number) + (weights[k] as number) * (delta[i] as number);
      if (!Number.isFinite(value)) return undefined;
      positions[i] = value;
    }
  }
  if (morphed && computeBounds) {
    bounds = emptyAabb();
    for (let i = 0; i < positions.length; i += 3)
      if (
        !expandAabb(
          bounds,
          positions[i] as number,
          positions[i + 1] as number,
          positions[i + 2] as number,
        )
      )
        return undefined;
  }

  return { positions, bounds, morphed };
}

/** Synchronous current geometry projection shared by triangle and vertex queries.
 * Morph is local, then Skin is world-space. All scratch belongs to this query.
 * Authored default weights are materialized by scene producers into MorphWeights;
 * absent live weights are neutral, exactly as render extraction.
 * With an arena, returned geometry is borrowed until its scope closes;
 * only detached hit records may leave the public query.
 */
export function currentMeshPositions(
  world: World,
  entity: EntityHandle,
  mesh: MeshAsset,
  arena?: FrameArena,
):
  | {
      positions: Float32Array;
      bounds: MeshAsset['aabb'];
      worldSpace: boolean;
      deformed: boolean;
      offset?: number;
      stride?: number;
      count?: number;
    }
  | { reason: PoseUnavailableReason } {
  const skin =
    world.hasComponent(entity, Skin) ||
    mesh.attributes.skinIndex !== undefined ||
    mesh.attributes.skinWeight !== undefined;
  const targets = mesh.morphTargets;
  const live = world.get(entity, MorphWeights);
  const window = meshAttributeWindow(mesh, 'position');
  if (
    !window ||
    !(window.data instanceof Float32Array) ||
    !Number.isInteger(window.count) ||
    window.count === 0
  )
    return { reason: skin ? 'skinned-pose-unavailable' : 'cpu-geometry-unavailable' };
  // Static queries read the canonical rows directly, even for million-vertex
  // terrain. Only actual deformation needs a contiguous query-local output.
  if (!skin && !(targets && targets.length > 0 && live.ok))
    return {
      positions: window.data,
      bounds: mesh.aabb,
      worldSpace: false,
      deformed: false,
      offset: window.offset,
      stride: window.stride,
      count: window.count,
    };
  const positionOwned = mesh.attributeStorage === 'interleaved';
  let positions =
    mesh.attributeStorage === 'interleaved'
      ? copyMeshAttribute(mesh, 'position', deformationStorage(window.count * 3, arena))
      : window.data;
  if (positions === undefined) return { reason: 'cpu-geometry-unavailable' };
  let morphed = false;
  let bounds = mesh.aabb;
  if (targets && targets.length > 0 && live.ok) {
    const morph = morphMeshPositions(
      positions,
      targets,
      live.value.weights,
      positionOwned,
      !skin,
      bounds,
      arena,
    );
    if (morph === undefined) return { reason: 'morph-pose-unavailable' };
    positions = morph.positions;
    morphed = morph.morphed;
    bounds = morph.bounds;
  }
  if (skin) {
    if (world.hasComponent(entity, Instances)) return { reason: 'skinned-pose-unavailable' };
    // Morph scratch is private and can become the world-pose output in place.
    const pose = skinnedPositions(
      world,
      entity,
      mesh,
      positions,
      morphed || positionOwned ? positions : deformationStorage(positions.length, arena),
      arena,
    );
    if (!pose) return { reason: 'skinned-pose-unavailable' };
    return { ...pose, worldSpace: true, deformed: true };
  }
  return { positions, bounds, worldSpace: false, deformed: morphed };
}
