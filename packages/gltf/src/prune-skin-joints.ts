// Load-time skin joint pruning (character animation design, scope G). Each skin keeps
// only the joints weighted by the meshes bound to it; their vertex joint indices are
// remapped to the compacted list. Joint nodes stay in the hierarchy as entities.

import {
  compactJointRows,
  compactSkinJoints,
  remapSkinJoints,
} from '@forgeax/engine-geometry/skinning';
import type { GltfDoc, GltfMeshIr } from './parse-gltf.js';

/**
 * The document with every prunable skin compacted. A skin is left as authored when no
 * mesh is bound to it, when one of its meshes is also bound to a different skin, or
 * when every joint carries weight.
 */
export function pruneGltfSkinJoints(doc: GltfDoc): GltfDoc {
  if (doc.skeletons.length === 0) return doc;
  const skinsByMesh = new Map<number, Set<number>>();
  for (const node of doc.nodes) {
    if (node.meshIndex === null || node.skinIndex === null) continue;
    const skins = skinsByMesh.get(node.meshIndex) ?? new Set<number>();
    skins.add(node.skinIndex);
    skinsByMesh.set(node.meshIndex, skins);
  }
  let meshes: GltfMeshIr[] | undefined;
  const skeletons = doc.skeletons.map((skeleton, skin) => {
    const bound: number[] = [];
    let shared = false;
    for (const [mesh, skins] of skinsByMesh) {
      if (!skins.has(skin)) continue;
      if (skins.size > 1) shared = true;
      bound.push(mesh);
    }
    if (bound.length === 0 || shared) return skeleton;
    const primitives: number[] = [];
    doc.meshes.forEach((primitive, index) => {
      if (
        bound.includes(primitive.meshIndex) &&
        primitive.joints0 !== undefined &&
        primitive.weights0 !== undefined
      )
        primitives.push(index);
    });
    const compaction = compactSkinJoints(
      skeleton.jointCount,
      primitives.map((index) => {
        const primitive = doc.meshes[index] as GltfMeshIr;
        return {
          joints: primitive.joints0 as Uint16Array,
          weights: primitive.weights0 as ArrayLike<number>,
        };
      }),
    );
    if (compaction === undefined) return skeleton;
    meshes ??= [...doc.meshes];
    for (const index of primitives) {
      const primitive = meshes[index] as GltfMeshIr;
      meshes[index] = {
        ...primitive,
        joints0: remapSkinJoints(
          primitive.joints0 as Uint16Array,
          primitive.weights0 as ArrayLike<number>,
          compaction.remap,
        ),
      };
    }
    const kept = [...compaction.kept];
    return {
      ...skeleton,
      jointCount: kept.length,
      inverseBindMatrices: compactJointRows(skeleton.inverseBindMatrices, 16, compaction.kept),
      jointPaths: kept.map((joint) => skeleton.jointPaths[joint] as string),
    };
  });
  return meshes === undefined ? doc : { ...doc, meshes, skeletons };
}
