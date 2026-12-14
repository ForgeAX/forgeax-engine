// Load-time skin joint pruning for FBX (character animation design, scope G), the
// counterpart of the glTF pass. The skeleton keeps only the joints that some skin
// weights; every skin is rewritten to index the compacted skeleton directly. Joint
// nodes stay in the hierarchy as entities.

import {
  compactJointRows,
  compactSkinJoints,
  type SkinInfluences,
} from '@forgeax/engine-geometry/skinning';
import type { FbxRawSkeletonDoc } from './parse-skeleton.js';
import type { FbxRawSkin, FbxRawSkinDoc } from './parse-skin.js';

/** Influence lanes the importer publishes per vertex. */
const LANES = 4;

/** Skeleton index of every influence lane, or -1 for a lane naming no skin joint. */
function skeletonInfluences(skin: FbxRawSkin, toSkeleton: readonly number[]): SkinInfluences {
  const n = skin.influences.length;
  const joints = new Int32Array(n * LANES);
  const weights = new Float32Array(n * LANES);
  for (let v = 0; v < n; v++) {
    const influence = skin.influences[v];
    for (let lane = 0; lane < LANES; lane++) {
      const local = influence?.jointIndices[lane] ?? 0;
      joints[v * LANES + lane] = toSkeleton[local] ?? -1;
      weights[v * LANES + lane] = influence?.jointWeights[lane] ?? 0;
    }
  }
  return { joints, weights };
}

/**
 * The document with its first skeleton compacted to the joints its skins weight. It is
 * left as authored when it has no skin, when a skin names a joint outside the skeleton,
 * or when every joint carries weight.
 */
export function pruneFbxSkinJoints<T extends FbxRawSkeletonDoc & FbxRawSkinDoc>(doc: T): T {
  const skeleton = doc.skeletons?.[0];
  const skins = doc.skins ?? [];
  if (skeleton === undefined || skins.length === 0) return doc;
  const toSkeleton: number[][] = [];
  for (const skin of skins) {
    const map = skin.jointPaths.map((path) => skeleton.jointPaths.indexOf(path));
    if (map.some((joint) => joint < 0)) return doc;
    toSkeleton.push(map);
  }
  const influences = skins.map((skin, i) => skeletonInfluences(skin, toSkeleton[i] as number[]));
  const compaction = compactSkinJoints(skeleton.jointCount, influences);
  if (compaction === undefined) return doc;
  const jointPaths = Array.from(compaction.kept, (joint) => skeleton.jointPaths[joint] as string);
  const prunedSkins = skins.map((skin, i): FbxRawSkin => {
    const joints = (influences[i] as SkinInfluences).joints;
    return {
      ...skin,
      jointPaths,
      influences: skin.influences.map((influence, v) => ({
        // A zero-weight lane naming a dropped joint points at joint 0: it contributes nothing.
        jointIndices: Array.from(
          { length: LANES },
          (_, lane) => compaction.remap[joints[v * LANES + lane] as number] ?? 0,
        ).map((joint) => Math.max(joint, 0)),
        jointWeights: Array.from({ length: LANES }, (_, lane) => influence.jointWeights[lane] ?? 0),
      })),
    };
  });
  const inverseBindMatrices = Array.from(
    compactJointRows(Float64Array.from(skeleton.inverseBindMatrices), 16, compaction.kept),
  );
  return {
    ...doc,
    skeletons: [
      { ...skeleton, jointCount: jointPaths.length, inverseBindMatrices, jointPaths },
      ...(doc.skeletons ?? []).slice(1),
    ],
    skins: prunedSkins,
  };
}
