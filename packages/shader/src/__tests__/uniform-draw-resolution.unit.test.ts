import { expect, it } from 'vitest';
import type { MeshId } from '../kernel-frame/kernel-primitives.js';
import { kernelMat4Multiply } from '../kernel-frame/math.js';
import {
  collectUniformFallbackDraws,
  type FallbackMaterialRecordLike,
  type FallbackMeshRecordLike,
  resolveUniformFallbackDraw,
} from '../kernel-frame/standard-fallback-uniforms.js';
import type { KernelStandardRenderObjectInput } from '../kernel-frame/types.js';

const mesh: FallbackMeshRecordLike = {
  meshId: 10 as MeshId,
  skinned: true,
  isUint32Index: false,
  submeshes: [0, 1].map((i) => ({
    indexCount: 3,
    vertexCount: 3,
    firstIndex: 3 * i,
    firstVertex: 3 * i,
    baseVertex: 0,
  })),
};
const mat: FallbackMaterialRecordLike = {
  input: {
    key: 'paint',
    baseColor: [1, 1, 1, 1],
    specularAa: false,
    clearcoat: 0.4,
    bumpTextureKey: 'map',
    iridescenceThicknessMax: 400,
    anisotropyStrength: 0.7,
    depthBias: -1,
  },
  transparent: false,
  masked: false,
  unlit: false,
  baseColor: [1, 1, 1, 1],
  emissive: [0, 0, 0],
  roughness: 0.5,
  metallic: 1,
  baseColorTexId: undefined,
};
const row: KernelStandardRenderObjectInput = {
  entityId: 7,
  meshKey: 'body',
  materialKey: 'paint',
  skinKey: 'rig',
  skinAffinePoint: true,
  submeshIndex: 1,
  worldMatrix: new Float32Array(16),
  renderOrder: 3.8,
  tint: [1, 0, 0, 1],
};

it('resolves a scoped edit and a batch to the same draw and keeps live skin ownership', () => {
  const palette = { matrices: new Float32Array(64), linearJointCount: 4 };
  const palettes = new Map([['actor/rig', palette]]);
  const draw = resolveUniformFallbackDraw(row, mesh, mat, true, palettes, 'actor/rig');
  const batch = collectUniformFallbackDraws(
    [{ ...row, skinKey: 'actor/rig' }],
    new Map([['body', mesh]]),
    new Map([['paint', mat]]),
    true,
    palettes,
  );
  expect(batch).toStrictEqual({ hasTransparent: false, skinnedCount: 1, fallbackDraws: [draw] });
  expect(draw).toMatchObject({
    firstIndex: 3,
    entityOrder: 3,
    doubleSided: true,
    cullMode: 'none',
    specularAa: false,
    anisotropy: 0.7,
    iridescenceThicknessMax: 400,
    clearcoat: 0.4,
    depthBias: -1,
    hasBumpMap: true,
    skinned: true,
    skinInLocalSpace: true,
    tint: [1, 0, 0, 1],
  });
  expect(draw?.worldMatrix).toBe(row.worldMatrix);
  expect(draw?.skinPalette).toBe(palette);
  expect(draw?.skinJoints).toBe(palette.matrices);
  palette.linearJointCount = 0;
  expect(draw?.skinPalette?.linearJointCount).toBe(0);
  const fresh = resolveUniformFallbackDraw(
    { ...row, submeshIndex: 7 },
    { ...mesh, skinned: false },
    { ...mat, input: { key: 'plain', baseColor: mat.baseColor } },
    false,
    palettes,
  );
  expect(fresh?.firstIndex).toBe(0);
  expect(fresh?.clearcoat).toBeUndefined();
  expect(fresh?.skinPalette).toBeUndefined();
  expect(fresh?.hasBumpMap).toBeUndefined();
  expect(fresh?.doubleSided).toBe(false);
  expect(draw?.clearcoat).toBe(0.4);
});

it('skips hidden, missing and empty geometry and preserves the batch transparency signal', () => {
  const empty = { ...mesh, submeshes: [] };
  expect(resolveUniformFallbackDraw({ ...row, visible: false }, mesh, mat, false)).toBeUndefined();
  expect(resolveUniformFallbackDraw(row, mesh, undefined, false)).toBeUndefined();
  expect(resolveUniformFallbackDraw(row, undefined, mat, false)).toBeUndefined();
  expect(resolveUniformFallbackDraw(row, empty, mat, false)).toBeUndefined();
  expect(
    collectUniformFallbackDraws(
      [row],
      new Map([['body', empty]]),
      new Map([['paint', { ...mat, transparent: true }]]),
    ),
  ).toEqual({
    fallbackDraws: [],
    skinnedCount: 0,
    hasTransparent: true,
  });
});

it('multiplies overlapping column-major inputs without overwriting unread elements', () => {
  const original = Float32Array.from({ length: 24 }, (_, i) => (i - 7) * 0.125);
  const expected = Float32Array.from({ length: 16 }, (_, i) => {
    let value = 0;
    for (let k = 0; k < 4; k++)
      value +=
        (original[4 * k + (i % 4)] as number) * (original[8 + 4 * Math.floor(i / 4) + k] as number);
    return value;
  });
  for (const start of [0, 4, 8]) {
    const source = original.slice();
    const out = source.subarray(start, start + 16);
    expect(kernelMat4Multiply(source.subarray(0, 16), source.subarray(8), out)).toBe(out);
    expect(out).toEqual(expected);
  }
});
