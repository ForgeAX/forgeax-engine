import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { bakeClothSurface, bakeFlesh, createMeshBuilder } from '@forgeax/engine-geometry';
import {
  Collider,
  ColliderShapeValue,
  Deformable,
  inspectPhysicsCapabilities,
  PhysicsWorldResource,
  RigidBody,
  RigidBodyTypeValue,
} from '@forgeax/engine-physics';
import {
  Cloth,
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

describeDualBackend('deformable', () => {
  function makeClothFixture() {
    const rest: number[] = [];
    const triangles: number[] = [];
    const cols = 4;
    const rows = 2;
    for (let r = 0; r <= rows; r += 1) {
      for (let c = 0; c <= cols; c += 1) {
        rest.push((c / cols) * 1.0, (r / rows) * 0.5, 0);
        if (c < cols && r < rows) {
          const a = r * (cols + 1) + c;
          const b = a + 1;
          const d = a + (cols + 1);
          const e = d + 1;
          triangles.push(a, b, e, a, e, d);
        }
      }
    }
    const mesh = createMeshBuilder({
      attributes: {
        position: Float32Array.from(rest),
        normal: Float32Array.from({ length: rest.length }, (_, i) => (i % 3 === 2 ? 1 : 0)),
        tangent: Float32Array.from({ length: (rest.length / 3) * 4 }, (_, i) =>
          i % 4 === 0 || i % 4 === 3 ? 1 : 0,
        ),
        uv: Float32Array.from({ length: (rest.length / 3) * 2 }, () => 0),
      },
      indices: Uint16Array.from(triangles),
    })
      .build()
      .unwrap();
    const hoist = Array.from({ length: rows + 1 }, (_, r) => r * (cols + 1));
    return bakeClothSurface('cloth-display', mesh, rest, triangles, {
      pinnedNodes: hoist,
      anchors: { hoist },
      physics: {
        stretch: { naturalFrequency: 10, dampingRatio: 0.4 },
        particleMass: 0.02,
        tensionOnly: true,
      },
    }).unwrap();
  }

  function makeFleshFixture() {
    // Custom x + 3y + 9z ordering (different from Rapier's cuboid order) to prove 1:1 indexing.
    const rest: number[] = [];
    const tetrahedra: number[] = [];
    for (let z = 0; z < 3; z += 1) {
      for (let y = 0; y < 3; y += 1) {
        for (let x = 0; x < 3; x += 1) {
          rest.push((x - 1) * 0.5, y * 0.5, (z - 1) * 0.5);
        }
      }
    }
    for (let z = 0; z < 2; z += 1) {
      for (let y = 0; y < 2; y += 1) {
        for (let x = 0; x < 2; x += 1) {
          const a = x + 3 * y + 9 * z;
          for (const [i, j, positive] of [
            [1, 3, 1],
            [3, 9, 1],
            [9, 1, 1],
            [3, 1, 0],
            [9, 3, 0],
            [1, 9, 0],
          ] as const) {
            const b = a + i;
            const c = b + j;
            tetrahedra.push(a, positive ? b : c, positive ? c : b, a + 13);
          }
        }
      }
    }
    const mesh = createMeshBuilder({
      attributes: {
        position: Float32Array.of(0, 0.5, 0, 0.2, 0.5, 0, 0, 0.7, 0),
        normal: Float32Array.of(0, 0, 1, 0, 0, 1, 0, 0, 1),
        tangent: Float32Array.of(1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1),
        uv: Float32Array.of(0, 0, 1, 0, 0, 1),
      },
      indices: Uint16Array.of(0, 1, 2),
    })
      .build()
      .unwrap();
    return bakeFlesh('flesh-display', mesh, rest, tetrahedra, {
      physics: {
        solver: 'constraints',
        cellModel: 'neohookean',
        stretch: { naturalFrequency: 6, dampingRatio: 0.45 },
        youngModulus: 180,
        poissonRatio: 0.4,
        volumePreservation: true,
        particleMass: 0.1,
        particleRadius: 0.04,
      },
    }).unwrap();
  }

  async function createWorld() {
    const assets = new AssetRegistry();
    const world = new World({ assets });
    world.components.register(Transform).unwrap();
    world.components.register(GlobalTransform).unwrap();
    world.components.register(Cloth).unwrap();
    world.components.register(Flesh).unwrap();
    registerPropagateTransforms(world);
    const pw = createRapier3DPhysicsWorld(await loadRapier3D());
    world.insertResource(PhysicsWorldResource, pw);
    const teardown = registerPhysicsSystems(world);
    return {
      world,
      assets,
      pw,
      step: (count = 1) => {
        for (let i = 0; i < count; i += 1) world.update(1 / 60);
      },
      dispose: () => {
        teardown();
        pw.dispose();
      },
    };
  }

  describe('ECS Deformable physics integration', () => {
    it('simulates ClothAsset via Deformable component, pins hoist nodes and supports drag & transform follow', async () => {
      const { world, assets, pw, step, dispose } = await createWorld();
      try {
        expect(inspectPhysicsCapabilities(pw).deformable).toBe(true);
        const clothAsset = makeClothFixture();
        const handle = assets.create(clothAsset).unwrap();
        const flag = world
          .spawn(
            { component: Transform, data: { pos: [-1, 2, 0] } },
            { component: Cloth, data: { asset: handle } },
            { component: Deformable, data: { enabled: true } },
          )
          .unwrap();

        step(20);
        expect(pw.hasDeformable(flag)).toBe(true);
        const pose = world.get(flag, Cloth).unwrap();
        expect(pose.sequence).toBeGreaterThan(0);
        expect(pose.positions.length).toBe(clothAsset.rest.length);
        // Pinned hoist node 0 stays near local (0, 0, 0); free far edge (node 4) droops below rest y=0.
        expect(Math.abs(pose.positions[1] ?? 0)).toBeLessThan(0.05);
        expect(pose.positions[4 * 3 + 1] ?? 0).toBeLessThan(-0.05);

        // Entity-keyed picking and kinematic drag.
        const picked = pw.pickDeformableParticles(flag, {
          origin: [0, 1.8, 1],
          direction: [0, 0, -1],
          radius: 0.6,
          excludePinned: true,
        });
        expect(picked.ok && picked.value.length > 0).toBe(true);
        const hitIdx = picked.unwrap()[0]?.index ?? -1;
        expect(hitIdx).toBeGreaterThanOrEqual(0);
        expect(
          pw.setDeformableKinematicTargets(flag, {
            indices: [hitIdx],
            positions: [[0, 2.2, 0.5]],
            holdMode: 'kinematic-only',
          }).ok,
        ).toBe(true);
        step(1);
        expect(
          pw.clearDeformableKinematicTargets(flag, { indices: [hitIdx], unpin: true }).ok,
        ).toBe(true);

        // Moving Transform updates pinned world anchor targets.
        world.set(flag, Transform, { pos: [2, 3, 0] }).unwrap();
        step(5);
        const movedWorld = pw.getDeformableParticles(flag).unwrap();
        expect(movedWorld.positions[0]).toBeCloseTo(2, 1);
        expect(movedWorld.positions[1]).toBeCloseTo(3, 1);

        // Disabling Deformable retires the native body cleanly.
        world.set(flag, Deformable, { enabled: false }).unwrap();
        step(1);
        expect(pw.hasDeformable(flag)).toBe(false);
      } finally {
        dispose();
      }
    });

    it('simulates arbitrary FleshAsset tetrahedra with 1:1 indexing, floor collision and per-instance scaling', async () => {
      const { world, assets, pw, step, dispose } = await createWorld();
      try {
        const fleshAsset = makeFleshFixture();
        const handle = assets.create(fleshAsset).unwrap();

        // Static floor at y = 0 (top surface at y = 0).
        world
          .spawn(
            { component: Transform, data: { pos: [0, -0.1, 0] } },
            {
              component: Collider,
              data: { shape: ColliderShapeValue.cuboid, halfExtents: [10, 0.1, 10] },
            },
          )
          .unwrap();

        // Two instances sharing the exact same FleshAsset with distinct volumeFactor scaling.
        const normal = world
          .spawn(
            { component: Transform, data: { pos: [-2, 0.5, 0] } },
            { component: Flesh, data: { asset: handle } },
            { component: Deformable, data: { enabled: true, volumeFactor: 1.0 } },
          )
          .unwrap();
        const inflated = world
          .spawn(
            { component: Transform, data: { pos: [2, 0.5, 0] } },
            { component: Flesh, data: { asset: handle } },
            {
              component: Deformable,
              data: { enabled: true, volumeFactor: 1.5, stiffnessScale: 0.7 },
            },
          )
          .unwrap();

        step(30);
        expect(pw.hasDeformable(normal)).toBe(true);
        expect(pw.hasDeformable(inflated)).toBe(true);

        const normalWorld = pw.getDeformableParticles(normal).unwrap();
        const inflatedWorld = pw.getDeformableParticles(inflated).unwrap();
        expect(normalWorld.count).toBe(27);

        // Floor stops the falling flesh (particles stay above y = -0.15).
        let minY = Infinity;
        for (let i = 0; i < normalWorld.count; i += 1) {
          minY = Math.min(minY, normalWorld.positions[i * 3 + 1] ?? 0);
        }
        expect(minY).toBeGreaterThan(-0.15);

        // Measure bounding-box span: inflated instance expands noticeably wider than normal.
        const spanX = (positions: Float32Array) => {
          let lo = Infinity;
          let hi = -Infinity;
          for (let i = 0; i < positions.length; i += 3) {
            const x = positions[i] ?? 0;
            lo = Math.min(lo, x);
            hi = Math.max(hi, x);
          }
          return hi - lo;
        };
        expect(spanX(inflatedWorld.positions)).toBeGreaterThan(spanX(normalWorld.positions));

        // Verify 1:1 node ordering preserved in local writeback (node 0 = bottom-left-back, node 2 = bottom-right-back).
        const localPose = world.get(normal, Flesh).unwrap().positions;
        expect(localPose[2 * 3] ?? 0).toBeGreaterThan(localPose[0] ?? 0);
      } finally {
        dispose();
      }
    });

    it('rejects mutually exclusive Cloth+Flesh or RigidBody+Deformable archetypes', async () => {
      const { world, assets, pw, step, dispose } = await createWorld();
      try {
        const clothHandle = assets.create(makeClothFixture()).unwrap();
        const fleshHandle = assets.create(makeFleshFixture()).unwrap();
        const both = world
          .spawn(
            { component: Transform, data: { pos: [0, 1, 0] } },
            { component: Cloth, data: { asset: clothHandle } },
            { component: Flesh, data: { asset: fleshHandle } },
            { component: Deformable, data: { enabled: true } },
          )
          .unwrap();
        const rigidAndDeform = world
          .spawn(
            { component: Transform, data: { pos: [0, 1, 0] } },
            { component: Cloth, data: { asset: clothHandle } },
            { component: RigidBody, data: { type: RigidBodyTypeValue.dynamic } },
            { component: Deformable, data: { enabled: true } },
          )
          .unwrap();
        step(1);
        expect(pw.hasDeformable(both)).toBe(false);
        expect(pw.hasDeformable(rigidAndDeform)).toBe(false);
      } finally {
        dispose();
      }
    });
  });

  it('keeps material cache coherent across imperative setDeformableMaterial and ECS updates', async () => {
    const { world, assets, pw, step, dispose } = await createWorld();
    try {
      const clothHandle = assets.create(makeClothFixture()).unwrap();
      const entity = world
        .spawn(
          { component: Transform, data: { pos: [0, 1, 0] } },
          { component: Cloth, data: { asset: clothHandle } },
          { component: Deformable, data: { enabled: true, useAssetPins: true, stiffnessScale: 1 } },
        )
        .unwrap();
      step(1);
      expect(pw.hasDeformable(entity)).toBe(true);

      const override = pw.setDeformableMaterial?.(entity, {
        edgeSoftness: { naturalFrequency: 24, dampingRatio: 0.35 },
        bendSoftness: { naturalFrequency: 4, dampingRatio: 0.35 },
      });
      expect(override?.ok).toBe(true);
      step(2);

      // Mutating Deformable scalars after an imperative override must still reconcile cleanly.
      world
        .set(entity, Deformable, { enabled: true, useAssetPins: true, stiffnessScale: 2 })
        .unwrap();
      step(2);
      const particles = pw.getDeformableParticles(entity);
      expect(particles.ok).toBe(true);
    } finally {
      dispose();
    }
  });
});
