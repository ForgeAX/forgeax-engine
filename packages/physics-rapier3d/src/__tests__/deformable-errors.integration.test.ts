// An enabled `Deformable` that cannot be simulated reports why. Every member of the closed
// `DeformableError` union is produced here.

import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { type EntityHandle, World } from '@forgeax/engine-ecs';
import { bakeClothSurface, bakeFlesh, createMeshBuilder } from '@forgeax/engine-geometry';
import {
  Deformable,
  type DeformableError,
  type DeformableErrorCode,
  ManagedPhysicsError,
  PhysicsWorldResource,
  RigidBody,
} from '@forgeax/engine-physics';
import {
  Cloth,
  Flesh,
  GlobalTransform,
  registerPropagateTransforms,
  Transform,
} from '@forgeax/engine-scene';
import { err } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { type DeformableBackendHost, DeformableManager } from '../deformable-manager.js';
import { registerPhysicsSystems } from '../physics-sync.js';
import { createRapier3DPhysicsWorld } from '../rapier-physics-world-3d.js';
import { loadRapier3D } from '../wasm-loader.js';
import { describeDualBackend } from './support/dual-backend.js';

describeDualBackend('deformable-errors', () => {
  const triangle = createMeshBuilder({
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
  const cloth = () =>
    bakeClothSurface(
      'display',
      triangle,
      [0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 1, 0],
      [0, 1, 2, 1, 3, 2],
      {
        pinnedNodes: [0],
      },
    ).unwrap();
  const flesh = () =>
    bakeFlesh('display', triangle, [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1], [0, 1, 2, 3]).unwrap();

  async function setup() {
    const assets = new AssetRegistry();
    const world = new World({ assets });
    for (const component of [Transform, GlobalTransform, Cloth, Flesh])
      world.components.register(component).unwrap();
    registerPropagateTransforms(world);
    const pw = createRapier3DPhysicsWorld(await loadRapier3D());
    world.insertResource(PhysicsWorldResource, pw);
    const teardown = registerPhysicsSystems(world);
    return {
      assets,
      world,
      pw,
      dispose: () => {
        teardown();
        pw.dispose();
      },
    };
  }

  describe('deformable errors', () => {
    it('reports each reason an enabled Deformable is not simulated', async () => {
      const t = await setup();
      const seen = new Set<DeformableErrorCode>();
      try {
        const clothHandle = t.assets.create(cloth()).unwrap() as never;
        const fleshHandle = t.assets.create(flesh()).unwrap() as never;
        const base = { component: Transform, data: { pos: [0, 2, 0] } } as const;
        const clothRow = { component: Cloth, data: { asset: clothHandle } } as const;
        const enabled = { component: Deformable, data: { enabled: true } } as const;

        const good = t.world.spawn(base, clothRow, enabled).unwrap();
        const disabled = t.world
          .spawn(base, clothRow, { component: Deformable, data: { enabled: false } })
          .unwrap();
        const withBody = t.world
          .spawn(base, clothRow, enabled, { component: RigidBody, data: {} })
          .unwrap();
        const both = t.world
          .spawn(base, clothRow, { component: Flesh, data: { asset: fleshHandle } }, enabled)
          .unwrap();
        const noAsset = t.world.spawn(base, { component: Cloth, data: {} }, enabled).unwrap();
        const flat = t.world
          .spawn({ component: Transform, data: { scale: [1, 0, 1] } }, clothRow, enabled)
          .unwrap();
        const fields = ['gravityScale', 'volumeFactor', 'stiffnessScale', 'dampingScale'] as const;
        const invalid = fields.map((field) =>
          t.world
            .spawn(base, clothRow, {
              component: Deformable,
              data: { enabled: true, [field]: field === 'gravityScale' ? Number.NaN : -1 },
            })
            .unwrap(),
        );
        t.world.update(1 / 60);

        const error = (entity: EntityHandle): DeformableError | undefined => {
          const status = t.pw.getDeformableStatus?.(Number(entity));
          if (status?.state !== 'failed') return undefined;
          seen.add(status.error.code);
          expect(status.error.entity).toBe(Number(entity));
          return status.error;
        };
        expect(t.pw.getDeformableStatus?.(Number(good))).toEqual({ state: 'simulating' });
        expect(t.pw.getDeformableStatus?.(Number(disabled))).toBeUndefined();
        expect(error(withBody)).toMatchObject({ code: 'deformable-conflict', with: 'RigidBody' });
        expect(error(both)).toMatchObject({ code: 'deformable-conflict', with: 'Cloth+Flesh' });
        expect(error(noAsset)).toMatchObject({
          code: 'deformable-asset-unavailable',
          kind: 'cloth',
        });
        expect(error(flat)).toMatchObject({ code: 'deformable-transform-invalid' });
        invalid.forEach((entity, index) => {
          expect(error(entity)).toMatchObject({
            code: 'deformable-instance-invalid',
            field: fields[index],
          });
          expect(t.pw.hasDeformable?.(Number(entity))).toBe(false);
        });
        expect(t.pw.getDeformableErrors?.()).toHaveLength(8);

        // A repaired instance starts on the next sync and its error is cleared.
        t.world.set(invalid[2] as EntityHandle, Deformable, { stiffnessScale: 2 }).unwrap();
        t.world.update(1 / 60);
        expect(t.pw.getDeformableStatus?.(Number(invalid[2]))).toEqual({ state: 'simulating' });
        expect(t.pw.getDeformableErrors?.()).toHaveLength(7);

        // A backend that rejects the body is reported with its reason.
        const rejecting = new DeformableManager({
          raw: undefined as never,
          createTrimeshSoftBody: () =>
            err(
              new ManagedPhysicsError('managed-physics-failed', {
                reason: 'solver budget exhausted',
                recovery: 'old-state-retained',
              }),
            ),
        } as unknown as DeformableBackendHost);
        rejecting.sync(t.world, GlobalTransform);
        const rejected = rejecting.status(Number(good));
        expect(rejected).toMatchObject({
          state: 'failed',
          error: { code: 'deformable-create-failed', entity: Number(good) },
        });
        if (rejected?.state === 'failed') seen.add(rejected.error.code);

        const all: Record<DeformableErrorCode, true> = {
          'deformable-conflict': true,
          'deformable-asset-unavailable': true,
          'deformable-transform-invalid': true,
          'deformable-instance-invalid': true,
          'deformable-create-failed': true,
        };
        expect([...seen].sort()).toEqual(Object.keys(all).sort());
      } finally {
        t.dispose();
      }
    });
  });
});
