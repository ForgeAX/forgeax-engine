// biome-ignore-all lint/style/noNonNullAssertion: fixture indices are in range by construction; a missing value must fail the test.
import { describe, expect, it } from 'vitest';
import { type FbxRawSkeleton, parseSkeleton } from '../parse-skeleton.js';
import { type FbxRawSkin, parseSkin } from '../parse-skin.js';
import { pruneFbxSkinJoints } from '../prune-skin-joints.js';

const JOINTS = 40;

function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Column-major affine matrix with a random linear part and translation. */
function affine(next: () => number): number[] {
  const m = Array.from({ length: 16 }, () => next() * 2 - 1);
  m[3] = 0;
  m[7] = 0;
  m[11] = 0;
  m[15] = 1;
  return m;
}

/**
 * A skin over `paths` (its own joint order) whose vertices weight `weighted` local joints;
 * the zero-weight third lane names other local joints.
 */
function skin(
  next: () => number,
  meshSourceIndex: number,
  paths: string[],
  weighted: number[],
): FbxRawSkin {
  const influences = Array.from({ length: 64 }, (_, v) => {
    const w = 0.2 + 0.6 * next();
    return {
      jointIndices: [
        weighted[Math.floor(next() * weighted.length)]!,
        weighted[Math.floor(next() * weighted.length)]!,
        v % paths.length,
      ],
      jointWeights: [w, 1 - w, 0],
    };
  });
  return { meshSourceIndex, jointPaths: paths, vertexCount: influences.length, influences };
}

function character() {
  const next = random(7);
  const jointPaths = Array.from({ length: JOINTS }, (_, j) => `Root/J${j}`);
  const skeleton: FbxRawSkeleton = {
    jointCount: JOINTS,
    inverseBindMatrices: Array.from({ length: JOINTS }, () => affine(next)).flat(),
    jointPaths,
  };
  // Skin A lists 30 joints in reverse order; skin B lists 10 others. Together they weight 11.
  const a = skin(next, 0, jointPaths.slice(0, 30).reverse(), [1, 4, 9, 12, 17, 20, 25, 29]);
  const b = skin(next, 1, jointPaths.slice(30, 40), [0, 5, 9]);
  return { skeletons: [skeleton], skins: [a, b] };
}

/** World positions of every vertex of `skinIndex` under joint world matrices keyed by path. */
function skinned(
  doc: { skeletons: readonly FbxRawSkeleton[]; skins: readonly FbxRawSkin[] },
  skinIndex: number,
  world: (path: string) => number[],
): number[] {
  const skeleton = doc.skeletons[0]!;
  const target = doc.skins[skinIndex]!;
  const out: number[] = [];
  target.influences.forEach((influence, v) => {
    const p = [v * 0.1, 1 - v * 0.05, 0.3];
    const sum = [0, 0, 0];
    for (let lane = 0; lane < 4; lane++) {
      const weight = influence.jointWeights[lane] ?? 0;
      if (weight === 0) continue;
      const path = target.jointPaths[influence.jointIndices[lane]!]!;
      const joint = skeleton.jointPaths.indexOf(path);
      const ibm = skeleton.inverseBindMatrices.slice(joint * 16, joint * 16 + 16);
      const w = world(path);
      const bind = [0, 1, 2].map(
        (r) => ibm[r]! * p[0]! + ibm[4 + r]! * p[1]! + ibm[8 + r]! * p[2]! + ibm[12 + r]!,
      );
      for (let r = 0; r < 3; r++)
        sum[r]! +=
          weight * (w[r]! * bind[0]! + w[4 + r]! * bind[1]! + w[8 + r]! * bind[2]! + w[12 + r]!);
    }
    out.push(...sum);
  });
  return out;
}

describe('pruneFbxSkinJoints', () => {
  it('keeps only weighted joints in skeleton order and skins every vertex identically', () => {
    const doc = character();
    const pruned = pruneFbxSkinJoints(doc);
    const skeleton = pruned.skeletons[0]!;
    // A weights J28 J25 J20 J17 J12 J9 J4 J0 (reversed list); B weights J30 J35 J39.
    expect(skeleton.jointPaths).toEqual(
      [0, 4, 9, 12, 17, 20, 25, 28, 30, 35, 39].map((j) => `Root/J${j}`),
    );
    expect(skeleton.jointCount).toBe(11);
    expect(skeleton.inverseBindMatrices).toEqual(
      [0, 4, 9, 12, 17, 20, 25, 28, 30, 35, 39].flatMap((j) =>
        doc.skeletons[0]!.inverseBindMatrices.slice(j * 16, j * 16 + 16),
      ),
    );
    const next = random(3);
    const worlds = new Map(doc.skeletons[0]!.jointPaths.map((path) => [path, affine(next)]));
    const world = (path: string) => worlds.get(path)!;
    for (const index of [0, 1]) {
      const target = pruned.skins[index]!;
      expect(target.jointPaths).toEqual(skeleton.jointPaths);
      for (const influence of target.influences)
        for (const joint of influence.jointIndices) expect(joint).toBeLessThan(11);
      expect(skinned(pruned, index, world)).toEqual(skinned(doc, index, world));
    }
  });

  it('publishes skin indices into the compacted skeleton through the importer pods', () => {
    const pruned = pruneFbxSkinJoints(character());
    const skeletonPod = parseSkeleton(pruned);
    const skinPod = parseSkin(pruned);
    expect(skinPod.jointPaths).toEqual(skeletonPod.jointPaths);
    for (const influence of skinPod.influences)
      for (const joint of influence.jointIndices)
        expect(joint).toBeLessThan(skeletonPod.jointCount);
  });

  it('leaves a skin as authored when every joint is weighted or a path is missing', () => {
    const doc = character();
    const all = {
      skeletons: [{ ...doc.skeletons[0]!, jointCount: 2, jointPaths: ['A', 'B'] }],
      skins: [
        {
          meshSourceIndex: 0,
          jointPaths: ['B', 'A'],
          vertexCount: 1,
          influences: [{ jointIndices: [0, 1], jointWeights: [0.5, 0.5] }],
        },
      ],
    };
    expect(pruneFbxSkinJoints(all)).toBe(all);
    const missing = { ...doc, skins: [{ ...doc.skins[0]!, jointPaths: ['Elsewhere'] }] };
    expect(pruneFbxSkinJoints(missing)).toBe(missing);
    const unskinned = { skeletons: doc.skeletons };
    expect(pruneFbxSkinJoints(unskinned)).toBe(unskinned);
  });
});
