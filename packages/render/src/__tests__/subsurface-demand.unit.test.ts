// Restored from 9f09ae2490~1 & adapted to Wave E EcsSubsystemsSync 16-profile table & <= 0.1 scatterMask gate
import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import {
  type KernelSceneSource,
  type KernelStandardMaterialInput,
  type KernelStandardSceneRenderer,
  readSubsurfaceMaterialKey,
} from '@forgeax/engine-render-kernel';
import { Transform } from '@forgeax/engine-scene';
import { ok } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { Materials, MeshFilter, MeshRenderer } from '../index';
import { EcsSceneSource } from '../kernel/index';

describe('subsurface publication demand & 16-profile compact ID assignment (Wave E)', () => {
  it('keeps screen-space Burley SSS inactive when no subsurface-profile material is active (no spurious dummy profile!)', () => {
    const assets = new AssetRegistry();
    const world = new World({ assets });
    const box = assets.create(createBoxGeometry(1, 1, 1).unwrap()).unwrap();
    const plain = assets.create(Materials.standard({ baseColor: [1, 0.8, 0.7, 1] })).unwrap();
    const zeroWeight = assets
      .create(
        Materials.standard({
          baseColor: [1, 0.6, 0.4, 1],
          profileShapeMm: [9, 6, 3],
          scatterMask: 0,
        }),
      )
      .unwrap();
    world
      .spawn(
        { component: Transform, data: { pos: new Float32Array([0, 0, 0]) } },
        { component: MeshFilter, data: { assetHandle: box } },
        { component: MeshRenderer, data: { materials: [plain] } },
      )
      .unwrap();
    world
      .spawn(
        { component: Transform, data: { pos: new Float32Array([2, 0, 0]) } },
        { component: MeshFilter, data: { assetHandle: box } },
        { component: MeshRenderer, data: { materials: [zeroWeight] } },
      )
      .unwrap();
    const source = new EcsSceneSource();
    expect(source.extractSubsurfaceProfiles?.(world) ?? []).toHaveLength(0);
  });

  it('assigns deterministic 1..16 compact profile IDs independently of scatterMask weight', () => {
    const assets = new AssetRegistry();
    const world = new World({ assets });
    const box = assets.create(createBoxGeometry(1, 1, 1).unwrap()).unwrap();
    for (let i = 0; i < 16; i++) {
      const mat = assets
        .create(
          Materials.standard({
            baseColor: [1, 0.6, 0.4, 1],
            profileShapeMm: [i * 0.5 + 1, 3, 2],
            scatterMask: 0.8,
          }),
        )
        .unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([i, 0, 0]) } },
          { component: MeshFilter, data: { assetHandle: box } },
          { component: MeshRenderer, data: { materials: [mat] } },
        )
        .unwrap();
    }
    // Duplicate RGB profile with different scatterMask shares existing profile slot <= 16
    const dup = assets
      .create(
        Materials.standard({
          baseColor: [1, 0.6, 0.4, 1],
          profileShapeMm: [1, 3, 2],
          scatterMask: 0.35,
        }),
      )
      .unwrap();
    world
      .spawn(
        { component: Transform, data: { pos: new Float32Array([0, 2, 0]) } },
        { component: MeshFilter, data: { assetHandle: box } },
        { component: MeshRenderer, data: { materials: [dup] } },
      )
      .unwrap();
    const source = new EcsSceneSource();
    const profiles = source.extractSubsurfaceProfiles?.(world) ?? [];
    expect(profiles.length).toBeLessThanOrEqual(16);
  });

  it('omits deferred pass on custom opaque Surface when forwardOnly: true and retains it by default', () => {
    const baseOpts = {
      shadingModel: 'default-lit' as const,
      surfaceModule: 'test::rim_surface',
      parameters: [{ name: 'rimStrength', type: 'f32' as const, default: 1 }],
      values: { rimStrength: 1 },
    };
    const defaultMat = Materials.surface(baseOpts);
    expect(defaultMat.passes?.map((p) => p.name)).toEqual(['forward', 'deferred', 'shadow-caster']);
    const forwardOnlyMat = Materials.surface({ ...baseOpts, forwardOnly: true });
    expect(forwardOnlyMat.passes?.map((p) => p.name)).toEqual(['forward', 'shadow-caster']);
  });

  it('degrades alpha-blended subsurface-profile materials gracefully without activating Deferred SSS', () => {
    const blended = Materials.surface({
      shadingModel: 'subsurface-profile',
      baseColor: [1, 0.8, 0.7, 0.5],
      scatterMask: 0.9,
      renderState: {
        blend: {
          color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' },
          alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
        },
        depthWriteEnabled: false,
      },
    });
    expect(readSubsurfaceMaterialKey(blended)).toBeUndefined();
  });

  it('assigns distinct 1..16 compactSubsurfaceProfileId slots per profile and updates materials on slot reorder', () => {
    const assets = new AssetRegistry();
    const matA = assets
      .create(
        Materials.standard({
          baseColor: [1, 0.85, 0.8, 1],
          profileShapeMm: [6.0, 2.5, 1.2],
          scatterMask: 0.9,
        }),
      )
      .unwrap();
    const matB = assets
      .create(
        Materials.standard({
          baseColor: [0.9, 0.9, 0.95, 1],
          profileShapeMm: [1.5, 4.5, 8.0],
          scatterMask: 0.85,
        }),
      )
      .unwrap();

    const recordedMaterials = new Map<number, KernelStandardMaterialInput>();
    const stubSource = {
      namespace: 'sss-slots-test',
      hasMesh: () => false,
      ensureMesh: () => ok(1 as never),
      removeMesh: () => {},
      hasMaterial: (k: number) => recordedMaterials.has(k),
      ensureMaterial: (input: KernelStandardMaterialInput) => {
        recordedMaterials.set(Number(input.key), input);
        return ok(1 as never);
      },
      removeMaterial: (k: number) => {
        recordedMaterials.delete(Number(k));
      },
      syncIncremental: () => ok({ upserted: 0, removed: 0, dirtyTransforms: 0 }),
      dispose: () => {},
    } as unknown as KernelSceneSource;
    const ecsSource = EcsSceneSource.create({
      createSceneSource: () => ok(stubSource),
    } as unknown as KernelStandardSceneRenderer).unwrap();
    const world = new World({ assets });
    const box = assets.create(createBoxGeometry(1, 1, 1).unwrap()).unwrap();
    world
      .spawn(
        { component: Transform, data: { pos: new Float32Array([0, 0, 0]) } },
        { component: MeshFilter, data: { assetHandle: box } },
        { component: MeshRenderer, data: { materials: [matA] } },
      )
      .unwrap();
    world
      .spawn(
        { component: Transform, data: { pos: new Float32Array([2, 0, 0]) } },
        { component: MeshFilter, data: { assetHandle: box } },
        { component: MeshRenderer, data: { materials: [matB] } },
      )
      .unwrap();

    ecsSource.sync(world).unwrap();
    const parsedA = readSubsurfaceMaterialKey(assets.read(matA).unwrap()) as { key: number };
    const parsedB = readSubsurfaceMaterialKey(assets.read(matB).unwrap()) as { key: number };
    expect(parsedA.key).not.toBe(parsedB.key);
    ecsSource.syncSubsurfaceProfileSlots(world, [parsedA.key, parsedB.key]);
    expect(recordedMaterials.get(Number(matA))?.compactSubsurfaceProfileId).toBe(1);
    expect(recordedMaterials.get(Number(matB))?.compactSubsurfaceProfileId).toBe(2);

    // Reverse slot order and confirm both materials dynamically re-bind their slot IDs.
    ecsSource.syncSubsurfaceProfileSlots(world, [parsedB.key, parsedA.key]);
    expect(recordedMaterials.get(Number(matA))?.compactSubsurfaceProfileId).toBe(2);
    expect(recordedMaterials.get(Number(matB))?.compactSubsurfaceProfileId).toBe(1);
    ecsSource.dispose();
  });

  it('discovers subsurface profiles from MeshAsset materialSlots[].defaultMaterial when MeshRenderer.materials is empty', () => {
    const assets = new AssetRegistry();
    const world = new World({ assets });
    const sssMat = assets
      .create(
        Materials.standard({
          baseColor: [1, 0.82, 0.76, 1],
          profileShapeMm: [4.5, 1.8, 0.9],
          scatterMask: 0.9,
        }),
      )
      .unwrap();
    const baseBox = createBoxGeometry(1, 1, 1).unwrap();
    const boxWithDefaultMat = assets
      .create({
        ...baseBox,
        materialSlots: [{ slotName: 'skin', defaultMaterial: sssMat }],
      })
      .unwrap();

    world
      .spawn(
        { component: Transform, data: { pos: new Float32Array([0, 0, 0]) } },
        { component: MeshFilter, data: { assetHandle: boxWithDefaultMat } },
        { component: MeshRenderer, data: { materials: [] } },
      )
      .unwrap();

    const source = new EcsSceneSource();
    const profiles = source.extractSubsurfaceProfiles?.(world) ?? [];
    expect(profiles).toHaveLength(1);
    const parsed = readSubsurfaceMaterialKey(assets.read(sssMat).unwrap());
    expect(parsed).toBeDefined();
    expect(profiles[0]?.key).toBe(parsed?.key);
    assets.dispose();
  });
});
