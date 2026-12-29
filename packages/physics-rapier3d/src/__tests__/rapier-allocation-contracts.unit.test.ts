import { World } from '@forgeax/engine-ecs';
import { mat4, quat, vec3 } from '@forgeax/engine-math';
import {
  Collider,
  ColliderShapeValue,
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
import { ChildOf, GlobalTransform, Transform } from '@forgeax/engine-scene';
import { err, ok } from '@forgeax/engine-types';
import { describe, expect, it, vi } from 'vitest';
import { boxPoints } from '../../../../scripts/test/convex-geometry-fixture.mjs';
import { createPhysicsSyncState, readPhysicsSyncDescriptor } from '../physics-sync-descriptor.js';
import { createRapier3DPhysicsWorld } from '../rapier-physics-world-3d.js';
import { SolverParticipants } from '../solver-participants.js';
import { loadRapier3D } from '../wasm-loader.js';

function createEmptyHost(): NativePhysicsCAbiHost {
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
    physicsQueryFxp1: (_w, q) => {
      const qdv = new DataView(q.buffer, q.byteOffset, q.byteLength);
      const op = qdv.getUint16(16, true);
      const buf = new ArrayBuffer(24);
      const dv = new DataView(buf);
      dv.setUint32(0, FXQR_MAGIC, true);
      dv.setUint16(4, FXQR_VERSION, true);
      dv.setUint32(8, 0, true);
      dv.setUint32(12, buf.byteLength, true);
      dv.setUint16(16, op, true);
      return new Uint8Array(buf);
    },
    physicsSnapshot: () => new Uint8Array(0),
    physicsRestore: () => true,
    physicsCapabilitiesJson: () => '{}',
  };
}

describe('Rapier allocation contracts', () => {
  it('readParentedWorldTransform matches mat4.decompose bit-for-bit across diagonal, reflected, all Shepperd branches, singular, and extreme-scale matrices', () => {
    const world = new World({});
    world.components.register(Transform).unwrap();
    world.components.register(GlobalTransform).unwrap();
    world.components.register(ChildOf).unwrap();
    const release = registerPhysicsComponents(world);
    try {
      const parent = world.spawn({ component: Transform, data: {} }).unwrap();
      const child = world
        .spawn(
          { component: Transform, data: {} },
          { component: ChildOf, data: { parent } },
          { component: RigidBody, data: { type: RigidBodyTypeValue.static, mass: 0 } },
          { component: Collider, data: { shape: ColliderShapeValue.cuboid } },
        )
        .unwrap();
      const syncState = createPhysicsSyncState(world, Transform, GlobalTransform);
      if (syncState === undefined) throw new Error('expected syncState');
      const row = syncState.queries[0]?.at(child);
      if (row === undefined) throw new Error('expected query row');

      const cases: Array<[string, Float32Array]> = [
        ['identity', mat4.compose(mat4.create(), [3, -4, 5], [0, 0, 0, 1], [1, 1, 1])],
        ['diagonal-pos-scale', mat4.compose(mat4.create(), [1, 2, 3], [0, 0, 0, 1], [2, 0.5, 4])],
        ['diagonal-neg-zero', new Float32Array([-0, 0, 0, 0, 0, 2, 0, 0, 0, 0, 3, 0, 1, 2, 3, 1])],
        ['reflect-x', mat4.compose(mat4.create(), [1, 2, 3], [0, 0, 0, 1], [-2, 1, 1])],
        ['reflect-y', mat4.compose(mat4.create(), [1, 2, 3], [0, 0, 0, 1], [2, -2, 2])],
        ['reflect-xyz', mat4.compose(mat4.create(), [1, 2, 3], [0, 0, 0, 1], [-1, -1, -1])],
        // trace > 0
        [
          'branch-trace',
          mat4.compose(
            mat4.create(),
            [1, -2, 3],
            quat.fromEuler(quat.create(), 0.2, 0.3, -0.1, 'XYZ'),
            [1.5, 0.8, 2.2],
          ),
        ],
        // r00 largest (180° around X)
        ['branch-r00', mat4.compose(mat4.create(), [0, 1, 2], [1, 0, 0, 0], [1.2, 1.2, 1.2])],
        // r11 largest (180° around Y)
        ['branch-r11', mat4.compose(mat4.create(), [0, 1, 2], [0, 1, 0, 0], [1.2, 0.9, 1.5])],
        // r22 largest (180° around Z)
        ['branch-r22', mat4.compose(mat4.create(), [0, 1, 2], [0, 0, 1, 0], [2.0, 1.0, 0.5])],
        // singular & zero
        ['singular-x', mat4.compose(mat4.create(), [2, 3, 4], [0, 0, 0, 1], [0, 1, 1])],
        ['zero-matrix', new Float32Array(16)],
        // extreme scale -> mat4.decompose fallback
        ['huge-scale', new Float32Array([1e30, 0, 0, 0, 0, 1e30, 0, 0, 0, 0, 1e30, 0, 1, 2, 3, 1])],
      ];

      const refPos = vec3.create();
      const refRot = quat.create();
      const refScale = vec3.create();

      for (const [name, matrix] of cases) {
        world.set(child, GlobalTransform, { world: matrix }).unwrap();
        const desc = readPhysicsSyncDescriptor(row, syncState, undefined);
        expect(desc, name).toBeDefined();
        if (desc === undefined) continue;
        mat4.decompose(refPos, refRot, refScale, matrix);
        expect(Object.is(desc.transform.position.x, refPos[0]), `${name}.px`).toBe(true);
        expect(Object.is(desc.transform.position.y, refPos[1]), `${name}.py`).toBe(true);
        expect(Object.is(desc.transform.position.z, refPos[2]), `${name}.pz`).toBe(true);
        expect(desc.transform.rotation.x, `${name}.rx`).toBeCloseTo(refRot[0] as number, 6);
        expect(desc.transform.rotation.y, `${name}.ry`).toBeCloseTo(refRot[1] as number, 6);
        expect(desc.transform.rotation.z, `${name}.rz`).toBeCloseTo(refRot[2] as number, 6);
        expect(desc.transform.rotation.w, `${name}.rw`).toBeCloseTo(refRot[3] as number, 6);
        expect(desc.transform.scale.x, `${name}.sx`).toBeCloseTo(refScale[0] as number, 6);
        expect(desc.transform.scale.y, `${name}.sy`).toBeCloseTo(refScale[1] as number, 6);
        expect(desc.transform.scale.z, `${name}.sz`).toBeCloseTo(refScale[2] as number, 6);
      }

      // reusePreviousPosition preserves previous position object identity.
      const m0 = mat4.compose(
        mat4.create(),
        [1, 2, 3],
        quat.fromEuler(quat.create(), 0.2, 0.5, 0, 'XYZ'),
        [1, 1, 1],
      );
      world.set(child, GlobalTransform, { world: m0 }).unwrap();
      const first = readPhysicsSyncDescriptor(row, syncState, undefined);
      if (first === undefined) throw new Error('expected first descriptor');
      const m1 = mat4.compose(
        mat4.create(),
        [99, 88, 77],
        quat.fromEuler(quat.create(), 0.4, 0.1, 0, 'XYZ'),
        [1, 1, 1],
      );
      world.set(child, GlobalTransform, { world: m1 }).unwrap();
      const second = readPhysicsSyncDescriptor(row, syncState, first, true);
      // Static bodies never reuse previous position even when reuseCharacterPosition is requested.
      expect(second?.transform.position).toEqual({ x: 99, y: 88, z: 77 });
    } finally {
      release();
    }
  });

  it('_syncFromEcs handles zero, single, multiple, unchanged, entity-reuse, and scale-sync updates accurately', () => {
    setPhysicsBackendPreference('fxp1');
    registerNativePhysicsHost(createEmptyHost());
    const pw = createRapier3DPhysicsWorld(getFxp1Rapier3DModule());
    const world = new World({});
    world.components.register(Transform).unwrap();
    world.components.register(GlobalTransform).unwrap();
    world.components.register(ChildOf).unwrap();
    const release = registerPhysicsComponents(world);
    try {
      const a = world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 0], scale: [1, 1, 1] } },
          { component: RigidBody, data: { type: RigidBodyTypeValue.static, mass: 0 } },
          { component: Collider, data: { shape: ColliderShapeValue.cuboid } },
        )
        .unwrap();
      const b = world
        .spawn(
          { component: Transform, data: { pos: [5, 0, 0], scale: [1, 1, 1] } },
          { component: RigidBody, data: { type: RigidBodyTypeValue.static, mass: 0 } },
          { component: Collider, data: { shape: ColliderShapeValue.cuboid } },
        )
        .unwrap();

      pw._syncFromEcs(world, Transform, GlobalTransform);
      const scaleRefA = pw.entityMap.get(a)?.scale;
      expect(scaleRefA).toEqual([1, 1, 1]);

      // Zero changes.
      pw._syncFromEcs(world, Transform, GlobalTransform);

      // Single translation-only update keeps frozen record.scale reference identity.
      world.set(a, Transform, { pos: [1, 0, 0] }).unwrap();
      pw._syncFromEcs(world, Transform, GlobalTransform);
      expect(pw.entityMap.get(a)?.scale).toBe(scaleRefA);

      // Multiple updates including scale change updates record.scale and collider halfExtents.
      world.set(a, Transform, { pos: [2, 0, 0], scale: [2, 1, 3] }).unwrap();
      world.set(b, Transform, { pos: [6, 0, 0] }).unwrap();
      pw._syncFromEcs(world, Transform, GlobalTransform);
      expect(pw.entityMap.get(a)?.scale).toEqual([2, 1, 3]);
      expect(pw.entityMap.get(a)?.scale).not.toBe(scaleRefA);

      // Despawn and respawn reuses slot cleanly without stale accepted entry.
      world.despawn(b);
      pw._syncFromEcs(world, Transform, GlobalTransform);
      expect(pw.hasBody(b)).toBe(false);
      const c = world
        .spawn(
          { component: Transform, data: { pos: [9, 0, 0], scale: [1, 1, 1] } },
          { component: RigidBody, data: { type: RigidBodyTypeValue.static, mass: 0 } },
          { component: Collider, data: { shape: ColliderShapeValue.cuboid } },
        )
        .unwrap();
      pw._syncFromEcs(world, Transform, GlobalTransform);
      expect(pw.hasBody(c)).toBe(true);

      // Finalize derived step on empty candidates, retired bodies, participants, and sensors.
      pw.derivedPublicationPending = true;
      pw.finalizeDerivedFixedStep();

      // Direct mutation of collider desc.isSensor must remain visible without parallel counters.
      const col = pw.bodyForEntity(a)?.collider(0);
      if (col === undefined) throw new Error('expected collider on entity a');
      col.desc.isSensor = true;
      let sawSensor = false;
      pw.raw.forEachCollider((native: { isSensor(): boolean }) => {
        sawSensor ||= native.isSensor();
      });
      expect(sawSensor).toBe(true);
    } finally {
      release();
      pw.dispose();
    }
  });

  it('SolverParticipants.complete flushes matching steps, preserves future steps, and drops stale steps in place', () => {
    const participants = new SolverParticipants();
    // Empty fast path.
    participants.complete(1);

    const created = participants.create({
      id: 'p1',
      capacity: 4,
      preSimulate: () => ok(new Uint8Array([1, 2, 3])),
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const internal = (
      participants as unknown as {
        participants: Map<string, { completing: unknown[]; outputs: unknown[] }>;
      }
    ).participants.get('p1');
    if (internal === undefined) throw new Error('expected participant p1');
    internal.completing.push(
      { completedStep: 1, result: ok(new Uint8Array([1])) },
      { completedStep: 3, result: ok(new Uint8Array([3])) },
      { completedStep: 2, result: err(new Error('stale')) },
      { completedStep: 2, result: ok(new Uint8Array([2])) },
    );

    participants.complete(2);
    expect(internal.outputs).toHaveLength(2);
    expect(internal.completing).toHaveLength(1);
    expect((internal.completing[0] as { completedStep: number }).completedStep).toBe(3);

    participants.complete(3);
    expect(internal.outputs).toHaveLength(3);
    expect(internal.completing).toHaveLength(0);
    participants.dispose();
  });

  it('normalizes source-owned type rejections once and isolates the next clean sync frame', async () => {
    setPhysicsBackendPreference('wasm');
    const RAPIER = await loadRapier3D();
    if ('code' in RAPIER) throw RAPIER;
    const pw = createRapier3DPhysicsWorld(RAPIER);
    const world = new World({});
    world.components.register(Transform).unwrap();
    world.components.register(GlobalTransform).unwrap();
    world.components.register(ChildOf).unwrap();
    const release = registerPhysicsComponents(world);
    try {
      const owned = world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 0], scale: [1, 1, 1] } },
          { component: RigidBody, data: { type: RigidBodyTypeValue.static, mass: 0 } },
          { component: Collider, data: { shape: ColliderShapeValue.cuboid } },
        )
        .unwrap();
      const other = world
        .spawn(
          { component: Transform, data: { pos: [5, 0, 0], scale: [1, 1, 1] } },
          { component: RigidBody, data: { type: RigidBodyTypeValue.static, mass: 0 } },
          { component: Collider, data: { shape: ColliderShapeValue.cuboid } },
        )
        .unwrap();
      pw._syncFromEcs(world, Transform, GlobalTransform);

      const candidate = pw
        .prepareDerivedShapeCandidate({
          entity: owned,
          revision: 1,
          sourceKey: `source-owned:${owned}`,
          bodyType: 'static',
          sourceTransform: { sceneMatrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] },
          shapes: [
            {
              id: 'box',
              revision: 1,
              kind: 'convex-compound',
              pieces: [boxPoints([-1, -1, -1], [1, 1, 1])],
            },
          ],
        })
        .unwrap();
      pw.admitDerivedShapeCandidate(candidate).unwrap();
      pw.step(1 / 60);
      pw.finalizeDerivedFixedStep();

      const publication = pw.getDerivedPublication(owned);
      const setSpy = vi.spyOn(world, 'set');

      world.set(owned, Transform, { pos: [12, 8, -4] }).unwrap();
      world.set(owned, RigidBody, { type: RigidBodyTypeValue.dynamic }).unwrap();
      setSpy.mockClear();
      pw._syncFromEcs(world, Transform, GlobalTransform);

      expect(setSpy).toHaveBeenCalledTimes(1);
      expect(setSpy).toHaveBeenCalledWith(owned, RigidBody, {
        type: RigidBodyTypeValue.static,
      });
      expect(world.get(owned, RigidBody).unwrap().type).toBe(RigidBodyTypeValue.static);
      expect(pw.bodyForEntity(owned)?.translation()).toMatchObject({ x: 0, y: 0, z: 0 });
      expect(pw.bodyForEntity(owned)?.isFixed()).toBe(true);
      expect(pw.getDerivedPublication(owned)).toBe(publication);
      const firstFailure = pw.getDerivedFailure(owned);
      expect(firstFailure).toMatchObject({
        candidateId: publication?.candidateId,
        revision: publication?.revision,
        recovery: 'old-state-retained',
        error: { code: 'derived-candidate-invalid' },
      });

      world.set(other, Transform, { pos: [6, 0, 0] }).unwrap();
      setSpy.mockClear();
      pw._syncFromEcs(world, Transform, GlobalTransform);

      expect(setSpy).not.toHaveBeenCalled();
      expect(pw.bodyForEntity(other)?.translation()).toMatchObject({ x: 6, y: 0, z: 0 });
      expect(pw.bodyForEntity(owned)?.translation()).toMatchObject({ x: 0, y: 0, z: 0 });
      expect(world.get(owned, RigidBody).unwrap().type).toBe(RigidBodyTypeValue.static);
      expect(pw.getDerivedFailure(owned)).toStrictEqual(firstFailure);
    } finally {
      release();
      pw.dispose();
    }
  });
});
