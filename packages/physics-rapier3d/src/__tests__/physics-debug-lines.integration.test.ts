// `PhysicsDebugLines` publishes rigid and deformable state as the World's `physics` debug layer.

import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { bakeClothSurface, createMeshBuilder } from '@forgeax/engine-geometry';
import {
  Collider,
  ColliderShapeValue,
  Deformable,
  inspectPhysicsCapabilities,
  PhysicsDebugLines,
  PhysicsWorldResource,
  RigidBody,
} from '@forgeax/engine-physics';
import {
  Cloth,
  DebugLines,
  debugLines,
  Flesh,
  GlobalTransform,
  registerPropagateTransforms,
  Transform,
} from '@forgeax/engine-scene';
import { describe, expect, it } from 'vitest';
import { registerPhysicsSystems } from '../physics-sync.js';
import { createRapier3DPhysicsWorld } from '../rapier-physics-world-3d.js';
import { loadRapier3D } from '../wasm-loader.js';
import { describeDualBackend } from './support/dual-backend.js';

describeDualBackend('physics-debug-lines', () => {
  describe('physics debug draw', () => {
    it('draws colliders and deformables while enabled and retires the layer when disabled', async () => {
      const assets = new AssetRegistry();
      const world = new World({ assets });
      for (const component of [Transform, GlobalTransform, Cloth, Flesh])
        world.components.register(component).unwrap();
      registerPropagateTransforms(world);
      const pw = createRapier3DPhysicsWorld(await loadRapier3D());
      world.insertResource(PhysicsWorldResource, pw);
      const teardown = registerPhysicsSystems(world);
      try {
        expect(inspectPhysicsCapabilities(pw).debugDraw).toBe(true);
        world
          .spawn(
            { component: Transform, data: { pos: [5, 1, 0] } },
            { component: RigidBody, data: {} },
            { component: Collider, data: { shape: ColliderShapeValue.cuboid } },
          )
          .unwrap();
        world.update(1 / 60);
        expect(world.hasResource(DebugLines)).toBe(false);

        const control = { enabled: true };
        world.insertResource(PhysicsDebugLines, control);
        world.update(1 / 60);
        const layers = debugLines(world);
        const rigidOnly = layers.floatCount;
        expect(rigidOnly).toBeGreaterThan(0);
        expect(rigidOnly % 14).toBe(0);

        const mesh = createMeshBuilder({
          attributes: {
            position: Float32Array.of(0.1, 0.1, 0, 0.5, 0.1, 0, 0.1, 0.5, 0),
            normal: Float32Array.of(0, 0, 1, 0, 0, 1, 0, 0, 1),
            tangent: Float32Array.of(1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1),
            uv: Float32Array.of(0, 0, 1, 0, 0, 1),
          },
          indices: Uint16Array.of(0, 1, 2),
        })
          .build()
          .unwrap();
        const sheet = bakeClothSurface(
          'display',
          mesh,
          [0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 1, 0],
          [0, 1, 2, 1, 3, 2],
          { pinnedNodes: [0, 1] },
        ).unwrap();
        world
          .spawn(
            { component: Transform, data: { pos: [0, 2, 0] } },
            { component: Cloth, data: { asset: assets.create(sheet).unwrap() as never } },
            { component: Deformable, data: { enabled: true } },
          )
          .unwrap();
        world.update(1 / 60);
        expect(layers.floatCount).toBeGreaterThan(rigidOnly);
        const out = new Float32Array(layers.floatCount);
        layers.compose(out);
        expect(out.every(Number.isFinite)).toBe(true);
        // Some line vertex lies on the cloth, around x in [0, 1] and y near 2 to 3.
        let onCloth = false;
        for (let i = 0; i < out.length; i += 7)
          onCloth ||=
            (out[i] as number) > -0.1 &&
            (out[i] as number) < 1.1 &&
            (out[i + 1] as number) > 1.8 &&
            (out[i + 1] as number) < 3.2;
        expect(onCloth).toBe(true);

        control.enabled = false;
        world.update(1 / 60);
        expect(layers.floatCount).toBe(0);
      } finally {
        teardown();
        pw.dispose();
      }
    });
  });
});
