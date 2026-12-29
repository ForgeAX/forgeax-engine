import { World } from '@forgeax/engine-ecs';
import { mat4, quat, vec3 } from '@forgeax/engine-math';
import {
  CharacterController,
  Collider,
  ColliderShapeValue,
  Deformable,
  PhysicsWorldResource,
  RigidBody,
  RigidBodyTypeValue,
  registerPhysicsComponents,
} from '@forgeax/engine-physics';
import {
  FXPR_MAGIC,
  FXPR_VERSION,
  FXQR_MAGIC,
  FXQR_VERSION,
  getFxp1Rapier3DModule,
  type NativePhysicsCAbiHost,
  registerNativePhysicsHost,
  setPhysicsBackendPreference,
} from '@forgeax/engine-physics/rapier';
import {
  ChildOf,
  Cloth,
  GlobalTransform,
  registerPropagateTransforms,
  Transform,
} from '@forgeax/engine-scene';
import { describe, expect, it, vi } from 'vitest';
import {
  localPositionForWorld3D,
  rotateAttachedColliders3DScalars,
  translateAttachedColliders3DScalars,
} from '../body-motion.js';
import { readContactObservation } from '../contact-query.js';
import { DeformableManager } from '../deformable-manager.js';
import { GroupedContactEvents, StaticContactTransitions } from '../grouped-contact-events.js';
import {
  characterMovementOptions,
  readPhysicsSyncDescriptor,
  sameColliderScale,
  sameColliderSnapshot,
  samePhysicsQuat,
  samePhysicsTransform,
  samePhysicsValue,
  samePhysicsVec3,
  sameRigidBodyConfig,
} from '../physics-sync-descriptor.js';
import { createRapier3DPhysicsWorld } from '../rapier-physics-world-3d.js';
import { SolverParticipants } from '../solver-participants.js';
import { StaticPhysicsResidency } from '../static-residency.js';
import { loadRapier3D } from '../wasm-loader.js';

function createEmptyFxp1Host(): NativePhysicsCAbiHost {
  return {
    physicsCreateWorld: () => 1n,
    physicsDisposeWorld: () => {},
    physicsExecBatchFxp1: () => {
      const buf = new ArrayBuffer(32);
      const dv = new DataView(buf);
      dv.setUint32(0, FXPR_MAGIC, true);
      dv.setUint16(4, FXPR_VERSION, true);
      return new Uint8Array(buf);
    },
    physicsQueryFxp1: (_w, qBytes) => {
      const qdv = new DataView(qBytes.buffer, qBytes.byteOffset, qBytes.byteLength);
      const op = qdv.getUint16(16, true);
      const buf = new ArrayBuffer(16 + 8 + 40);
      const dv = new DataView(buf);
      dv.setUint32(0, FXQR_MAGIC, true);
      dv.setUint16(4, FXQR_VERSION, true);
      dv.setUint32(8, 1, true);
      dv.setUint32(12, buf.byteLength, true);
      dv.setUint16(16, op, true);
      dv.setUint32(20, 40, true);
      return new Uint8Array(buf);
    },
    physicsSnapshot: () => new Uint8Array(0),
    physicsRestore: () => true,
    physicsCapabilitiesJson: () => '{}',
  };
}

describe('physics-rapier3d allocation hot-path contracts', () => {
  it('matches mat4.invert + transformPoint across rotated, scaled, reflected, singular, and projective parents', () => {
    const world = new World({});
    world.components.register(Transform).unwrap();
    world.components.register(GlobalTransform).unwrap();
    world.components.register(ChildOf).unwrap();
    const releaseProp = registerPropagateTransforms(world);
    try {
      // Unparented entity passes target straight through.
      const root = world.spawn({ component: Transform, data: { pos: [0, 0, 0] } }).unwrap();
      expect(localPositionForWorld3D(world, root, 0.1, 2, 3)).toEqual([Math.fround(0.1), 2, 3]);

      const checkMatrix = (matrix: Float32Array, target: { x: number; y: number; z: number }) => {
        const parent = world.spawn({ component: Transform, data: { pos: [0, 0, 0] } }).unwrap();
        const child = world
          .spawn(
            { component: Transform, data: { pos: [0, 0, 0] } },
            { component: ChildOf, data: { parent } },
          )
          .unwrap();
        world.update(1 / 60);
        world.set(parent, GlobalTransform, { world: matrix }).unwrap();

        const inv = mat4.invert(mat4.create(), matrix);
        const expected = vec3.create(target.x, target.y, target.z);
        mat4.transformPoint(expected, inv, expected);
        expect(localPositionForWorld3D(world, child, target.x, target.y, target.z)).toEqual(
          Array.from(expected),
        );
      };

      // Rotated + non-uniform scaled + translated.
      const q = quat.fromEuler(quat.create(), 0.25, 0.85, -0.4);
      const affine = mat4.compose(mat4.create(), [3.5, -2.2, 5.1], q, [1.5, 0.8, 2.25]);
      checkMatrix(affine, { x: 4.2, y: 0.7, z: 3.1 });

      // Negative determinant (reflection).
      const reflected = mat4.compose(mat4.create(), [-4, 1, 2], q, [-1.2, 1.4, 0.9]);
      checkMatrix(reflected, { x: -2.5, y: 3.0, z: 0.5 });

      // Sheared affine matrix.
      const sheared = new Float32Array([
        1, 0.2, 0.1, 0, 0.3, 1.2, -0.1, 0, -0.2, 0.15, 0.9, 0, 5, -3, 7, 1,
      ]);
      checkMatrix(sheared, { x: 6, y: -1, z: 8 });

      // Pure translation parent uses subtraction fast path without matrix allocation.
      const pureTrans = mat4.fromTranslation(mat4.create(), [100, -25, 42]);
      checkMatrix(pureTrans, { x: 101.25, y: -23.5, z: 40.75 });

      // Subtracting before rounding the target changes subsequent controller steps.
      checkMatrix(pureTrans, { x: 100.1, y: -24.9, z: 41.99 });

      // Singular non-uniform scale ([0, 1, 1]) and zero matrix (det = 0).
      const singularScale = mat4.compose(mat4.create(), [2, 3, 4], q, [0, 1, 1]);
      checkMatrix(singularScale, { x: 2, y: -4, z: 6 });
      const singular = new Float32Array(16);
      checkMatrix(singular, { x: 2, y: -4, z: 6 });

      // Non-affine projective matrix uses mat4.invert fallback.
      const projective = new Float32Array([1, 0, 0, 0.05, 0, 1, 0, 0, 0, 0, 1, 0, 2, 3, 4, 1.2]);
      checkMatrix(projective, { x: 3, y: 4, z: 5 });
    } finally {
      releaseProp();
    }
  });

  it('compares physics descriptors accurately including -0/+0, NaN, arrays, and own keys', () => {
    expect(samePhysicsVec3({ x: 0, y: 1, z: 2 }, { x: 0, y: 1, z: 2 })).toBe(true);
    expect(samePhysicsVec3({ x: 0, y: 1, z: 2 }, { x: -0, y: 1, z: 2 })).toBe(false);
    expect(samePhysicsQuat({ x: 0, y: 0, z: 0, w: 1 }, { x: 0, y: 0, z: 0, w: 1 })).toBe(true);
    expect(samePhysicsQuat({ x: 0, y: 0, z: 0, w: NaN }, { x: 0, y: 0, z: 0, w: NaN })).toBe(true);
    expect(
      samePhysicsTransform(
        {
          position: { x: 1, y: 2, z: 3 },
          rotation: { x: 0, y: 0, z: 0, w: 1 },
          scale: { x: 1, y: 1, z: 1 },
        },
        {
          position: { x: 1, y: 2, z: 3 },
          rotation: { x: 0, y: 0, z: 0, w: 1 },
          scale: { x: 1, y: 1, z: 1 },
        },
      ),
    ).toBe(true);
    expect(sameColliderScale({ x: 1, y: 1, z: 1 }, { x: 1, y: 1, z: 1 + 1e-7 })).toBe(true);
    expect(sameColliderScale({ x: 1, y: 1, z: 1 }, { x: 1, y: 1, z: 1.01 })).toBe(false);
    expect(samePhysicsValue({ a: 1, b: [2, 3] }, { a: 1, b: [2, 3] })).toBe(true);
    expect(samePhysicsValue({ a: 1, b: [2, 3] }, { a: 1, b: [2, 4] })).toBe(false);
    expect(samePhysicsValue({ a: 1 }, { a: 1, b: undefined })).toBe(false);
    expect(
      sameRigidBodyConfig(
        { type: 1, mass: 1, linearDamping: 0, angularDamping: 0, gravityScale: 1, ccdEnabled: 0 },
        { type: 1, mass: 2, linearDamping: 0, angularDamping: 0, gravityScale: 1, ccdEnabled: 0 },
      ),
    ).toBe(false);
    expect(
      sameColliderSnapshot(
        {
          shape: ColliderShapeValue.cuboid,
          mesh: 0 as never,
          halfExtents: [0.5, 0.5, 0.5],
          radius: 0.5,
          halfHeight: 0.5,
          friction: 0.5,
          restitution: 0,
          density: 1,
          isSensor: false,
          collisionGroups: 0x0001_ffff,
          solverGroups: 0xffff_ffff,
        },
        {
          shape: ColliderShapeValue.cuboid,
          mesh: 0 as never,
          halfExtents: [0.5, 0.5, 0.6],
          radius: 0.5,
          halfHeight: 0.5,
          friction: 0.5,
          restitution: 0,
          density: 1,
          isSensor: false,
          collisionGroups: 0x0001_ffff,
          solverGroups: 0xffff_ffff,
        },
      ),
    ).toBe(false);
  });

  it('tracks inline solver participants accurately via hasInline', () => {
    const participants = new SolverParticipants();
    expect(participants.hasInline).toBe(false);
    const created = participants.create({
      id: 'inline-1',
      capacity: 4,
      preSimulate: () => ({ ok: true, value: new Uint8Array(0) }),
    });
    expect(created.ok).toBe(true);
    expect(participants.hasInline).toBe(true);
    if (created.ok) created.value.dispose();
    expect(participants.hasInline).toBe(false);
  });

  it('skips DeformableManager wind reads when no records exist and keeps authoritative queries', () => {
    const world = new World({});
    world.components.register(GlobalTransform).unwrap();
    const release = registerPhysicsComponents(world);
    try {
      const host = {
        raw: {},
        createSoftBody: vi.fn(),
        removeSoftBody: vi.fn(),
        setSoftBodyMaterial: vi.fn(),
        setSoftBodyVolumeFactor: vi.fn(),
      };
      const manager = new DeformableManager(host as never);
      const hasResourceSpy = vi.spyOn(world, 'hasResource');
      manager.sync(world, GlobalTransform);
      expect(hasResourceSpy).toHaveBeenCalledTimes(0);

      // Spawning a disabled Deformable entity still runs the authoritative query without creating records.
      world.components.register(Cloth).unwrap();
      world
        .spawn(
          { component: GlobalTransform, data: {} },
          { component: Deformable, data: { enabled: false } },
          { component: Cloth, data: { asset: 0 as never } },
        )
        .unwrap();
      manager.sync(world, GlobalTransform);
      expect(hasResourceSpy).toHaveBeenCalledTimes(0);
    } finally {
      release();
    }
  });

  it('updates FXP1 collider poses in place with detached getters on translate and rotate', () => {
    registerNativePhysicsHost(createEmptyFxp1Host());
    setPhysicsBackendPreference('native');
    const rapier = getFxp1Rapier3DModule();
    const pw = createRapier3DPhysicsWorld(rapier);
    const world = new World({});
    world.components.register(Transform).unwrap();
    world.components.register(GlobalTransform).unwrap();
    const release = registerPhysicsComponents(world);
    world.insertResource(PhysicsWorldResource, pw);
    try {
      const raw = pw.raw as {
        createRigidBody(desc: unknown): {
          handle: number;
          userData: unknown;
          numColliders(): number;
          collider(i: number): {
            translation(): { x: number; y: number; z: number };
            rotation(): { x: number; y: number; z: number; w: number };
          };
          setTranslation(p: { x: number; y: number; z: number }, wake: boolean): void;
        };
        createCollider(desc: unknown, body: unknown): unknown;
      };
      const body = raw.createRigidBody(rapier.RigidBodyDesc.kinematicPositionBased());
      body.userData = 1;
      raw.createCollider(rapier.ColliderDesc.ball(0.5).setTranslation(1, 0, 0), body);

      translateAttachedColliders3DScalars(body as never, 2, 3, 4);
      const t = body.collider(0).translation();
      expect(t.x).toBeCloseTo(3, 5);
      expect(t.y).toBeCloseTo(3, 5);
      expect(t.z).toBeCloseTo(4, 5);
      t.x = -123;
      expect(body.collider(0).translation().x).toBeCloseTo(3, 5);

      // Rotate 90° around Y: local offset (1,0,0) -> (0,0,-1).
      const half = Math.PI * 0.25;
      rotateAttachedColliders3DScalars(body as never, 0, Math.sin(half), 0, Math.cos(half));
      const rPos = body.collider(0).translation();
      expect(rPos.x).toBeCloseTo(0, 5);
      expect(rPos.z).toBeCloseTo(-1, 5);
      const rRot = body.collider(0).rotation();
      expect(rRot.y).toBeCloseTo(Math.sin(half), 5);
      expect(rRot.w).toBeCloseTo(Math.cos(half), 5);
    } finally {
      release();
      pw.dispose();
      registerNativePhysicsHost(undefined);
      setPhysicsBackendPreference('auto');
    }
  });

  it('excludes 0, 1, 2, and 9+ entities cleanly in raycast on WASM backend', async () => {
    setPhysicsBackendPreference('wasm');
    const rapier = await loadRapier3D();
    if ('code' in rapier) throw rapier;
    const pw = createRapier3DPhysicsWorld(rapier);
    try {
      for (let i = 1; i <= 10; i++) {
        pw.ensureBody(
          i,
          {
            position: { x: 0, y: 0, z: -i },
            rotation: { x: 0, y: 0, z: 0, w: 1 },
            scale: { x: 1, y: 1, z: 1 },
          },
          { type: 0, mass: 0, linearDamping: 0, angularDamping: 0, gravityScale: 1, ccdEnabled: 0 },
          {
            shape: ColliderShapeValue.cuboid,
            mesh: 0 as never,
            halfExtents: [0.4, 0.4, 0.4],
            radius: 0.5,
            halfHeight: 0.5,
            friction: 0.5,
            restitution: 0,
            density: 1,
            isSensor: false,
            collisionGroups: 0x0001_ffff,
            solverGroups: 0xffff_ffff,
          },
        );
      }
      pw.step(1 / 60);
      expect(pw.raycast([0, 0, 0], [0, 0, -1], 20)?.entity).toBe(1);
      expect(
        pw.raycast([0, 0, 0], [0, 0, -1], 20, undefined, { excludeEntities: [] })?.entity,
      ).toBe(1);
      expect(
        pw.raycast([0, 0, 0], [0, 0, -1], 20, undefined, { excludeEntities: [1] })?.entity,
      ).toBe(2);
      expect(
        pw.raycast([0, 0, 0], [0, 0, -1], 20, undefined, { excludeEntities: [1, 2] })?.entity,
      ).toBe(3);
      expect(
        pw.raycast([0, 0, 0], [0, 0, -1], 20, undefined, {
          excludeEntities: [1, 2, 3, 4, 5, 6, 7, 8, 9],
        })?.entity,
      ).toBe(10);
      expect(
        pw.raycast([0, 0, 0], [0, 0, -1], 20, undefined, {
          excludeEntities: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
        }),
      ).toBeUndefined();
    } finally {
      pw.dispose();
    }
  }, 20_000);

  it('skips DeformableManager queries when Deformable has never mutated and limits scans to mutated kinds', () => {
    const world = new World({});
    world.components.register(GlobalTransform).unwrap();
    const release = registerPhysicsComponents(world);
    try {
      const manager = new DeformableManager({
        raw: {},
        createSoftBody: vi.fn(),
        removeSoftBody: vi.fn(),
        setSoftBodyMaterial: vi.fn(),
        setSoftBodyVolumeFactor: vi.fn(),
      } as never);
      const querySpy = vi.spyOn(world, 'query');
      manager.sync(world, GlobalTransform);
      expect(querySpy).toHaveBeenCalledTimes(0);

      world.components.register(Cloth).unwrap();
      world
        .spawn(
          { component: GlobalTransform, data: {} },
          { component: Deformable, data: { enabled: false } },
          { component: Cloth, data: { asset: 0 as never } },
        )
        .unwrap();
      manager.sync(world, GlobalTransform);
      // Only Cloth query runs; Flesh has epoch 0 and is skipped.
      expect(querySpy).toHaveBeenCalledTimes(1);
    } finally {
      release();
    }
  });

  it('reuses unchanged kinematic character position only when requested and handles parented pure-translation fast path', () => {
    const world = new World({});
    world.components.register(Transform).unwrap();
    world.components.register(GlobalTransform).unwrap();
    world.components.register(ChildOf).unwrap();
    const release = registerPhysicsComponents(world);
    const releaseProp = registerPropagateTransforms(world);
    try {
      const parent = world.spawn({ component: Transform, data: { pos: [10, 20, 30] } }).unwrap();
      const child = world
        .spawn(
          { component: Transform, data: { pos: [1, 2, 3] } },
          { component: ChildOf, data: { parent } },
          { component: RigidBody, data: { type: RigidBodyTypeValue.kinematic } },
        )
        .unwrap();
      world.update(1 / 60);
      const matrixScratch = new Float32Array(16);
      const state = {
        world,
        transformComponent: Transform,
        globalTransformComponent: GlobalTransform,
        projection: { changed: () => false },
        matrixScratch,
      };
      const row = {
        entity: child,
        has: (c: unknown) => c === RigidBody || c === CharacterController || c === ChildOf,
        get: (c: unknown) =>
          c === RigidBody
            ? {
                type: RigidBodyTypeValue.kinematic,
                mass: 1,
                linearDamping: 0,
                angularDamping: 0,
                gravityScale: 1,
                ccdEnabled: 0,
              }
            : c === CharacterController
              ? { offset: 0.01 }
              : { parent },
      };
      const first = readPhysicsSyncDescriptor(row as never, state as never, undefined, false);
      expect(first?.transform.position).toEqual({ x: 11, y: 22, z: 33 });

      world.set(parent, Transform, { pos: [100, 200, 300] }).unwrap();
      world.update(1 / 60);
      const reused = readPhysicsSyncDescriptor(row as never, state as never, first, true);
      expect(reused).toBe(first);
      expect(reused?.transform.position).toEqual({ x: 11, y: 22, z: 33 });

      const fresh = readPhysicsSyncDescriptor(row as never, state as never, first, false);
      expect(fresh?.transform.position).toEqual({ x: 101, y: 202, z: 303 });

      // Rotated parent falls back to mat4.decompose.
      const q = quat.fromEuler(quat.create(), 0, Math.PI * 0.5, 0);
      world.set(parent, Transform, { pos: [0, 0, 0], quat: [q[0], q[1], q[2], q[3]] }).unwrap();
      world.update(1 / 60);
      const rotated = readPhysicsSyncDescriptor(row as never, state as never, undefined, false);
      expect(rotated?.transform.rotation.y).toBeCloseTo(q[1] as number, 5);
    } finally {
      releaseProp();
      release();
    }
  });

  it('keeps empty contact/residency guards, frozen contact observations, frozen movement defaults, and FXP1 raycast exclusions', () => {
    // Empty drains and residency validation succeed with no work.
    const grouped = new GroupedContactEvents();
    const emit = vi.fn();
    grouped.drain(1 / 60, emit);
    expect(emit).toHaveBeenCalledTimes(0);

    const staticTrans = new StaticContactTransitions();
    const restore = vi.fn();
    staticTrans.reconcile({} as never, restore);
    expect(restore).toHaveBeenCalledTimes(0);

    const residency = new StaticPhysicsResidency({ check: () => {} } as never);
    residency.validateSources({} as never);

    // Default characterMovementOptions are frozen and identical; invalid options still throw.
    const defaults = characterMovementOptions(undefined);
    expect(Object.isFrozen(defaults)).toBe(true);
    expect(characterMovementOptions(undefined)).toBe(defaults);
    expect(() => characterMovementOptions({ deltaTime: -1 })).toThrow();

    // readContactObservation returns frozen exact shapes for none, point-only, normal-only, and both.
    const makeRaw = (
      solver: boolean,
      c: { x: number; y: number; z: number } | null,
      n: { x: number; y: number; z: number } | null,
    ) => ({
      getCollider: (h: number) => ({ handle: h }),
      contactPair: (_a: unknown, _b: unknown, cb: (m: unknown, flipped: boolean) => void) => {
        cb(
          {
            numSolverContacts: () => (solver ? 1 : 0),
            numContacts: () => 0,
            solverContactPoint: () => c,
            normal: () => n,
          },
          false,
        );
      },
    });
    const baseObs = {
      entityA: 1,
      entityB: 2,
      kind: 'collision' as const,
      phase: 'enter' as const,
      time: 0,
    };
    const none = readContactObservation(
      makeRaw(false, null, null) as never,
      { ShapeType: {} } as never,
      baseObs,
      1,
      2,
    );
    expect(Object.isFrozen(none)).toBe(true);
    expect('point' in none).toBe(false);
    expect('normal' in none).toBe(false);

    const pOnly = readContactObservation(
      makeRaw(true, { x: 1, y: 2, z: 3 }, null) as never,
      { ShapeType: {} } as never,
      baseObs,
      1,
      2,
    );
    expect(Object.isFrozen(pOnly)).toBe(true);
    expect(pOnly.point).toEqual([1, 2, 3]);
    expect('normal' in pOnly).toBe(false);

    const nOnly = readContactObservation(
      makeRaw(true, null, { x: 0, y: 1, z: 0 }) as never,
      { ShapeType: {} } as never,
      baseObs,
      1,
      2,
    );
    expect(Object.isFrozen(nOnly)).toBe(true);
    expect('point' in nOnly).toBe(false);
    expect(nOnly.normal).toEqual([0, 1, 0]);

    const both = readContactObservation(
      makeRaw(true, { x: 1, y: 2, z: 3 }, { x: 0, y: 1, z: 0 }) as never,
      { ShapeType: {} } as never,
      baseObs,
      1,
      2,
    );
    expect(Object.isFrozen(both)).toBe(true);
    expect(both.point).toEqual([1, 2, 3]);
    expect(both.normal).toEqual([0, 1, 0]);

    // FXP1 raycast 0-exclude, empty exclude, and 1-exclude including miss.
    const host: NativePhysicsCAbiHost = {
      physicsCreateWorld: () => 1n,
      physicsDisposeWorld: () => {},
      physicsExecBatchFxp1: () => {
        const buf = new ArrayBuffer(32);
        const dv = new DataView(buf);
        dv.setUint32(0, FXPR_MAGIC, true);
        dv.setUint16(4, FXPR_VERSION, true);
        return new Uint8Array(buf);
      },
      physicsQueryFxp1: (_w, qBytes) => {
        const qdv = new DataView(qBytes.buffer, qBytes.byteOffset, qBytes.byteLength);
        const op = qdv.getUint16(16, true);
        const exclLen = qdv.getUint32(64, true);
        const buf = new ArrayBuffer(16 + 8 + 40);
        const dv = new DataView(buf);
        dv.setUint32(0, FXQR_MAGIC, true);
        dv.setUint16(4, FXQR_VERSION, true);
        dv.setUint32(8, 1, true);
        dv.setUint32(12, buf.byteLength, true);
        dv.setUint16(16, op, true);
        dv.setUint32(20, 40, true);
        if (exclLen === 0) {
          dv.setUint32(24, 1, true);
          dv.setUint32(32, 1, true);
          dv.setFloat32(36, 3.0, true);
          dv.setFloat32(52, 0, true);
          dv.setFloat32(56, 1, true);
          dv.setFloat32(60, 0, true);
        }
        return new Uint8Array(buf);
      },
      physicsSnapshot: () => new Uint8Array(0),
      physicsRestore: () => true,
      physicsCapabilitiesJson: () => '{}',
    };
    registerNativePhysicsHost(host);
    setPhysicsBackendPreference('native');
    const pw = createRapier3DPhysicsWorld(getFxp1Rapier3DModule());
    try {
      pw.ensureBody(
        1,
        {
          position: { x: 0, y: 0, z: -3 },
          rotation: { x: 0, y: 0, z: 0, w: 1 },
          scale: { x: 1, y: 1, z: 1 },
        },
        { type: 0, mass: 0, linearDamping: 0, angularDamping: 0, gravityScale: 1, ccdEnabled: 0 },
        {
          shape: ColliderShapeValue.cuboid,
          mesh: 0 as never,
          halfExtents: [0.5, 0.5, 0.5],
          radius: 0.5,
          halfHeight: 0.5,
          friction: 0.5,
          restitution: 0,
          density: 1,
          isSensor: false,
          collisionGroups: 0x0001_ffff,
          solverGroups: 0xffff_ffff,
        },
      );
      const hit0 = pw.raycast([0, 0, 0], [0, 0, -1], 10);
      expect(hit0?.entity).toBe(1);
      expect(hit0?.timeOfImpact).toBeCloseTo(3.0, 5);
      expect(hit0?.normal).toEqual(vec3.create(0, 1, 0));
      expect(
        pw.raycast([0, 0, 0], [0, 0, -1], 10, undefined, { excludeEntities: [] })?.entity,
      ).toBe(1);
      expect(
        pw.raycast([0, 0, 0], [0, 0, -1], 10, undefined, { excludeEntities: [1] }),
      ).toBeUndefined();
    } finally {
      pw.dispose();
      registerNativePhysicsHost(undefined);
      setPhysicsBackendPreference('auto');
    }
  });

  it('keeps FXP1 character moves, jumps, teleports, respawns, and failed syncs authoritative', () => {
    const kccDelta = { x: 1, y: 0, z: 0 };
    let failColliderWrite = false;
    const host: NativePhysicsCAbiHost = {
      physicsCreateWorld: () => 1n,
      physicsDisposeWorld: () => {},
      physicsExecBatchFxp1: () => {
        const buf = new ArrayBuffer(32);
        const dv = new DataView(buf);
        dv.setUint32(0, FXPR_MAGIC, true);
        dv.setUint16(4, FXPR_VERSION, true);
        return new Uint8Array(buf);
      },
      physicsQueryFxp1: (_w, qBytes) => {
        const qdv = new DataView(qBytes.buffer, qBytes.byteOffset, qBytes.byteLength);
        const op = qdv.getUint16(16, true);
        const buf = new ArrayBuffer(16 + 8 + 44);
        const dv = new DataView(buf);
        dv.setUint32(0, FXQR_MAGIC, true);
        dv.setUint16(4, FXQR_VERSION, true);
        dv.setUint32(8, 1, true);
        dv.setUint32(12, buf.byteLength, true);
        dv.setUint16(16, op, true);
        dv.setUint32(20, 44, true);
        dv.setFloat32(24, kccDelta.x, true);
        dv.setFloat32(28, kccDelta.y, true);
        dv.setFloat32(32, kccDelta.z, true);
        dv.setUint32(36, 1, true);
        return new Uint8Array(buf);
      },
      physicsSnapshot: () => new Uint8Array(0),
      physicsRestore: () => true,
      physicsCapabilitiesJson: () => '{}',
    };
    registerNativePhysicsHost(host);
    setPhysicsBackendPreference('native');
    const pw = createRapier3DPhysicsWorld(getFxp1Rapier3DModule());
    const world = new World({});
    world.components.register(Transform).unwrap();
    world.components.register(GlobalTransform).unwrap();
    world.components.register(ChildOf).unwrap();
    const release = registerPhysicsComponents(world);
    const releaseProp = registerPropagateTransforms(world);
    pw.setMoveContext(world, Transform);
    const origEnsure = pw.ensureBody.bind(pw);
    try {
      const charEntity = world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 0] } },
          { component: RigidBody, data: { type: RigidBodyTypeValue.kinematic } },
          {
            component: Collider,
            data: { shape: ColliderShapeValue.cuboid, halfExtents: [0.5, 0.5, 0.5], friction: 0.5 },
          },
          { component: CharacterController, data: { offset: 0.02 } },
        )
        .unwrap();
      world.update(1 / 60);
      pw._syncFromEcs(world, Transform, GlobalTransform);

      // Authoritative FXP1 moveAndSlide runs through Fxp1World + Fxp1CharacterController + Fxp1Collider.
      const moved = pw.moveAndSlide(charEntity, [1, 0, 0]);
      expect(moved).toEqual(vec3.create(1, 0, 0));
      expect(world.get(charEntity, Transform).unwrap().pos).toEqual(new Float32Array([1, 0, 0]));

      // Transform-only jump does not overwrite kinematic character body pose.
      world.set(charEntity, Transform, { pos: [50, 0, 0] }).unwrap();
      world.update(1 / 60);
      pw._syncFromEcs(world, Transform, GlobalTransform);
      expect(pw.bodyForEntity(charEntity).translation()).toEqual({ x: 1, y: 0, z: 0 });

      // Config mutation (Collider edit) immediately reads live Transform.pos instead of stale accepted position.
      const syncPoseSpy = vi.spyOn(pw, 'syncAuthoredPose');
      world
        .set(charEntity, Collider, {
          shape: ColliderShapeValue.cuboid,
          halfExtents: [0.5, 0.5, 0.5],
          friction: 0.8,
        })
        .unwrap();
      world.update(1 / 60);
      pw._syncFromEcs(world, Transform, GlobalTransform);
      expect(syncPoseSpy).toHaveBeenCalledTimes(1);
      expect(syncPoseSpy.mock.calls[0]?.[1].position).toEqual({ x: 50, y: 0, z: 0 });

      // Failed Collider mutation leaves batch unaccepted and retry reads the latest live Transform.pos.
      syncPoseSpy.mockClear();
      world
        .set(charEntity, Collider, {
          shape: ColliderShapeValue.trimesh,
          mesh: 0 as never,
          friction: 0.8,
        })
        .unwrap();
      world.update(1 / 60);
      expect(() => pw._syncFromEcs(world, Transform, GlobalTransform)).toThrow();
      world.set(charEntity, Transform, { pos: [60, 0, 0] }).unwrap();
      world
        .set(charEntity, Collider, {
          shape: ColliderShapeValue.cuboid,
          halfExtents: [0.5, 0.5, 0.5],
          friction: 0.9,
        })
        .unwrap();
      world.update(1 / 60);
      pw._syncFromEcs(world, Transform, GlobalTransform);
      expect(syncPoseSpy).toHaveBeenCalledTimes(1);
      expect(syncPoseSpy.mock.calls[0]?.[1].position).toEqual({ x: 60, y: 0, z: 0 });
      syncPoseSpy.mockRestore();

      // Teleport advances body and ECS Transform without snapping back on subsequent sync.
      pw.teleport(charEntity, [20, 30, 40]);
      world.update(1 / 60);
      pw._syncFromEcs(world, Transform, GlobalTransform);
      expect(pw.bodyForEntity(charEntity).translation()).toEqual({ x: 20, y: 30, z: 40 });
      expect(world.get(charEntity, Transform).unwrap().pos).toEqual(new Float32Array([20, 30, 40]));

      // Direct removeEntity + rebuild reads live Transform.pos.
      pw.removeEntity(charEntity);
      world.set(charEntity, Transform, { pos: [7, 8, 9] }).unwrap();
      world.update(1 / 60);
      pw._syncFromEcs(world, Transform, GlobalTransform);
      expect(pw.bodyForEntity(charEntity).translation()).toEqual({ x: 7, y: 8, z: 9 });

      // Despawn + respawn on the same slot index reads the new entity's live Transform.pos.
      world.despawn(charEntity).unwrap();
      const respawned = world
        .spawn(
          { component: Transform, data: { pos: [-3, 4, -5] } },
          { component: RigidBody, data: { type: RigidBodyTypeValue.kinematic } },
          {
            component: Collider,
            data: { shape: ColliderShapeValue.cuboid, halfExtents: [0.5, 0.5, 0.5], friction: 0.5 },
          },
          { component: CharacterController, data: { offset: 0.02 } },
        )
        .unwrap();
      world.update(1 / 60);
      pw._syncFromEcs(world, Transform, GlobalTransform);
      expect(pw.bodyForEntity(respawned).translation()).toEqual({ x: -3, y: 4, z: -5 });

      // Failed publication leaves batch unaccepted and does not poison accepted state on retry.
      const failingEntity = world
        .spawn(
          { component: Transform, data: { pos: [11, 12, 13] } },
          { component: RigidBody, data: { type: RigidBodyTypeValue.kinematic } },
          {
            component: Collider,
            data: { shape: ColliderShapeValue.cuboid, halfExtents: [0.5, 0.5, 0.5], friction: 0.5 },
          },
          { component: CharacterController, data: { offset: 0.02 } },
        )
        .unwrap();
      pw.ensureBody = (...args) => {
        if (failColliderWrite && args[0] === failingEntity) {
          throw new Error('injected ensureBody failure');
        }
        return origEnsure(...args);
      };
      failColliderWrite = true;
      world.update(1 / 60);
      expect(() => pw._syncFromEcs(world, Transform, GlobalTransform)).toThrow(
        'injected ensureBody failure',
      );
      expect(pw.hasBody(failingEntity)).toBe(false);

      failColliderWrite = false;
      world.set(failingEntity, Transform, { pos: [14, 15, 16] }).unwrap();
      world.update(1 / 60);
      pw._syncFromEcs(world, Transform, GlobalTransform);
      expect(pw.bodyForEntity(failingEntity).translation()).toEqual({ x: 14, y: 15, z: 16 });
    } finally {
      pw.ensureBody = origEnsure;
      releaseProp();
      release();
      pw.dispose();
      registerNativePhysicsHost(undefined);
      setPhysicsBackendPreference('auto');
    }
  });
});
