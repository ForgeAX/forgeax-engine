import { EcsChunkedFloat32Slab } from '@forgeax/engine-ecs/externalization';
import { KernelSceneObjects } from '@forgeax/engine-shader/kernel-frame';
import { describe, expect, it } from 'vitest';
import { ok } from '../errors.js';
import type { MaterialId, MeshId } from '../handles.js';
import { KernelAssetBridgeCore } from '../host-bridge/asset-bridge-core.js';
import {
  type BuiltStandardTopologyResult,
  type StandardTopologyMemoInput,
  StandardTopologyMemoizer,
} from '../pipeline/standard-topology-memo.js';

function baseMemoInput(
  deferredAo: StandardTopologyMemoInput['input']['deferredAo'],
): StandardTopologyMemoInput {
  return {
    input: {
      width: 640,
      height: 360,
      camera: {
        viewProj: new Float32Array(16),
        position: [0, 0, 0],
      },
      deferredAo,
    },
    width: 640,
    height: 360,
    materialsRevision: 1,
    unfoggedOpaqueCount: 0,
    hasForwardOnlyDeferredMat: false,
    hasFullDeferredContextYMat: false,
    hasDeferredGbufferMat: false,
    hasShadowLight: false,
    shadowUseStaticLayer: false,
    shadowAtlasWidth: 0,
    shadowAtlasHeight: 0,
    primaryShadowTileDim: 0,
    csmArrayLayers: 0,
    spotArrayLayers: 0,
    pointCubeArrayLayers: 0,
    directTargetOutput: false,
    hasExternalOutputTarget: false,
    outputColorFormats: ['rgba8unorm'],
    effectiveHasTransparent: false,
    hasContactShadow: false,
    effectiveOutputFormat: 'rgba8unorm',
    effectiveHeadless: true,
    effectiveHdrFormat: 'rgba16float',
    forwardScreenShadowFormat: undefined,
    forwardScreenShadowNeutral: undefined,
    forwardScreenRouteInput: undefined,
    hasDebugLines: false,
    hasUiOverlay: false,
    hasOpaqueDepthSnapshot: false,
    hasOpaqueColorSnapshot: false,
    hasPlanarReflectionInline: false,
    supportsCompute: true,
    supportsStorageTexture: true,
    supportsHzbOcclusion: true,
    supportsDepth32FloatStencil8: true,
    features: [],
  };
}

describe('render runtime hardening invariants', () => {
  it('StandardTopologyMemoizer treats spatialFilter/temporalFilter default as enabled and preserves useNormals === true', () => {
    const memo = new StandardTopologyMemoizer();
    let builds = 0;
    const compute = (): BuiltStandardTopologyResult => {
      builds += 1;
      return {
        topology: {} as BuiltStandardTopologyResult['topology'],
        topoKey: `k${builds}`,
        featureKey: '',
      };
    };

    // undefined spatialFilter & temporalFilter match explicit true, and undefined useNormals matches explicit false.
    memo.resolve(baseMemoInput({ enabled: true }), compute);
    expect(builds).toBe(1);
    memo.resolve(
      baseMemoInput({
        enabled: true,
        spatialFilter: true,
        temporalFilter: true,
        useNormals: false,
      }),
      compute,
    );
    expect(builds).toBe(1);

    // Explicit false for spatialFilter or temporalFilter MUST miss the memo cache.
    memo.resolve(baseMemoInput({ enabled: true, temporalFilter: false }), compute);
    expect(builds).toBe(2);
    memo.resolve(baseMemoInput({ enabled: true, spatialFilter: false }), compute);
    expect(builds).toBe(3);

    // Explicit true for useNormals MUST miss vs undefined/false (#6537 opt-in default).
    memo.resolve(baseMemoInput({ enabled: true }), compute);
    expect(builds).toBe(4);
    memo.resolve(baseMemoInput({ enabled: true, useNormals: true }), compute);
    expect(builds).toBe(5);
  });

  it('EcsChunkedFloat32Slab.copyInto copies alive slots and rejects dead or out-of-bounds writes', () => {
    const slab = new EcsChunkedFloat32Slab(4, 4);
    slab.ensureSlot(1);
    slab.view(1).set([10, 20, 30, 40]);

    const out = new Float32Array(6).fill(-1);
    expect(slab.copyInto(1, out, 1)).toBe(true);
    expect(Array.from(out)).toEqual([-1, 10, 20, 30, 40, -1]);

    // Dead slot returns false without clobbering out.
    expect(slab.copyInto(0, out, 0)).toBe(false);
    expect(out[0]).toBe(-1);

    // Out-of-bounds negative or overflowing dstOffset returns false without writing.
    expect(slab.copyInto(1, out, -1)).toBe(false);
    expect(slab.copyInto(1, out, 3)).toBe(false);
    expect(Array.from(out)).toEqual([-1, 10, 20, 30, 40, -1]);

    slab.free(1);
    expect(slab.copyInto(1, out, 0)).toBe(false);
  });

  it('KernelSceneObjects.getEntityIdForObjectId resolves live, removed, and cleared rows in O(1)', () => {
    const objects = new KernelSceneObjects();
    objects.begin();
    const row = objects.update(
      {
        entityId: 77,
        meshKey: 'm',
        materialKey: 'mat',
        worldMatrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
      },
      1 as MeshId,
      2 as MaterialId,
      { boundsMin: [0, 0, 0], boundsMax: [1, 1, 1] },
      1,
      2000,
      0,
      false,
    );
    expect(objects.getEntityIdForObjectId(row.objectId)).toBe(77);
    expect(objects.getEntityIdForObjectId(row.objectId + 999)).toBeUndefined();
    objects.remove(77);
    expect(objects.getEntityIdForObjectId(row.objectId)).toBeUndefined();
  });

  it('KernelAssetBridgeCore drops observer mesh records for non-resident and removed handles', () => {
    const changesQueue: {
      readonly stableKind: 'mesh';
      readonly handle: number;
      readonly revision: number;
      readonly removed: boolean;
      readonly fields: readonly string[];
      readonly ranges: readonly [];
    }[] = [];
    const reg = {
      observe: () => ({
        ok: true as const,
        value: {
          read: () => ({
            ok: true as const,
            value: {
              changes: [...changesQueue],
              accept: () => {
                changesQueue.length = 0;
              },
            },
          }),
          dispose: () => {},
        },
      }),
      revision: (h: number) => ({ ok: true as const, value: h === 10 ? 2 : 1 }),
      snapshot: () => ({ ok: false as const }),
    };
    const core = new KernelAssetBridgeCore(
      {
        supportsScene4Bgl: true,
        ensureMesh: () => ok(1 as MeshId),
        ensureMaterial: () => ok(1 as MaterialId),
        ensureTexture: () => ok(1 as never),
        ensureSampler: () => ok(1 as never),
      } as never,
      {
        selection: {} as never,
        packMeshVertices: () => ({ vertices: new Float32Array(0), skinned: false }),
        isSingleLayerMedium: () => false,
        readSingleLayerMediumModule: () => undefined,
        compileSingleLayerMedium: (_a, wgsl) => wgsl,
      },
    );
    const internals = core as unknown as {
      revs: { mesh: Map<number, number> };
      pendingMeshChanges: Map<number, unknown>;
      drainMeshObserver(r: unknown): void;
    };
    // Mark handle 10 as resident; handles 100..119 simulate cancelled streaming preloads (never uploaded).
    internals.revs.mesh.set(10, 1);
    for (let h = 100; h < 120; h++) {
      changesQueue.push({
        stableKind: 'mesh',
        handle: h,
        revision: 1,
        removed: false,
        fields: ['attributes'],
        ranges: [],
      });
    }
    changesQueue.push({
      stableKind: 'mesh',
      handle: 10,
      revision: 2,
      removed: false,
      fields: ['attributes'],
      ranges: [],
    });
    internals.drainMeshObserver(reg);
    expect(internals.pendingMeshChanges.size).toBe(1);
    expect(internals.pendingMeshChanges.has(10)).toBe(true);

    // Once handle 10 is removed, its pending record is cleared instead of lingering.
    changesQueue.push({
      stableKind: 'mesh',
      handle: 10,
      revision: 3,
      removed: true,
      fields: [],
      ranges: [],
    });
    internals.drainMeshObserver(reg);
    expect(internals.pendingMeshChanges.size).toBe(0);
    core.clear();
  });
});
