import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import { Camera, Materials, MeshFilter, MeshRenderer } from '@forgeax/engine-render';
import { Transform } from '@forgeax/engine-scene';
import { createToolApi } from '@forgeax/engine-tool-runtime';
import { describe, expect, it } from 'vitest';
import type { EngineWorkspaceRuntime } from '../workspace';
import {
  createShaderballGeometry,
  createWorkspaceMaterialPreview,
  type MaterialPreviewMesh,
} from '../workspace-material-preview';
import { createEngineWorkspaceTools } from '../workspace-tools';
import { publishWorkspaceAssets } from './workspace-asset-fixture';

describe('material preview native ownership', () => {
  it('builds a valid shaderball, switches backdrops, auto-selects checker for glass, and restores camera far', async () => {
    const shaderball = createShaderballGeometry();
    expect(shaderball.indices?.length).toBeGreaterThan(100);
    expect(Array.from(shaderball.attributes.position as Float32Array).every(Number.isFinite)).toBe(
      true,
    );
    expect(Array.from(shaderball.attributes.normal as Float32Array).every(Number.isFinite)).toBe(
      true,
    );
    expect(Array.from(shaderball.attributes.uv as Float32Array).every(Number.isFinite)).toBe(true);
    expect(Array.from(shaderball.attributes.tangent as Float32Array).every(Number.isFinite)).toBe(
      true,
    );

    const assets = new AssetRegistry({});
    publishWorkspaceAssets(assets, []);
    const world = new World({ assets });
    const original = assets.create(createBoxGeometry(2, 2, 2).unwrap()).unwrap();
    const opaqueMat = assets.create(Materials.standard({ baseColor: [0.6, 0.6, 0.6, 1] })).unwrap();
    const glassMat = assets
      .create(Materials.standard({ baseColor: [0.9, 0.95, 1, 1], transmission: 0.92 }))
      .unwrap();
    const cameraEntity = world
      .spawn(
        { component: Transform, data: { pos: [0, 0, 5] } },
        { component: Camera, data: { fov: Math.PI / 4, aspect: 1, near: 0.1, far: 7 } },
      )
      .unwrap();
    const entity = world
      .spawn(
        { component: Transform, data: { pos: [0, 0, 0] } },
        { component: MeshFilter, data: { assetHandle: original } },
        { component: MeshRenderer, data: { materials: [opaqueMat] } },
      )
      .unwrap();
    try {
      const opaquePreview = await createWorkspaceMaterialPreview({ world, assets }, entity);
      expect(await opaquePreview.material.get()).toMatchObject({
        mesh: 'sphere',
        backdrop: 'grey',
      });
      expect(world.get(cameraEntity, Camera).unwrap().far).toBe(7);

      expect(
        await opaquePreview.material.set({ mesh: 'shaderball', backdrop: 'checker' }),
      ).toMatchObject({ mesh: 'shaderball', backdrop: 'checker' });
      expect(world.get(cameraEntity, Camera).unwrap().far).toBeGreaterThanOrEqual(30);
      expect([...world.query({ with: [MeshRenderer] }).unwrap()].length).toBe(2);

      expect(await opaquePreview.material.set({ backdrop: 'dark' })).toMatchObject({
        backdrop: 'dark',
      });
      expect([...world.query({ with: [MeshRenderer] }).unwrap()].length).toBe(2);

      expect(() => opaquePreview.material.set({ backdrop: 'neon' as never })).toThrow();
      expect(await opaquePreview.material.set({ backdrop: 'grey' })).toMatchObject({
        backdrop: 'grey',
      });
      expect(world.get(cameraEntity, Camera).unwrap().far).toBe(7);
      expect([...world.query({ with: [MeshRenderer] }).unwrap()].length).toBe(1);
      await opaquePreview.close();

      world.set(entity, MeshRenderer, { materials: [glassMat] }).unwrap();
      const glassPreview = await createWorkspaceMaterialPreview({ world, assets }, entity);
      expect(await glassPreview.material.get()).toMatchObject({ backdrop: 'checker' });
      expect(world.get(cameraEntity, Camera).unwrap().far).toBeGreaterThanOrEqual(30);
      await glassPreview.close();
      expect(world.get(cameraEntity, Camera).unwrap().far).toBe(7);
      expect([...world.query({ with: [MeshRenderer] }).unwrap()].length).toBe(1);

      // Camera spawned AFTER createWorkspaceMaterialPreview (matching resource-presentation-source order)
      // still has its far plane raised lazily so the radius-12 dome is never clipped.
      world.despawn(cameraEntity).unwrap();
      const lateGlassPreview = await createWorkspaceMaterialPreview({ world, assets }, entity);
      const lateCamera = world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 4.5] } },
          { component: Camera, data: { fov: Math.PI / 4, aspect: 1, near: 0.01, far: 7 } },
        )
        .unwrap();
      try {
        expect(await lateGlassPreview.material.get()).toMatchObject({ backdrop: 'checker' });
        expect(world.get(lateCamera, Camera).unwrap().far).toBeGreaterThanOrEqual(30);
        await lateGlassPreview.close();
        expect(world.get(lateCamera, Camera).unwrap().far).toBe(7);
      } finally {
        world.despawn(lateCamera).unwrap();
      }
    } finally {
      world.despawn(entity).unwrap();
      if (world.get(cameraEntity, Camera).ok) world.despawn(cameraEntity).unwrap();
      assets.release(original).unwrap();
      assets.release(opaqueMat).unwrap();
      assets.release(glassMat).unwrap();
      assets.dispose();
    }
  });

  it('switches four real meshes, rotates only the object, restores borrowed bindings and reinstalls', async () => {
    const assets = new AssetRegistry({});
    publishWorkspaceAssets(assets, []);
    const world = new World({ assets });
    const original = assets.create(createBoxGeometry(2, 2, 2).unwrap()).unwrap();
    const material = assets.create(Materials.unlit([1, 0, 0, 1])).unwrap();
    const entity = world
      .spawn(
        { component: Transform, data: { pos: [2, 3, 4] } },
        { component: MeshFilter, data: { assetHandle: original } },
        { component: MeshRenderer, data: { materials: [material] } },
      )
      .unwrap();
    assets.release(original).unwrap();
    assets.release(material).unwrap();
    try {
      const preview = await createWorkspaceMaterialPreview({ world, assets }, entity);
      const control = preview.material;
      const target = { targetId: 'material-target', generation: 3 };
      const runtime = {
        previews: [
          { target, material: control },
          { target: { targetId: 'no-material', generation: 3 } },
        ],
        play: undefined,
      } as unknown as EngineWorkspaceRuntime;
      const api = createToolApi();
      const provider = api.registerProvider({
        providerId: 'material',
        sourceId: 'engine',
        realm: 'host',
        tools: createEngineWorkspaceTools(runtime),
      });
      try {
        for (const [operation, input] of [
          ['get', {}],
          ['set', { mesh: 'plane' }],
          ['rotate', { yaw: 0.2, pitch: -0.1 }],
          ['reset', {}],
        ] as const) {
          const name = `engine.preview.material.${operation}`;
          const identity = { targetId: target.targetId, targetGeneration: 3 };
          expect(
            await api.run(name, { ...identity, ...input }, { sourceId: 'engine' }).terminal,
          ).toMatchObject({ outcome: 'succeeded' });
          expect(
            await api.run(
              name,
              { ...identity, ...input, targetGeneration: 2 },
              { sourceId: 'engine' },
            ).terminal,
          ).toMatchObject({
            outcome: 'failed',
            failure: { detail: { code: 'engine-workspace-target-stale' } },
          });
          expect(
            await api.run(
              name,
              { ...identity, ...input, targetId: 'no-material' },
              { sourceId: 'engine' },
            ).terminal,
          ).toMatchObject({
            outcome: 'failed',
            failure: { detail: { code: 'engine-workspace-capability-unavailable' } },
          });
        }
        await control.set('sphere');
        expect(
          await api.run(
            'engine.preview.material.get',
            { targetId: target.targetId, targetGeneration: 3 },
            { sourceId: 'engine' },
          ).terminal,
        ).toMatchObject({ outcome: 'succeeded', result: { mesh: 'sphere' } });
        expect(
          await api.run(
            'engine.preview.material.rotate',
            { targetId: target.targetId, targetGeneration: 2, yaw: 0.4, pitch: 0 },
            { sourceId: 'engine' },
          ).terminal,
        ).toMatchObject({
          outcome: 'failed',
          failure: {
            code: 'tool-domain-failed',
            detail: { code: 'engine-workspace-target-stale' },
          },
        });
        expect(
          await api.run(
            'engine.preview.material.get',
            { targetId: 'scene', targetGeneration: 3 },
            { sourceId: 'engine' },
          ).terminal,
        ).toMatchObject({
          outcome: 'failed',
          failure: {
            code: 'tool-domain-failed',
            detail: { code: 'engine-workspace-target-mismatch' },
          },
        });
      } finally {
        await provider.revoke();
        await api.dispose();
      }
      const handle = world.get(entity, MeshFilter).unwrap().assetHandle;
      expect(await control.get()).toMatchObject({ mesh: 'sphere', center: [2, 3, 4], radius: 1 });
      const rotated = await control.rotate({ yaw: 0.4, pitch: -0.2 });
      expect(rotated.rotation).not.toEqual([0, 0, 0, 1]);
      for (const mesh of ['sphere', 'cylinder', 'plane', 'cube'] as const) {
        expect(await control.set(mesh)).toMatchObject({ mesh, rotation: rotated.rotation });
        expect(world.get(entity, MeshFilter).unwrap().assetHandle).toBe(handle);
        const payload = assets.read(handle).unwrap();
        const indices = payload.indices;
        if (indices === undefined) throw new Error('Preview mesh did not provide indices');
        expect(indices.length).toBeGreaterThan(0);
        expect(Array.from(world.get(entity, MeshRenderer).unwrap().materials)).toEqual([material]);
        expect(Array.from(world.get(entity, Transform).unwrap().pos)).toEqual([2, 3, 4]);
      }
      expect(() => control.set('teapot' as MaterialPreviewMesh)).toThrow();
      expect(() => control.rotate({ yaw: Number.NaN, pitch: 0 })).toThrow();
      expect(await control.get()).toMatchObject({ mesh: 'cube', rotation: rotated.rotation });
      expect(await control.reset()).toMatchObject({ mesh: 'cube', rotation: [0, 0, 0, 1] });
      await preview.close();
      expect(world.get(entity, MeshFilter).unwrap().assetHandle).toBe(original);
      expect(assets.validate(handle).ok).toBe(false);
      expect(() => control.get()).toThrow();
      const restored = await createWorkspaceMaterialPreview({ world, assets }, entity);
      expect(await restored.material.get()).toMatchObject({
        mesh: 'sphere',
      });
      await restored.close();
    } finally {
      world.despawn(entity).unwrap();
      assets.dispose();
    }
  });

  it('keeps companion pass entities synchronized for mesh swaps, rotation, reset and cleanup', async () => {
    const assets = new AssetRegistry({});
    publishWorkspaceAssets(assets, []);
    const world = new World({ assets });
    const original = assets.create(createBoxGeometry(2, 2, 2).unwrap()).unwrap();
    const backMaterial = assets.create(Materials.unlit([0, 1, 0, 0.5])).unwrap();
    const frontMaterial = assets.create(Materials.unlit([0, 1, 0, 0.5])).unwrap();
    const backEntity = world
      .spawn(
        { component: Transform, data: { pos: [0, 0, 0] } },
        { component: MeshFilter, data: { assetHandle: original } },
        { component: MeshRenderer, data: { materials: [backMaterial] } },
      )
      .unwrap();
    const frontEntity = world
      .spawn(
        { component: Transform, data: { pos: [0, 0, 0] } },
        { component: MeshFilter, data: { assetHandle: original } },
        { component: MeshRenderer, data: { materials: [frontMaterial] } },
      )
      .unwrap();
    assets.release(original).unwrap();
    assets.release(backMaterial).unwrap();
    assets.release(frontMaterial).unwrap();
    try {
      const preview = await createWorkspaceMaterialPreview({ world, assets }, frontEntity, 'cube', [
        backEntity,
      ]);
      const sharedMesh = world.get(frontEntity, MeshFilter).unwrap().assetHandle;
      expect(world.get(backEntity, MeshFilter).unwrap().assetHandle).toBe(sharedMesh);
      const rotated = await preview.material.rotate({ yaw: 0.5, pitch: -0.25 });
      expect(Array.from(world.get(backEntity, Transform).unwrap().quat)).toEqual(rotated.rotation);
      await preview.material.set('sphere');
      expect(world.get(backEntity, MeshFilter).unwrap().assetHandle).toBe(sharedMesh);
      await preview.material.reset();
      expect(Array.from(world.get(backEntity, Transform).unwrap().quat)).toEqual([0, 0, 0, 1]);
      await preview.close();
      expect(world.get(backEntity, MeshFilter).unwrap().assetHandle).toBe(original);
      expect(world.get(frontEntity, MeshFilter).unwrap().assetHandle).toBe(original);
    } finally {
      world.despawn(frontEntity).unwrap();
      world.despawn(backEntity).unwrap();
      assets.dispose();
    }
  });
});
