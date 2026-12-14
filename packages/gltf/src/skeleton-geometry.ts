import {
  type AnimatedBoundsChannel,
  type AnimatedBoundsMesh,
  cubicValueEnvelope,
  deriveConservativeAnimatedBounds,
  morphPositionExtent,
} from '@forgeax/engine-animation/animated-bounds';
import { skinWeightDenominator } from '@forgeax/engine-geometry';
import { fitShadowCapsules } from '@forgeax/engine-geometry/skinning';
import type { MeshAsset, SkeletonPod } from '@forgeax/engine-types';
import { buildNodeParentMap, resolveNamedNodePath } from './node-path';
import type { GltfDoc, GltfMeshIr } from './parse-gltf';

/** Build animation input only for skeletons that need derived bounds. */
function boundInputs(doc: GltfDoc, primitivesByMesh: ReadonlyMap<number, readonly GltfMeshIr[]>) {
  const parents = buildNodeParentMap(doc.nodes);
  const jointNodes = new Map<string, number>();
  for (let index = 0; index < doc.nodes.length; index++) {
    const path = resolveNamedNodePath(doc.nodes, parents, index);
    if (path.ok) {
      const name = path.value.join('/');
      jointNodes.set(name, jointNodes.has(name) ? -1 : index);
    }
  }
  const nodes = doc.nodes.map((node, index) => ({
    ...node.transform,
    parent: parents.get(index) ?? null,
  }));
  const channels: AnimatedBoundsChannel[] = [];
  const morphWeights = new Map<number, number>();
  for (const clip of doc.animationClips) {
    for (const { targetNodeIndex: node, property, sampler } of clip.channels) {
      if (property === 'weights') {
        const target = doc.nodes[node];
        if (
          !target ||
          target.skinIndex === null ||
          target.meshIndex === null ||
          doc.skeletons[target.skinIndex]?.bounds ||
          !primitivesByMesh.get(target.meshIndex)?.some((mesh) => mesh.morphTargets?.length)
        )
          continue;
      }
      const values =
        sampler.interpolation === 'CUBICSPLINE'
          ? cubicValueEnvelope(
              sampler.input,
              sampler.output,
              property === 'weights'
                ? sampler.output.length / sampler.input.length / 3
                : property === 'rotation'
                  ? 4
                  : 3,
            )
          : sampler.output;
      if (property === 'weights') {
        morphWeights.set(node, largestWeight(morphWeights.get(node) ?? 0, values));
      } else channels.push({ node, property, values, interpolation: 'LINEAR' });
    }
  }
  return { nodes, channels, jointNodes, morphWeights };
}

function largestWeight(max: number, weights?: ArrayLike<number>): number {
  if (weights)
    for (let i = 0; i < weights.length; i++) max = Math.max(max, Math.abs(weights[i] ?? NaN));
  return max;
}

function fitBound(
  animated: ReturnType<typeof boundInputs>,
  skeleton: SkeletonPod,
  meshes: AnimatedBoundsMesh[],
) {
  const jointNodes = skeleton.jointPaths.map((path) => animated.jointNodes.get(path) ?? -1);
  if (jointNodes.some((index) => index < 0)) return undefined;
  return deriveConservativeAnimatedBounds({
    nodes: animated.nodes,
    channels: animated.channels,
    jointNodes,
    inverseBindMatrices: skeleton.inverseBindMatrices,
    meshes,
  });
}

function collectSkinMeshes(
  nodes: GltfDoc['nodes'],
  skin: number,
  skeleton: SkeletonPod,
  primitivesByMesh: ReadonlyMap<number, readonly GltfMeshIr[]>,
  animated: ReturnType<typeof boundInputs> | undefined,
) {
  const boundMeshes: AnimatedBoundsMesh[] = [];
  const capsuleMeshes: Pick<MeshAsset, 'attributes'>[] = [];
  let canBound = !!animated && !skeleton.bounds;
  for (const [index, node] of nodes.entries()) {
    if (node.skinIndex !== skin || node.meshIndex === null) continue;
    const primitives = primitivesByMesh.get(node.meshIndex);
    if (!primitives) {
      canBound = false;
      continue;
    }
    for (const mesh of primitives) {
      const { positions, joints0, weights0 } = mesh;
      if (!joints0 || !weights0) {
        canBound = false;
        continue;
      }
      if (!skeleton.shadowCapsules)
        capsuleMeshes.push({
          attributes: { position: positions, skinIndex: joints0, skinWeight: weights0 },
        });
      if (animated && canBound) {
        const maxWeight = largestWeight(
          animated.morphWeights.get(index) ?? 0,
          node.morphWeights ?? mesh.morphWeights,
        );
        boundMeshes.push({
          node: index,
          positions,
          joints: joints0,
          weights: weights0,
          weightDenominator: skinWeightDenominator(weights0),
          morphExtent: morphPositionExtent(positions.length, mesh.morphTargets, maxWeight),
        });
      }
    }
  }
  return { boundMeshes, capsuleMeshes, canBound };
}

export function deriveGltfSkeletonGeometry(
  doc: GltfDoc,
  primitivesByMesh: ReadonlyMap<number, readonly GltfMeshIr[]>,
  requested: ReadonlyMap<number, unknown>,
): GltfDoc {
  if (!requested.size) return doc;
  const animated = doc.skeletons.some((skeleton, index) => requested.has(index) && !skeleton.bounds)
    ? boundInputs(doc, primitivesByMesh)
    : undefined;
  const skeletons = doc.skeletons.map((skeleton, skin) => {
    if (!requested.has(skin) || (skeleton.bounds && skeleton.shadowCapsules)) return skeleton;
    const { boundMeshes, capsuleMeshes, canBound } = collectSkinMeshes(
      doc.nodes,
      skin,
      skeleton,
      primitivesByMesh,
      animated,
    );
    const bounds = canBound && animated ? fitBound(animated, skeleton, boundMeshes) : undefined;
    const shadowCapsules = capsuleMeshes.length
      ? fitShadowCapsules(capsuleMeshes, skeleton.jointCount)
      : undefined;
    return bounds || shadowCapsules
      ? { ...skeleton, ...(bounds && { bounds }), ...(shadowCapsules && { shadowCapsules }) }
      : skeleton;
  });
  return { ...doc, skeletons };
}
