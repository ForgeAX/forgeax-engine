import { describe, expect, it } from 'vitest';
import { compactJointRows, compactSkinJoints, remapSkinJoints } from '../compact-skin-joints';
import { skinVertexPosition } from '../plugin';

/** Deterministic generator (mulberry32). */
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

/** 220 joints, 50 of them weighted; zero-weight lanes name unweighted joints on purpose. */
function fixture(vertices: number) {
  const next = random(7);
  const jointCount = 220;
  const weighted = Array.from({ length: 50 }, (_, k) => k * 4 + 3);
  const unweighted = Array.from({ length: jointCount }, (_, j) => j).filter(
    (j) => !weighted.includes(j),
  );
  const positions = new Float32Array(vertices * 3).map(() => next() * 2 - 1);
  const joints = new Uint16Array(vertices * 4);
  const weights = new Float32Array(vertices * 4);
  for (let v = 0; v < vertices; v++) {
    const lanes = 1 + Math.floor(next() * 4);
    let sum = 0;
    for (let lane = 0; lane < 4; lane++) {
      if (lane < lanes) {
        joints[v * 4 + lane] = weighted[Math.floor(next() * weighted.length)] as number;
        weights[v * 4 + lane] = 0.1 + next();
        sum += weights[v * 4 + lane] as number;
      } else joints[v * 4 + lane] = unweighted[Math.floor(next() * unweighted.length)] as number;
    }
    for (let lane = 0; lane < lanes; lane++)
      weights[v * 4 + lane] = (weights[v * 4 + lane] as number) / sum;
  }
  const palette = new Float32Array(jointCount * 16);
  for (let j = 0; j < jointCount; j++) {
    for (let i = 0; i < 12; i++) palette[j * 16 + i] = next() * 2 - 1;
    palette[j * 16 + 12] = next() * 4 - 2;
    palette[j * 16 + 13] = next() * 4 - 2;
    palette[j * 16 + 14] = next() * 4 - 2;
    palette[j * 16 + 15] = 1;
  }
  return { jointCount, weighted, positions, joints, weights, palette };
}

describe('compactSkinJoints', () => {
  it('keeps the 50 weighted joints of 220 and skins every vertex exactly as before', () => {
    const f = fixture(4096);
    const compaction = compactSkinJoints(f.jointCount, [{ joints: f.joints, weights: f.weights }]);
    if (compaction === undefined) throw new Error('expected a compaction');
    expect([...compaction.kept]).toEqual(f.weighted);
    const joints = remapSkinJoints(f.joints, f.weights, compaction.remap);
    const palette = compactJointRows(f.palette, 16, compaction.kept);
    expect(palette.length).toBe(50 * 16);
    const before = new Float64Array(3);
    const after = new Float64Array(3);
    for (let v = 0; v < 4096; v++) {
      expect(skinVertexPosition(before, f.positions, f.joints, f.weights, f.palette, v)).toBe(true);
      expect(skinVertexPosition(after, f.positions, joints, f.weights, palette, v)).toBe(true);
      expect([...after]).toEqual([...before]);
    }
  });

  it('pools the weighted joints of every mesh bound to the skin', () => {
    const a = { joints: new Uint16Array([1, 0, 0, 0]), weights: new Float32Array([1, 0, 0, 0]) };
    const b = {
      joints: new Uint16Array([4, 2, 0, 0]),
      weights: new Float32Array([0.5, 0.5, 0, 0]),
    };
    const compaction = compactSkinJoints(6, [a, b]);
    expect([...(compaction?.kept ?? [])]).toEqual([1, 2, 4]);
    expect([...(compaction?.remap ?? [])]).toEqual([-1, 0, 1, -1, 2, -1]);
  });

  it('leaves a skin alone when every joint, no joint or an unknown joint carries weight', () => {
    const all = {
      joints: new Uint16Array([0, 1, 0, 0]),
      weights: new Float32Array([0.5, 0.5, 0, 0]),
    };
    expect(compactSkinJoints(2, [all])).toBeUndefined();
    const none = { joints: new Uint16Array([0, 1, 0, 0]), weights: new Float32Array(4) };
    expect(compactSkinJoints(2, [none])).toBeUndefined();
    const outside = {
      joints: new Uint16Array([7, 0, 0, 0]),
      weights: new Float32Array([1, 0, 0, 0]),
    };
    expect(compactSkinJoints(4, [outside])).toBeUndefined();
  });

  it('refuses to remap a weighted influence onto a dropped joint', () => {
    expect(() =>
      remapSkinJoints(new Uint16Array([3]), new Float32Array([1]), new Int32Array([0, -1, -1, -1])),
    ).toThrow(RangeError);
  });
});
