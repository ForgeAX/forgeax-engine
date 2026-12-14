import {
  type AnimatedBoundsMesh,
  deriveConservativeAnimatedBounds,
  morphPositionExtent,
} from '@forgeax/engine-animation/animated-bounds';
import { deriveAnimationTargetId } from '@forgeax/engine-animation/target-id';
import { fitShadowCapsules } from '@forgeax/engine-geometry/skinning';
import type { AnimationClipPod, MeshAsset, SkeletonPod } from '@forgeax/engine-types';
import type { FbxRawDocument } from './parse-mesh.js';
import { buildFbxNodePaths, buildFbxParentMap, type FbxRawNodes } from './parse-scene.js';
import type { FbxRawSkin, FbxRawSkinDoc } from './parse-skin.js';

function resolveSkinMesh(
  skeleton: SkeletonPod,
  doc: FbxRawDocument & FbxRawSkinDoc,
  skin: FbxRawSkin,
) {
  const rawMesh = doc.meshes?.find((mesh) => mesh.sourceIndex === skin.meshSourceIndex);
  if (rawMesh === undefined) return undefined;
  const jointMap = skin.jointPaths.map((path) => skeleton.jointPaths.indexOf(path));
  return jointMap.some((joint) => joint < 0) ? undefined : { rawMesh, jointMap };
}

function packSkinInfluences(skin: FbxRawSkin, jointMap: readonly number[], fallbackJoint: number) {
  const n = skin.influences.length;
  const joints: number[] = new Array(n * 4);
  const weights: number[] = new Array(n * 4);
  for (let v = 0; v < n; v++) {
    const inf = skin.influences[v];
    const base = v * 4;
    for (let lane = 0; lane < 4; lane++) {
      joints[base + lane] = jointMap[inf?.jointIndices[lane] ?? 0] ?? fallbackJoint;
      weights[base + lane] = inf?.jointWeights[lane] ?? 0;
    }
  }
  return { joints, weights };
}

/** Use the same resampled clips and control-point influences that the FBX importer publishes. */
export function deriveFbxAnimatedBounds(
  skeleton: SkeletonPod,
  doc: FbxRawDocument & FbxRawNodes & FbxRawSkinDoc,
  clips: readonly AnimationClipPod[],
): SkeletonPod {
  if (skeleton.bounds !== undefined) return skeleton;
  const rawNodes = doc.nodes ?? [];
  const paths = buildFbxNodePaths(rawNodes).map((p) => (p.ok ? p.value.join('/') : undefined));
  const parents = buildFbxParentMap(rawNodes);
  const nodes = rawNodes.map((node, i) => ({ ...node.transform, parent: parents.get(i) ?? null }));
  const targetIds = paths.map((p) =>
    p === undefined ? undefined : deriveAnimationTargetId(p.split('/')),
  );
  const channels = clips.flatMap((clip) =>
    clip.channels.flatMap((ch) =>
      ch.property === 'weights'
        ? []
        : [
            {
              node: targetIds.indexOf(ch.targetId),
              property: ch.property,
              values: ch.sampler.output,
              interpolation: 'LINEAR' as const,
            },
          ],
    ),
  );
  const maxClipWeight = clips.reduce(
    (acc, clip) =>
      clip.channels.reduce(
        (m, ch) =>
          ch.property !== 'weights'
            ? m
            : ch.sampler.output.reduce((k, w) => Math.max(k, Math.abs(w)), m),
        acc,
      ),
    0,
  );
  const meshes: AnimatedBoundsMesh[] = [];
  for (const skin of doc.skins ?? []) {
    const resolved = resolveSkinMesh(skeleton, doc, skin);
    if (resolved === undefined) return skeleton;
    const { rawMesh, jointMap } = resolved;
    const { joints, weights } = packSkinInfluences(skin, jointMap, -1);
    const maxMorph = Math.max(maxClipWeight, ...(rawMesh.morphWeights ?? []).map(Math.abs));
    const morphExtent = morphPositionExtent(
      rawMesh.vertices.length,
      rawMesh.morphTargets,
      maxMorph,
    );
    const before = meshes.length;
    for (let i = 0; i < rawNodes.length; i++) {
      if (rawNodes[i]?.meshIndex === skin.meshSourceIndex) {
        meshes.push({ node: i, positions: rawMesh.vertices, joints, weights, morphExtent });
      }
    }
    if (meshes.length === before) return skeleton;
  }
  const jointNodes = skeleton.jointPaths.map((path) => {
    const matches = rawNodes.flatMap((node, i) =>
      paths[i] === path || (!path.includes('/') && node.name === path) ? [i] : [],
    );
    return matches.length === 1 ? (matches[0] ?? -1) : -1;
  });
  if (jointNodes.some((node) => node < 0)) return skeleton;
  const bounds = deriveConservativeAnimatedBounds({
    nodes,
    channels,
    jointNodes,
    inverseBindMatrices: skeleton.inverseBindMatrices,
    meshes,
  });
  return bounds === undefined ? skeleton : { ...skeleton, bounds };
}

/** Fit bind-space shadow capsules from the control-point influences the FBX importer publishes. */
export function deriveFbxShadowCapsules(
  skeleton: SkeletonPod,
  doc: FbxRawDocument & FbxRawSkinDoc,
): SkeletonPod {
  if (skeleton.shadowCapsules !== undefined) return skeleton;
  const meshes: Pick<MeshAsset, 'attributes'>[] = [];
  for (const skin of doc.skins ?? []) {
    const resolved = resolveSkinMesh(skeleton, doc, skin);
    if (resolved === undefined) continue;
    const { joints, weights } = packSkinInfluences(skin, resolved.jointMap, 0);
    meshes.push({
      attributes: {
        position: Float32Array.from(resolved.rawMesh.vertices),
        skinIndex: Uint16Array.from(joints),
        skinWeight: Float32Array.from(weights),
      },
    });
  }
  const shadowCapsules = fitShadowCapsules(meshes, skeleton.jointCount);
  return shadowCapsules === undefined ? skeleton : { ...skeleton, shadowCapsules };
}
