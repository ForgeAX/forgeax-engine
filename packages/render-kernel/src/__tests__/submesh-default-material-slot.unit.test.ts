import type { AssetHandle } from '@forgeax/engine-types';
import { describe, expect, it, vi } from 'vitest';
import {
  type BridgeSubmeshMaterialResolveParams,
  buildVelocityDrawsFromGlobalSlabs,
  isLegacyFiveSlotMaterialInput,
  isNonOpaqueVelocityMaterial,
  resolveBridgeSubmeshMaterials,
  resolveOpaqueVelocitySubmeshRanges,
} from '../index.js';
import { shouldSynthesizeWaveETier1 } from '../material-input-primitives.js';

describe('resolveBridgeSubmeshMaterials default material slot indexing', () => {
  it('indexes mesh default materials by submesh materialSlotIndex rather than submesh index', () => {
    const slot0Mat = 40 as AssetHandle;
    const slot1Mat = 80 as AssetHandle;
    const ensured: AssetHandle[] = [];

    const assetBridge = {
      ensureMesh: vi.fn(),
      getMeshSubmeshMeta: () => [
        { firstIndex: 0, indexCount: 6, materialSlotIndex: 1 },
        { firstIndex: 6, indexCount: 6, materialSlotIndex: 0 },
        { firstIndex: 12, indexCount: 6, materialSlotIndex: 1 },
        { firstIndex: 18, indexCount: 6, materialSlotIndex: 0 },
      ],
      getMeshDefaultMaterials: () => [slot0Mat, slot1Mat],
      ensureMaterial: (_world: unknown, h: AssetHandle) => {
        ensured.push(h);
      },
      isLightFunctionMaterial: () => false,
      getMaterialSlotFailure: () => undefined,
      isMissingMaterialAsset: () => false,
      ensureMeshCompatibleMaterial: (rawKey: number) => rawKey,
    } as unknown as BridgeSubmeshMaterialResolveParams<unknown>['assetBridge'];

    const res = resolveBridgeSubmeshMaterials({
      world: {},
      entityNum: 1,
      meshHandle: 95 as AssetHandle,
      meshKey: 95,
      renderMeshKey: 95,
      rawMats: [],
      preparing: false,
      isSkinned: false,
      isInterleavedDynamic: false,
      mirrored: false,
      forceVc: false,
      autoSyncAssets: true,
      assetBridge,
      kernelSource: undefined,
      slotDiagnostics: {
        shouldEmit: () => true,
        clearSlot: () => {},
      } as unknown as BridgeSubmeshMaterialResolveParams<unknown>['slotDiagnostics'],
      emitError: vi.fn(),
    });

    expect(res.rawMatKeys).toEqual([80, 40, 80, 40]);
    expect(res.matKeys).toEqual([80, 40, 80, 40]);
    expect(ensured).toEqual([slot1Mat, slot0Mat, slot1Mat, slot0Mat]);
  });

  it('only batches adjacent opaque velocity ranges with matching face culling', () => {
    const subs = [1, 0, 0, 2].map((materialSlotIndex, i) => ({
      firstElement: i * 6,
      elementCount: 6,
      materialSlot: materialSlotIndex,
      materialSlotIndex,
      indexCount: 6,
      indexed: true,
    }));
    const mat = (h: number) => ({ alphaMode: h === 3 ? 'mask' : 'opaque' });
    const cull = ['back', 'none', 'none', 'front'] as const;
    const ranges = resolveOpaqueVelocitySubmeshRanges(
      subs,
      [1, 2, 3],
      [],
      mat,
      () => false,
      undefined,
      (i) => cull[i],
    );
    expect(ranges).toEqual([
      { firstIndex: 0, indexCount: 6, cullMode: 'back' },
      { firstIndex: 6, indexCount: 12, cullMode: 'none' },
    ]);
    expect(
      resolveOpaqueVelocitySubmeshRanges(
        subs,
        [1, 2, 1],
        [],
        mat,
        () => false,
        undefined,
        () => 'front',
      ),
    ).toBeUndefined();
    expect(
      resolveOpaqueVelocitySubmeshRanges(
        subs,
        [1, 2, 1],
        [],
        mat,
        () => false,
        undefined,
        (i) => cull[i],
      ),
    ).toHaveLength(3);
  });

  it('keeps section identity through opaque filtering and adjacent unresolved cluster cuts', () => {
    const sections = [0, 1, 0].map((slot, i) => ({
      firstElement: i * 6,
      elementCount: 6,
      materialSlot: slot,
      materialSlotIndex: slot,
      indexCount: 6,
      indexed: true,
    }));
    const collect = (exclude: number) =>
      buildVelocityDrawsFromGlobalSlabs(
        [[1, { meshHandle: 7 }]],
        () => true,
        () => new Float32Array(16),
        () => undefined,
        (k) => k,
        () => ({ meshId: 7, vertexCount: 20, indexCount: 18, isUint32Index: true }),
        new Map(),
        undefined,
        undefined,
        undefined,
        undefined,
        {
          resolveOpaqueSubmeshRanges: () =>
            resolveOpaqueVelocitySubmeshRanges(
              sections,
              [11, 12],
              [],
              (id) => ({ id }),
              (mat) => mat.id === exclude,
              () => undefined,
            ),
        },
        (_, base) => ({
          count: 2,
          resolveDraw: (ordinal, section) => ({
            ...base,
            objectId: 100 + ordinal * 10 + section,
            cullMode: ordinal ? 'front' : 'back',
          }),
        }),
      );
    expect(collect(0).map((item) => item.objectId)).toEqual([100, 101, 102, 110, 111, 112]);
    expect(collect(12).map((item) => [item.objectId, item.firstIndex, item.cullMode])).toEqual([
      [100, 0, 'back'],
      [102, 12, 'back'],
      [110, 0, 'front'],
      [112, 12, 'front'],
    ]);
  });

  it('keeps both cluster section IDs and face culling when batching velocity draws', () => {
    const sections = [0, 0, 1, 2, 2].map((slot, i) => ({
      firstElement: i * 6,
      elementCount: 6,
      materialSlot: slot,
      materialSlotIndex: slot,
      indexCount: 6,
      indexed: true,
    }));
    const ranges = resolveOpaqueVelocitySubmeshRanges(
      sections,
      [1, 2, 3],
      [],
      () => ({ alphaMode: 'opaque' }),
      () => false,
      (i) => (i < 2 ? 31 : 45),
      (i) => (i < 3 ? 'back' : 'none'),
    );
    const draws = buildVelocityDrawsFromGlobalSlabs(
      [[1, { meshHandle: 7 }]],
      () => true,
      () => new Float32Array(16),
      () => undefined,
      (k) => k,
      () => ({ meshId: 7, vertexCount: 20, indexCount: 30, isUint32Index: true }),
      new Map(),
      undefined,
      undefined,
      undefined,
      () => 99,
      { getCullMode: () => 'front', resolveOpaqueSubmeshRanges: () => ranges },
    );
    expect(draws).toMatchObject([
      { firstIndex: 0, indexCount: 12, objectId: 31, cullMode: 'back' },
      { firstIndex: 12, indexCount: 6, objectId: 45, cullMode: 'back' },
      { firstIndex: 18, indexCount: 12, objectId: 45, cullMode: 'none' },
    ]);
  });

  it('excludes alpha-masked cutouts (while retaining alpha-hash for TAA) from unmasked velocity depth prepass', () => {
    expect(isNonOpaqueVelocityMaterial({ values: { roughness: 0.5 } })).toBe(false);
    expect(isNonOpaqueVelocityMaterial({ alphaMode: 'mask' })).toBe(true);
    expect(isNonOpaqueVelocityMaterial({ values: { alphaCutoff: 0.5 } })).toBe(true);
    expect(isNonOpaqueVelocityMaterial({ staticSwitches: { alphaClipping: true } })).toBe(true);
    expect(isNonOpaqueVelocityMaterial({ staticSwitches: { alphaHash: true } })).toBe(false);
    expect(isNonOpaqueVelocityMaterial({ values: { alphaHash: 1 } })).toBe(false);

    const idMat = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    const rec = { meshId: 7, vertexCount: 100, indexCount: 600, isUint32Index: true };

    const mixed = buildVelocityDrawsFromGlobalSlabs(
      [[1, { meshHandle: 95 }]],
      () => true,
      () => idMat,
      () => undefined,
      (k) => k,
      () => rec,
      new Map(),
      undefined,
      undefined,
      undefined,
      () => 42,
      {
        resolveOpaqueSubmeshRanges: () => [
          { firstIndex: 0, indexCount: 240 },
          { firstIndex: 360, indexCount: 240 },
        ],
      },
    );
    expect(mixed).toHaveLength(2);
    expect(mixed[0]).toMatchObject({ firstIndex: 0, indexCount: 240 });
    expect(mixed[1]).toMatchObject({ firstIndex: 360, indexCount: 240 });
    expect(mixed[0]?.objectId).toBeUndefined();

    const allMasked = buildVelocityDrawsFromGlobalSlabs(
      [[2, { meshHandle: 96 }]],
      () => true,
      () => idMat,
      () => undefined,
      (k) => k,
      () => rec,
      new Map(),
      undefined,
      undefined,
      undefined,
      undefined,
      { resolveOpaqueSubmeshRanges: () => [] },
    );
    expect(allMasked).toHaveLength(0);
  });
});

it('keeps the uploaded color stream and material vertex entry aligned on unlit submeshes', () => {
  const base = { key: 42, unlit: true } as const;
  // The bridge resolves mesh companions from the base material before injecting
  // the mesh color flag into the variant used for the draw.
  expect(isLegacyFiveSlotMaterialInput(42, base)).toBe(false);
  expect(shouldSynthesizeWaveETier1(true, true, { ...base, vertexColors: true })).toBe(true);
  const authored = { ...base, customShaderKey: 'authored' };
  expect(isLegacyFiveSlotMaterialInput(42, authored)).toBe(true);
  expect(shouldSynthesizeWaveETier1(true, true, { ...authored, vertexColors: true })).toBe(false);
  expect(isLegacyFiveSlotMaterialInput(0, undefined)).toBe(true);
});
