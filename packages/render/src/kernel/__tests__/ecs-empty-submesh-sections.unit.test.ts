import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createMeshBuilder } from '@forgeax/engine-geometry';
import {
  type KernelSceneSource,
  type KernelStandardMeshInput,
  KernelStandardSceneRenderer,
} from '@forgeax/engine-render-kernel';
import { GlobalTransform, Transform } from '@forgeax/engine-scene';
import { ok } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { EcsAssetBridge as EcsAssetSync } from '../../bridge/asset-bridge';
import { Materials, MeshFilter, MeshRenderer } from '../../index';

function buildMeshWithEmptyReservedSections() {
  return createMeshBuilder({
    materialSlots: [{ slotName: 'slot0' }, { slotName: 'slot1' }, { slotName: 'slot2' }],
    sections: [
      { materialSlot: 0 }, // reserved empty section before geometry
      {
        materialSlot: 1,
        attributes: {
          position: Float32Array.from([0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0]),
          normal: Float32Array.from([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]),
          color: Float32Array.from([1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1]),
        },
        indices: Uint16Array.from([0, 1, 2, 0, 2, 3]),
      },
      { materialSlot: 2 }, // reserved empty section after geometry
    ],
  })
    .build()
    .unwrap();
}

describe('empty reserved submesh sections', () => {
  it('EcsAssetSync sets vertexCount=0 on indexed submeshes so empty sections never draw unindexed', () => {
    const assets = new AssetRegistry();
    const world = new World({ assets });
    for (const c of [Transform, GlobalTransform, MeshFilter, MeshRenderer]) {
      world.components.register(c);
    }
    const meshHandle = assets.createOwned(buildMeshWithEmptyReservedSections()).unwrap();
    const mat0 = assets.create(Materials.standard({ baseColor: [1, 1, 1, 1] })).unwrap();
    const mat1 = assets.create(Materials.standard({ baseColor: [0.5, 0.5, 0.5, 1] })).unwrap();
    const mat2 = assets.create(Materials.standard({ baseColor: [0, 1, 0, 1] })).unwrap();

    world
      .spawn(
        { component: Transform, data: {} },
        { component: GlobalTransform, data: {} },
        { component: MeshFilter, data: { assetHandle: meshHandle } },
        { component: MeshRenderer, data: { materials: [mat0, mat1, mat2] } },
      )
      .unwrap();

    const captured: KernelStandardMeshInput[] = [];
    const fakeSource = {
      namespace: 'empty-submesh-test',
      supportsScene4Bgl: true,
      supportsSplitVertexStreams: true,
      ensureMesh: (input: KernelStandardMeshInput) => {
        captured.push(input);
        return ok(1 as never);
      },
      removeMesh: () => {},
    } as unknown as KernelSceneSource;

    const sync = new EcsAssetSync(fakeSource);
    sync.ensureMesh(world, meshHandle);

    expect(captured).toHaveLength(1);
    const submeshes = captured[0]?.submeshes;
    expect(submeshes).toBeDefined();
    expect(submeshes).toHaveLength(3);
    expect(submeshes?.[0]).toMatchObject({ firstIndex: 0, indexCount: 0, vertexCount: 0 });
    expect(submeshes?.[1]).toMatchObject({ firstIndex: 0, indexCount: 6, vertexCount: 0 });
    expect(submeshes?.[2]).toMatchObject({ firstIndex: 6, indexCount: 0, vertexCount: 0 });
  });

  it('KernelStandardSceneRenderer never falls back vertexCount on empty indexed submeshes', () => {
    const createdSubmeshes: Array<readonly { indexCount: number; vertexCount: number }[]> = [];
    const updatedSubmeshes: Array<readonly { indexCount: number; vertexCount: number }[]> = [];

    const fakeAssets = {
      createMesh: (desc: {
        readonly submeshes?: readonly { indexCount: number; vertexCount: number }[];
      }) => {
        createdSubmeshes.push(desc.submeshes ?? []);
        return ok(1);
      },
      updateMeshSubmeshes: (
        _id: number,
        subs: readonly { indexCount: number; vertexCount: number }[],
      ) => {
        updatedSubmeshes.push(subs);
        return ok(undefined);
      },
      destroyMesh: () => ok(undefined),
    };

    const renderer = Object.create(KernelStandardSceneRenderer.prototype) as InstanceType<
      typeof KernelStandardSceneRenderer
    > & {
      assets: unknown;
      meshes: Map<unknown, unknown>;
      meshesById: Map<unknown, unknown>;
      slotSubs: Record<string, unknown>;
      recovery: { saveMesh: () => void };
      passes: { markShadowContentDirty: () => void };
      resolveSplitMeshVertexData: () => undefined;
      resolveMeshLayoutId: () => number;
    };
    renderer.assets = fakeAssets;
    renderer.meshes = new Map();
    renderer.meshesById = new Map();
    renderer.slotSubs = {};
    renderer.recovery = { saveMesh: () => {} };
    renderer.passes = { markShadowContentDirty: () => {} };
    renderer.resolveSplitMeshVertexData = () => undefined;
    renderer.resolveMeshLayoutId = () => 1;

    const vertices = new Float32Array(4 * 12);
    const indices = new Uint16Array([0, 1, 2, 0, 2, 3]);

    renderer
      .ensureMesh({
        key: 'empty-section-mesh',
        vertices,
        indices,
        submeshes: [
          { firstIndex: 0, indexCount: 0, baseVertex: 0 },
          { firstIndex: 0, indexCount: 6, baseVertex: 0 },
          { firstIndex: 6, indexCount: 0, baseVertex: 0 },
        ],
      })
      .unwrap();

    expect(createdSubmeshes).toHaveLength(1);
    expect(createdSubmeshes[0]).toEqual([
      expect.objectContaining({ indexCount: 0, vertexCount: 0 }),
      expect.objectContaining({ indexCount: 6, vertexCount: 0 }),
      expect.objectContaining({ indexCount: 0, vertexCount: 0 }),
    ]);

    renderer
      .updateMeshSubmeshes('empty-section-mesh', [
        { firstIndex: 0, indexCount: 0, baseVertex: 0 },
        { firstIndex: 0, indexCount: 3, baseVertex: 0 },
      ])
      .unwrap();

    expect(updatedSubmeshes).toHaveLength(1);
    expect(updatedSubmeshes[0]).toEqual([
      expect.objectContaining({ indexCount: 0, vertexCount: 0 }),
      expect.objectContaining({ indexCount: 3, vertexCount: 0 }),
    ]);
  });
});
