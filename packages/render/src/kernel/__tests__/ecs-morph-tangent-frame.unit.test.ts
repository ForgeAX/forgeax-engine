import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import {
  copyMeshAttribute,
  createMeshBuilder,
  decodeTangentFrame32,
  packMeshTangentFrame32,
} from '@forgeax/engine-geometry';
import {
  type BufferId,
  type KernelResourceKey,
  type KernelSceneSource,
  MORPH_CHANNEL_NORMAL,
  MORPH_CHANNEL_POSITION,
  MORPH_CHANNEL_TANGENT,
  type MorphGeometryKernelFeatureHandle,
  type MorphGeometrySourceDesc,
} from '@forgeax/engine-render-kernel';
import { MorphWeights } from '@forgeax/engine-scene';
import { type AssetHandle, type MeshAsset, ok } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { MeshFilter } from '../../components/mesh-filter';
import { MeshRenderer } from '../../components/mesh-renderer';
import type { EcsAssetSync } from '../ecs-asset-sync';
import { EcsMorphSync } from '../ecs-morph-sync';

function buildTangentFrameMorphedMesh(options: {
  readonly unpackedStorage?: boolean;
  readonly threeCompTangentDelta?: boolean;
  readonly withColor?: boolean;
  readonly withExtraUvs?: boolean;
  readonly withPackedSkinning?: boolean;
}): MeshAsset {
  const baseBuilder = createMeshBuilder({
    attributes: {
      position: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
      normal: new Float32Array([0, 0, 1, 0, 1, 0, 1, 0, 0]),
      uv: new Float32Array([0, 0, 1, 0, 0, 1]),
      tangent: new Float32Array([1, 0, 0, 1, 1, 0, 0, -1, 0, 1, 0, 1]),
      ...(options.withExtraUvs
        ? {
            uv1: new Float32Array([0.1, 0.2, 0.3, 0.4, 0.5, 0.6]),
            uv2: new Float32Array([0.2, 0.3, 0.4, 0.5, 0.6, 0.7]),
            uv3: new Float32Array([0.3, 0.4, 0.5, 0.6, 0.7, 0.8]),
            uv4: new Float32Array([0.4, 0.5, 0.6, 0.7, 0.8, 0.9]),
            uv5: new Float32Array([0.5, 0.6, 0.7, 0.8, 0.9, 1.0]),
            uv6: new Float32Array([0.6, 0.7, 0.8, 0.9, 1.0, 0.1]),
            uv7: new Float32Array([0.7, 0.8, 0.9, 1.0, 0.1, 0.2]),
          }
        : {}),
      ...(options.withColor
        ? {
            color: new Float32Array([0.2, 0.4, 0.6, 0.5, 0.8, 0.7, 0.6, 1, 0.1, 0.2, 0.3, 0.25]),
          }
        : {}),
      ...(options.withPackedSkinning
        ? {
            skinIndex: new Uint16Array([0, 1, 0, 0, 1, 2, 0, 0, 2, 0, 0, 0]),
            skinWeight: new Uint8Array([255, 0, 0, 0, 128, 127, 0, 0, 255, 0, 0, 0]),
          }
        : {}),
    },
    indices: new Uint16Array([0, 1, 2]),
  });
  const built = baseBuilder.build().unwrap();
  const packed = packMeshTangentFrame32(built).unwrap();
  const tangentDelta = options.threeCompTangentDelta
    ? new Float32Array([0, 0.4, 0, -0.2, 0, 0.6, 0.2, -0.4, 0])
    : new Float32Array([0, 0.4, 0, 0, -0.2, 0, 0.6, 0, 0.2, -0.4, 0, 0]);
  const meshWithMorphs: MeshAsset = {
    ...packed,
    morphTargets: [
      {
        position: new Float32Array([0.2, 0, 0, 0, 0.4, 0, 0, 0, 0.6]),
        normal: new Float32Array([0.4, 0, -0.2, 0.2, -0.4, 0, -0.2, 0.2, 0]),
        tangent: tangentDelta,
      },
    ],
  };
  if (!options.unpackedStorage) return meshWithMorphs;
  // Unpacked storage variant with explicit tangentFrame Uint32Array channel
  const tf = copyMeshAttribute(packed, 'tangentFrame') as Uint32Array;
  return {
    ...meshWithMorphs,
    attributeStorage: undefined,
    attributes: {
      position: copyMeshAttribute(packed, 'position') as Float32Array,
      tangentFrame: tf,
      uv: copyMeshAttribute(packed, 'uv') as Float32Array,
      ...(options.withExtraUvs
        ? {
            uv1: copyMeshAttribute(packed, 'uv1') as Float32Array,
            uv2: copyMeshAttribute(packed, 'uv2') as Float32Array,
            uv3: copyMeshAttribute(packed, 'uv3') as Float32Array,
            uv4: copyMeshAttribute(packed, 'uv4') as Float32Array,
            uv5: copyMeshAttribute(packed, 'uv5') as Float32Array,
            uv6: copyMeshAttribute(packed, 'uv6') as Float32Array,
            uv7: copyMeshAttribute(packed, 'uv7') as Float32Array,
          }
        : {}),
      ...(options.withColor ? { color: copyMeshAttribute(packed, 'color') as Float32Array } : {}),
      ...(options.withPackedSkinning
        ? {
            skinIndex: copyMeshAttribute(packed, 'skinIndex') as Uint16Array,
            skinWeight: new Uint8Array([255, 0, 0, 0, 128, 127, 0, 0, 255, 0, 0, 0]),
          }
        : {}),
    },
  };
}

function setupMorphWorld(mesh: MeshAsset, weights: number[], bypassRegistryValidation = false) {
  let world: World;
  let meshHandle: AssetHandle;
  if (bypassRegistryValidation) {
    const stubAssets = {
      validate: () => ok(undefined),
      retain: () => ok(undefined),
      release: () => ok(undefined),
      revision: () => ok(1),
      snapshot: () => ({
        ok: true as const,
        value: {
          read: () => ({ ok: true as const, value: mesh }),
          dispose() {},
        },
      }),
    };
    world = new World();
    Object.defineProperty(world, 'assets', { value: stubAssets });
    meshHandle = 1 as AssetHandle;
  } else {
    const assets = new AssetRegistry();
    world = new World({ assets });
    meshHandle = assets.create(mesh).unwrap();
  }
  for (const c of [MorphWeights, MeshFilter, MeshRenderer]) {
    world.components.register(c);
  }
  const entity = world
    .spawn(
      { component: MeshFilter, data: { assetHandle: meshHandle } },
      { component: MeshRenderer, data: { materials: [] } },
      { component: MorphWeights, data: { weights: new Float32Array(weights) } },
    )
    .unwrap();
  const syntheticMeshes = new Map<KernelResourceKey, MeshAsset>();
  const assetSync = {
    replaceSyntheticMesh(key: KernelResourceKey, asset: MeshAsset) {
      syntheticMeshes.set(key, asset);
      return true;
    },
    removeSyntheticMesh(key: KernelResourceKey) {
      syntheticMeshes.delete(key);
    },
  } as unknown as EcsAssetSync;
  const source = {
    setMeshExternalVertexBuffer() {},
    setMeshBounds() {},
  } as unknown as KernelSceneSource;
  return { world, entity, syntheticMeshes, assetSync, source };
}

describe('EcsMorphSync tangentFrame CPU unpack, uv1..uv7 preservation, and tangent morph channels', () => {
  it.each([
    {
      label: 'interleaved tangentFrame + canonical 4-component tangent delta',
      unpackedStorage: false,
      threeComp: false,
    },
    {
      label: 'unpacked tangentFrame + 3-component glTF tangent delta',
      unpackedStorage: true,
      threeComp: true,
    },
  ])('unpacks tangentFrame in CPU morph fallback and preserves uv1..uv7, color, and normalized skinWeight ($label)', ({
    unpackedStorage,
    threeComp,
  }) => {
    const baseMesh = buildTangentFrameMorphedMesh({
      unpackedStorage,
      threeCompTangentDelta: threeComp,
      withColor: true,
      withExtraUvs: true,
      withPackedSkinning: true,
    });
    expect(baseMesh.attributes.tangentFrame).toBeDefined();
    expect(baseMesh.attributes.normal).toBeUndefined();
    expect(baseMesh.attributes.tangent).toBeUndefined();

    // Decode expected rest normal/tangent directly from the mesh's packed tangentFrame words
    const frames = copyMeshAttribute(baseMesh, 'tangentFrame') as Uint32Array;
    const rest0 = new Float32Array(7);
    const rest1 = new Float32Array(7);
    const rest2 = new Float32Array(7);
    decodeTangentFrame32(frames[0] as number, rest0);
    decodeTangentFrame32(frames[1] as number, rest1);
    decodeTangentFrame32(frames[2] as number, rest2);

    const t = setupMorphWorld(baseMesh, [0.5], threeComp);
    const sync = new EcsMorphSync();
    const changed = sync.sync(t.world, t.source, t.assetSync);
    expect(changed?.has(t.entity)).toBe(true);

    const morphed = t.syntheticMeshes.get(`ecs.morph:${Number(t.entity)}`);
    expect(morphed).toBeDefined();
    // Stale packed tangentFrame must not remain on the CPU-morphed asset
    expect(morphed?.attributes.tangentFrame).toBeUndefined();

    // Position morphed
    const pos = morphed?.attributes.position as Float32Array;
    expect(pos[0]).toBeCloseTo(0.1, 5);
    expect(pos[4]).toBeCloseTo(0.2, 5);
    expect(pos[8]).toBeCloseTo(0.3, 5);

    // Normal unpacked from tangentFrame + morphed
    const norm = morphed?.attributes.normal as Float32Array;
    expect(norm).toBeInstanceOf(Float32Array);
    expect(norm[0]).toBeCloseTo((rest0[0] as number) + 0.5 * 0.4, 5);
    expect(norm[2]).toBeCloseTo((rest0[2] as number) - 0.5 * 0.2, 5);
    expect(norm[3]).toBeCloseTo((rest1[0] as number) + 0.5 * 0.2, 5);
    expect(norm[4]).toBeCloseTo((rest1[1] as number) - 0.5 * 0.4, 5);

    // Tangent unpacked from tangentFrame + morphed (xyz only, w handedness preserved!)
    const tan = morphed?.attributes.tangent as Float32Array;
    expect(tan).toBeInstanceOf(Float32Array);
    expect(tan[0]).toBeCloseTo(rest0[3] as number, 5);
    expect(tan[1]).toBeCloseTo((rest0[4] as number) + 0.5 * 0.4, 5);
    expect(tan[3]).toBe(1);
    expect(tan[4]).toBeCloseTo((rest1[3] as number) - 0.5 * 0.2, 5);
    expect(tan[6]).toBeCloseTo((rest1[5] as number) + 0.5 * 0.6, 5);
    expect(tan[7]).toBe(-1); // handedness -1 preserved!
    expect(tan[8]).toBeCloseTo((rest2[3] as number) + 0.5 * 0.2, 5);
    expect(tan[9]).toBeCloseTo((rest2[4] as number) - 0.5 * 0.4, 5);
    expect(tan[11]).toBe(1);

    // All UV sets uv..uv7 preserved
    expect(Array.from((morphed?.attributes.uv as Float32Array) ?? [])).toEqual([0, 0, 1, 0, 0, 1]);
    for (const [idx, key] of (
      ['uv1', 'uv2', 'uv3', 'uv4', 'uv5', 'uv6', 'uv7'] as const
    ).entries()) {
      const uv = morphed?.attributes[key] as Float32Array | undefined;
      expect(uv).toBeInstanceOf(Float32Array);
      expect(uv?.[0]).toBeCloseTo((idx + 1) * 0.1, 5);
    }

    // Vertex color preserved alongside unpacked & morphed normal/tangent
    const col = morphed?.attributes.color as Float32Array;
    expect(col[0]).toBeCloseTo(0.2, 5);
    expect(col[3]).toBeCloseTo(0.5, 5);

    // Normalized Uint8 skinWeight decoded cleanly to [0, 1] floats
    const sw = morphed?.attributes.skinWeight as Float32Array;
    expect(sw[0]).toBeCloseTo(1, 5);
    expect(sw[4]).toBeCloseTo(128 / 255, 5);
    expect(sw[5]).toBeCloseTo(127 / 255, 5);
  });

  it('includes tangent channel in GPU MorphGeometrySourceDesc for tangentFrame meshes and guards legacy color-packed words 8..11', () => {
    const capturedDescs: MorphGeometrySourceDesc[] = [];
    const mockFeature = {
      resolveEntity(
        _entityKey: number,
        _sourceKey: string,
        getSourceDesc: () => MorphGeometrySourceDesc | undefined,
      ) {
        const desc = getSourceDesc();
        if (desc !== undefined) capturedDescs.push(desc);
        return {
          outputBuffer: 1 as BufferId,
          boundsMin: [0, 0, 0] as const,
          boundsMax: [1, 1, 1] as const,
          dirty: true,
          boundsChanged: true,
          usedCompute: true,
        };
      },
      removeEntity() {},
      advanceEpoch() {},
    } as unknown as MorphGeometryKernelFeatureHandle;

    // 1. Packed tangentFrame without vertex colors -> GPU morph enables position, normal, AND tangent!
    const meshNoCol = buildTangentFrameMorphedMesh({
      unpackedStorage: false,
      threeCompTangentDelta: false,
      withColor: false,
    });
    const t1 = setupMorphWorld(meshNoCol, [0.5]);
    const sync1 = new EcsMorphSync();
    sync1.setMorphFeature(mockFeature);
    sync1.sync(t1.world, t1.source, t1.assetSync);
    expect(capturedDescs).toHaveLength(1);
    expect(capturedDescs[0]?.channels.map((c) => c.bit)).toEqual([
      MORPH_CHANNEL_POSITION,
      MORPH_CHANNEL_NORMAL,
      MORPH_CHANNEL_TANGENT,
    ]);
    // Base vertices unpacked tangent.w handedness (-1 on vertex 1)
    expect(capturedDescs[0]?.baseVertices[11]).toBe(1);
    expect(capturedDescs[0]?.baseVertices[12 + 11]).toBe(-1);

    // 2. Mesh with vertex colors currently packed into words 8..11 (w = 3 + alpha > 1.5)
    //    must not corrupt color words 8..11 with tangent morphs on the GPU compute path.
    const meshWithCol = buildTangentFrameMorphedMesh({
      unpackedStorage: false,
      threeCompTangentDelta: false,
      withColor: true,
    });
    const t2 = setupMorphWorld(meshWithCol, [0.5]);
    const sync2 = new EcsMorphSync();
    sync2.setMorphFeature(mockFeature);
    sync2.sync(t2.world, t2.source, t2.assetSync);
    expect(capturedDescs).toHaveLength(2);
    expect(capturedDescs[1]?.channels.map((c) => c.bit)).toEqual([
      MORPH_CHANNEL_POSITION,
      MORPH_CHANNEL_NORMAL,
    ]);
  });
});
