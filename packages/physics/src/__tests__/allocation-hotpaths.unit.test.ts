import { World } from '@forgeax/engine-ecs';
import { GlobalTransform, Transform } from '@forgeax/engine-scene';
import { Terrain } from '@forgeax/engine-terrain';
import { describe, expect, it, vi } from 'vitest';
import {
  addCollisionPair,
  removeCollisionPair,
  writebackCollisionPairs,
} from '../collision-pairs.js';
import {
  CharacterController,
  ColliderShapeValue,
  CollidingEntities,
  colliderShapeFromF32,
  RigidBody,
  RigidBodyTypeValue,
  readCharacterController,
  registerPhysicsComponents,
  rigidBodyTypeFromF32,
} from '../components.js';
import { Fxp1CharacterController } from '../fxp1/entities.js';
import { Fxp1ColliderDesc, Fxp1RigidBodyDesc } from '../fxp1/shapes-and-descs.js';
import { Fxp1World } from '../fxp1/world.js';
import {
  FXP1_OP,
  FXPQ_OP,
  FXPR_EVENT_KIND,
  FXPR_MAGIC,
  FXPR_SECTION,
  FXPR_VERSION,
  FXQR_MAGIC,
  FXQR_VERSION,
  FxprResponseReader,
  FxqrResponseReader,
} from '../fxp1-binary.js';
import {
  type NativePhysicsCAbiHost,
  registerNativePhysicsHost,
  setPhysicsBackendPreference,
} from '../fxp1-host.js';
import { Joint } from '../joint.js';
import { JointManager } from '../joint-manager.js';
import { createTerrainHeightfieldSync } from '../terrain-heightfield.js';

function buildFxpr(options: {
  errorCode?: number;
  poses?: number;
  events?: number;
  counters?: readonly number[];
  byteOffset?: number;
}): Uint8Array {
  const poses = options.poses ?? 0;
  const events = options.events ?? 0;
  const hasCounters = options.counters !== undefined;
  let mask = 0;
  let size = 32;
  if (poses > 0) {
    mask |= FXPR_SECTION.POSES;
    size += poses * 32;
  }
  if (events > 0) {
    mask |= FXPR_SECTION.EVENTS;
    size += events * 32;
  }
  if (hasCounters) {
    mask |= FXPR_SECTION.COUNTERS;
    size += 32;
  }
  const offset = options.byteOffset ?? 0;
  const raw = new ArrayBuffer(size + offset);
  const view = new DataView(raw, offset, size);
  view.setUint32(0, FXPR_MAGIC, true);
  view.setUint16(4, FXPR_VERSION, true);
  view.setUint16(6, options.errorCode ?? 0, true);
  view.setUint32(8, poses, true);
  view.setUint32(12, events, true);
  view.setUint32(16, 0, true);
  view.setUint32(20, 0, true);
  view.setUint32(24, mask, true);
  view.setUint32(28, 0, true);
  let cursor = 32 + poses * 32;
  for (let i = 0; i < events; i++) {
    view.setUint32(cursor, FXPR_EVENT_KIND.COLLISION_STARTED, true);
    view.setUint32(cursor + 4, 1, true);
    view.setUint32(cursor + 8, 2, true);
    cursor += 32;
  }
  if (options.counters) {
    for (let i = 0; i < 8; i++) view.setFloat32(cursor + i * 4, options.counters[i] ?? 0, true);
  }
  return new Uint8Array(raw, offset, size);
}

function createRecordingHost() {
  let upsertKccCount = 0;
  const lastExcluded: number[][] = [];
  const host: NativePhysicsCAbiHost = {
    physicsCreateWorld: () => 1n,
    physicsDisposeWorld: () => {},
    physicsExecBatchFxp1: (_w, cmdBytes) => {
      const dv = new DataView(cmdBytes.buffer, cmdBytes.byteOffset, cmdBytes.byteLength);
      const count = dv.getUint32(8, true);
      let cursor = 16;
      for (let i = 0; i < count; i++) {
        const op = dv.getUint16(cursor, true);
        const len = dv.getUint32(cursor + 4, true);
        if (op === FXP1_OP.UPSERT_KCC) upsertKccCount += 1;
        cursor += 8 + ((len + 3) & ~3);
      }
      return buildFxpr({});
    },
    physicsQueryFxp1: (_w, qBytes) => {
      const dv = new DataView(qBytes.buffer, qBytes.byteOffset, qBytes.byteLength);
      const op = dv.getUint16(16, true);
      if (op === FXPQ_OP.KCC_MOVE_AND_SLIDE) {
        const moveFlags = dv.getUint32(44, true);
        const excl: number[] = [];
        if ((moveFlags & 4) !== 0) {
          const exclLen = dv.getUint32(56, true);
          for (let i = 0; i < exclLen; i++) excl.push(dv.getUint32(64 + i * 4, true));
        }
        lastExcluded.push(excl);
        const buf = new ArrayBuffer(16 + 8 + 44);
        const out = new DataView(buf);
        out.setUint32(0, FXQR_MAGIC, true);
        out.setUint16(4, FXQR_VERSION, true);
        out.setUint32(8, 1, true);
        out.setUint32(12, buf.byteLength, true);
        out.setUint16(16, op, true);
        out.setUint32(20, 44, true);
        out.setFloat32(24, dv.getFloat32(32, true), true);
        out.setFloat32(28, dv.getFloat32(36, true), true);
        out.setFloat32(32, dv.getFloat32(40, true), true);
        out.setUint32(36, 1, true);
        return new Uint8Array(buf);
      }
      if (op === FXPQ_OP.RAYCAST) {
        const exclLen = dv.getUint32(64, true);
        const excl: number[] = [];
        for (let i = 0; i < exclLen; i++) excl.push(dv.getUint32(72 + i * 4, true));
        lastExcluded.push(excl);
        const buf = new ArrayBuffer(16 + 8 + 40);
        const out = new DataView(buf);
        out.setUint32(0, FXQR_MAGIC, true);
        out.setUint16(4, FXQR_VERSION, true);
        out.setUint32(8, 1, true);
        out.setUint32(12, buf.byteLength, true);
        out.setUint16(16, op, true);
        out.setUint32(20, 40, true);
        out.setUint32(24, 0, true);
        return new Uint8Array(buf);
      }
      const buf = new ArrayBuffer(16 + 8 + 8);
      const out = new DataView(buf);
      out.setUint32(0, FXQR_MAGIC, true);
      out.setUint16(4, FXQR_VERSION, true);
      out.setUint32(8, 1, true);
      out.setUint32(12, buf.byteLength, true);
      out.setUint16(16, op, true);
      out.setUint32(20, 8, true);
      return new Uint8Array(buf);
    },
    physicsSnapshot: () => new Uint8Array(0),
    physicsRestore: () => true,
    physicsCapabilitiesJson: () => '{}',
  };
  return {
    host,
    get upsertKccCount() {
      return upsertKccCount;
    },
    lastExcluded,
  };
}

describe('physics allocation hot-path contracts', () => {
  it('maps rigid body types and collider shapes without closure allocations', () => {
    expect(rigidBodyTypeFromF32(RigidBodyTypeValue.static)).toBe('static');
    expect(rigidBodyTypeFromF32(RigidBodyTypeValue.dynamic)).toBe('dynamic');
    expect(rigidBodyTypeFromF32(RigidBodyTypeValue.kinematic)).toBe('kinematic');
    expect(rigidBodyTypeFromF32(99)).toBe('static');

    expect(colliderShapeFromF32(ColliderShapeValue.cuboid)).toBe('cuboid');
    expect(colliderShapeFromF32(ColliderShapeValue.sphere)).toBe('sphere');
    expect(colliderShapeFromF32(ColliderShapeValue.capsule)).toBe('capsule');
    expect(colliderShapeFromF32(ColliderShapeValue.cylinder)).toBe('cylinder');
    expect(colliderShapeFromF32(ColliderShapeValue.cone)).toBe('cone');
    expect(colliderShapeFromF32(ColliderShapeValue.convexHull)).toBe('convexHull');
    expect(colliderShapeFromF32(ColliderShapeValue.trimesh)).toBe('trimesh');
    expect(colliderShapeFromF32(-1)).toBe('cuboid');
  });

  it('reads CharacterController scalars via worldRead with exact defaults fallback', () => {
    expect(readCharacterController(undefined, 0).offset).toBeCloseTo(0.01, 6);
    const world = new World({});
    const release = registerPhysicsComponents(world);
    try {
      const bare = world.spawn().unwrap();
      expect(readCharacterController(world, bare).grounded).toBe(false);
      const actor = world
        .spawn({
          component: CharacterController,
          data: {
            offset: 0.05,
            maxSlopeClimbDeg: 35,
            minSlopeSlideDeg: 20,
            autoStepMaxHeight: 0.4,
            autoStepMinWidth: 0.25,
            snapToGroundDist: 0.15,
            grounded: true,
          },
        })
        .unwrap();
      const read = readCharacterController(world, actor);
      expect(read.offset).toBeCloseTo(0.05, 6);
      expect(read.maxSlopeClimbDeg).toBe(35);
      expect(read.minSlopeSlideDeg).toBe(20);
      expect(read.autoStepMaxHeight).toBeCloseTo(0.4, 6);
      expect(read.autoStepMinWidth).toBeCloseTo(0.25, 6);
      expect(read.snapToGroundDist).toBeCloseTo(0.15, 6);
      expect(read.grounded).toBe(true);
    } finally {
      release();
    }
  });

  it('skips unchanged CollidingEntities writebacks and writes on transitions', () => {
    const world = new World({});
    const release = registerPhysicsComponents(world);
    try {
      const a = world.spawn({ component: CollidingEntities, data: { entities: [] } }).unwrap();
      const b = world.spawn({ component: CollidingEntities, data: { entities: [] } }).unwrap();
      const plain = world.spawn().unwrap();
      const pairs = new Map<number, Set<number>>();
      addCollisionPair(pairs, a, b);
      addCollisionPair(pairs, a, plain);

      const setSpy = vi.spyOn(world, 'set');
      writebackCollisionPairs(pairs, world, CollidingEntities);
      expect(setSpy).toHaveBeenCalledTimes(2);

      // Identical set in same insertion order skips world.set completely.
      setSpy.mockClear();
      writebackCollisionPairs(pairs, world, CollidingEntities);
      expect(setSpy).toHaveBeenCalledTimes(0);

      // Removing a pair writes once per modified holder with CollidingEntities.
      removeCollisionPair(pairs, a, b, true);
      setSpy.mockClear();
      writebackCollisionPairs(pairs, world, CollidingEntities);
      expect(setSpy).toHaveBeenCalledTimes(2);
      expect(Array.from(world.get(a, CollidingEntities).unwrap().entities)).toEqual([plain]);
      expect(Array.from(world.get(b, CollidingEntities).unwrap().entities)).toEqual([]);
    } finally {
      release();
    }
  });

  it('decodes empty, counters-only, unaligned, and populated FXPR responses accurately', () => {
    const reader = new FxprResponseReader();
    const counters = {
      stepTotalMs: 0,
      broadPhaseMs: 0,
      narrowPhaseMs: 0,
      islandMs: 0,
      solverMs: 0,
      ccdMs: 0,
      userSyncMs: 0,
      usedParallel: false,
    };

    // Empty ack with unaligned byteOffset.
    reader.read(buildFxpr({ byteOffset: 1 }));
    expect(reader.activePoseCount).toBe(0);
    expect(reader.eventCount).toBe(0);
    expect(reader.readCountersInto(counters)).toBe(false);

    // Counters-only response with unaligned byteOffset.
    reader.read(
      buildFxpr({
        byteOffset: 3,
        counters: [1.5, 0.25, 0.5, 0.125, 0.25, 0, 0.125, 1],
      }),
    );
    expect(reader.readCountersInto(counters)).toBe(true);
    expect(counters.stepTotalMs).toBeCloseTo(1.5, 6);
    expect(counters.usedParallel).toBe(true);

    // Populated response with events and unaligned byteOffset.
    reader.read(
      buildFxpr({ byteOffset: 2, poses: 1, events: 2, counters: [2, 0, 0, 0, 0, 0, 0, 0] }),
    );
    expect(reader.activePoseCount).toBe(1);
    expect(reader.eventCount).toBe(2);
    expect(reader.u32[reader.eventsWordOffset]).toBe(FXPR_EVENT_KIND.COLLISION_STARTED);
    expect(reader.readCountersInto(counters)).toBe(true);
    expect(counters.stepTotalMs).toBe(2);

    // Error handling.
    expect(() => reader.read(new Uint8Array(8))).toThrow();
    expect(() => reader.read(buildFxpr({ errorCode: 7 }))).toThrow();
  });

  it('guards every Fxp1CharacterController setter against redundant configDirty flips', () => {
    let dirty = 0;
    const host = {
      markKccConfigDirty() {
        dirty += 1;
      },
    } as unknown as ConstructorParameters<typeof Fxp1CharacterController>[0];
    const kcc = new Fxp1CharacterController(host, 1, 0.01);
    kcc.setOffset(0.01);
    kcc.setMaxSlopeClimbAngle(Math.PI * 0.25);
    kcc.setMinSlopeSlideAngle(Math.PI * 0.25);
    kcc.setSlideEnabled(true);
    kcc.setApplyImpulsesToDynamicBodies(false);
    kcc.setCharacterMass(null);
    kcc.setNormalNudgeFactor(1e-4);
    kcc.disableAutostep();
    kcc.disableSnapToGround();
    expect(dirty).toBe(0);

    kcc.setOffset(-0);
    expect(dirty).toBe(1);
    kcc.setCharacterMass(70);
    expect(dirty).toBe(2);
    kcc.setCharacterMass(70);
    expect(dirty).toBe(2);
    kcc.enableAutostep(0.3, 0.2, false);
    kcc.enableAutostep(0.3, 0.2, false);
    expect(dirty).toBe(3);
    kcc.enableSnapToGround(0.2);
    kcc.enableSnapToGround(0.2);
    expect(dirty).toBe(4);
  });

  it('returns independent writable arrays for empty exclusions and character contacts', () => {
    const rec = createRecordingHost();
    registerNativePhysicsHost(rec.host);
    setPhysicsBackendPreference('native');
    const world = new Fxp1World(3, { x: 0, y: -9.81, z: 0 });
    try {
      const body = world.createRigidBody(Fxp1RigidBodyDesc.kinematicPositionBased());
      const collider = world.createCollider(Fxp1ColliderDesc.ball(0.5), body);
      const kcc = world.createCharacterController(0.01);
      const move = () => world._execKccMoveExcludingUserData(kcc, collider, 1, 0, 0, 42);
      const first = move();
      const second = move();
      expect(first.collisions).not.toBe(second.collisions);
      first.collisions.splice(0);
      expect(second.collisions).toEqual([]);
      const result = world.collectExcludedBodies();
      result.excludedBodies.push(body.handle);
      result.postFilterByPredicate = true;
      expect(world.collectExcludedBodies()).toEqual({
        excludedBodies: [],
        postFilterByPredicate: false,
      });
    } finally {
      world.free();
      registerNativePhysicsHost(undefined);
      setPhysicsBackendPreference('auto');
    }
  });

  it('tracks entity userData exclusions across resets, duplicates, and slot reuse', () => {
    const rec = createRecordingHost();
    registerNativePhysicsHost(rec.host);
    setPhysicsBackendPreference('native');
    const world = new Fxp1World(3, { x: 0, y: -9.81, z: 0 });
    try {
      const b1 = world.createRigidBody(Fxp1RigidBodyDesc.kinematicPositionBased());
      b1.userData = 42;
      const c1 = world.createCollider(Fxp1ColliderDesc.ball(0.5), b1);
      const b2 = world.createRigidBody(Fxp1RigidBodyDesc.dynamic());
      b2.userData = 42; // e.g. soft-body cluster proxy sharing entity key
      world.createCollider(Fxp1ColliderDesc.ball(0.2), b2);
      const b3 = world.createRigidBody(Fxp1RigidBodyDesc.dynamic());
      b3.userData = 99;
      world.createCollider(Fxp1ColliderDesc.ball(0.2), b3);

      const kcc = world.createCharacterController(0.01);
      world._execKccMoveExcludingUserData(kcc, c1, 1, 0, 0, 42);
      expect(rec.upsertKccCount).toBe(1);
      expect(rec.lastExcluded.at(-1)).toEqual([b1.handle, b2.handle]);

      // Repeating move with unchanged KCC does not re-emit UPSERT_KCC.
      world._execKccMoveExcludingUserData(kcc, c1, 1, 0, 0, 42);
      expect(rec.upsertKccCount).toBe(1);

      // Clearing userData to non-integer removes b2 from bodyEntityCol exclusion.
      b2.userData = undefined;
      world._castRayExcludingUserData(0, 0, 0, 1, 0, 0, 10, true, true, undefined, undefined, 42);
      expect(rec.lastExcluded.at(-1)).toEqual([b1.handle]);

      // Removing b1 and reusing slot must not leak userData 42.
      world.removeRigidBody(b1);
      const b4 = world.createRigidBody(Fxp1RigidBodyDesc.dynamic());
      b4.userData = 77;
      world.createCollider(Fxp1ColliderDesc.ball(0.2), b4);
      world._castRayExcludingUserData(0, 0, 0, 1, 0, 0, 10, true, true, undefined, undefined, 42);
      expect(rec.lastExcluded.at(-1)).toEqual([]);

      // External bodies with identical userData (including non-i32, negative, and zero) are all excluded without duplicates.
      const bZero = world.createRigidBody(Fxp1RigidBodyDesc.dynamic());
      bZero.userData = 0;
      const cZero = world.createCollider(Fxp1ColliderDesc.ball(0.2), bZero);
      const bZeroDup = world.createRigidBody(Fxp1RigidBodyDesc.dynamic());
      bZeroDup.userData = 0;
      world.createCollider(Fxp1ColliderDesc.ball(0.2), bZeroDup);
      world._execKccMoveExcludingUserData(kcc, cZero, 1, 0, 0, 0);
      expect(rec.lastExcluded.at(-1)).toEqual([bZero.handle, bZeroDup.handle]);

      const bNeg = world.createRigidBody(Fxp1RigidBodyDesc.dynamic());
      bNeg.userData = -1;
      world.createCollider(Fxp1ColliderDesc.ball(0.2), bNeg);
      world._castRayExcludingUserData(0, 0, 0, 1, 0, 0, 10, true, true, undefined, undefined, -1);
      expect(rec.lastExcluded.at(-1)).toEqual([bNeg.handle]);

      const largeEntity = 0x8000_0000;
      const bLarge = world.createRigidBody(Fxp1RigidBodyDesc.dynamic());
      bLarge.userData = largeEntity;
      world.createCollider(Fxp1ColliderDesc.ball(0.2), bLarge);
      world._castRayExcludingUserData(
        0,
        0,
        0,
        1,
        0,
        0,
        10,
        true,
        true,
        undefined,
        undefined,
        largeEntity,
      );
      expect(rec.lastExcluded.at(-1)).toEqual([bLarge.handle]);

      // Nested re-entrant raycast inside filterPredicate stays isolated.
      const nestedExcl = world.collectExcludedBodies(null, b4, (col) => {
        if (col.parent()?.handle === b4.handle) {
          world._castRayExcludingUserData(
            0,
            0,
            0,
            1,
            0,
            0,
            10,
            true,
            true,
            undefined,
            undefined,
            0,
          );
          return false;
        }
        return true;
      });
      expect(nestedExcl.excludedBodies).toEqual([b4.handle]);
      expect(rec.lastExcluded.at(-1)).toEqual([bZero.handle, bZeroDup.handle]);

      // Detached copies from collider translation() / rotation().
      const col = world.createCollider(Fxp1ColliderDesc.ball(0.3).setTranslation(1, 2, 3), b4);
      const t1 = col.translation();
      t1.x = 999;
      expect(col.translation().x).not.toBe(999);

      // collectExcludedBodies handles 0, 1, 2 handles, duplicate handle, and partial-body predicates.
      expect(world.collectExcludedBodies().excludedBodies).toEqual([]);
      expect(world.collectExcludedBodies(null, b4).excludedBodies).toEqual([b4.handle]);
      const freeCol = world.createCollider(Fxp1ColliderDesc.ball(0.1), null);
      expect(world.collectExcludedBodies(freeCol, b4).excludedBodies).toEqual([
        b4.handle,
        freeCol.handle,
      ]);
      const dupPred = world.collectExcludedBodies(
        null,
        b4,
        (c) => c.parent()?.handle !== b4.handle,
      );
      expect(dupPred.excludedBodies).toEqual([b4.handle]);
      const partial = world.collectExcludedBodies(null, null, (c) => c.handle !== col.handle);
      expect(partial.postFilterByPredicate).toBe(true);
      expect(partial.excludedBodies).toEqual([]);
    } finally {
      world.free();
      registerNativePhysicsHost(undefined);
      setPhysicsBackendPreference('auto');
    }
  });

  it('preserves exact view lengths, zero-copy aligned large payloads, and short-packet truncation on FXPR and FXQR', () => {
    const buildFxqr = (payloadBytes: number, byteOffset = 0, resultCount = 1): Uint8Array => {
      const size = 16 + 8 + payloadBytes;
      const buf = new ArrayBuffer(size + byteOffset);
      const u8 = new Uint8Array(buf, byteOffset, size);
      u8.fill(0xa5);
      const dv = new DataView(buf, byteOffset, size);
      dv.setUint32(0, FXQR_MAGIC, true);
      dv.setUint16(4, FXQR_VERSION, true);
      dv.setUint16(6, 0, true);
      dv.setUint32(8, resultCount, true);
      dv.setUint32(12, size, true);
      dv.setUint16(16, FXPQ_OP.RAYCAST, true);
      dv.setUint32(20, payloadBytes, true);
      return u8;
    };

    const fxpr = new FxprResponseReader();
    const counters = {
      stepTotalMs: 0,
      broadPhaseMs: 0,
      narrowPhaseMs: 0,
      islandMs: 0,
      solverMs: 0,
      ccdMs: 0,
      userSyncMs: 0,
      usedParallel: false,
    };

    // Unaligned large packet (> 256 B) grows internal alignment scratch.
    const largeUnaligned = buildFxpr({
      byteOffset: 1,
      poses: 16,
      events: 4,
      counters: [9.5, 1, 2, 3, 4, 0, 0.5, 1],
    });
    expect(largeUnaligned.byteLength).toBeGreaterThan(256);
    fxpr.read(largeUnaligned);
    expect(fxpr.view.byteLength).toBe(largeUnaligned.byteLength);
    expect(fxpr.u32.length).toBe((largeUnaligned.byteLength & ~3) >>> 2);
    expect(fxpr.f32.length).toBe((largeUnaligned.byteLength & ~3) >>> 2);
    expect(fxpr.readCountersInto(counters)).toBe(true);
    expect(counters.stepTotalMs).toBeCloseTo(9.5, 6);

    // Subsequent aligned large packet smaller than grown scratch must remain zero-copy.
    const largeAligned = buildFxpr({
      byteOffset: 0,
      poses: 10,
      events: 2,
      counters: [3.25, 0, 0, 0, 0, 0, 0, 0],
    });
    expect(largeAligned.byteLength).toBeGreaterThan(256);
    expect(largeAligned.byteLength).toBeLessThan(largeUnaligned.byteLength);
    fxpr.read(largeAligned);
    expect(fxpr.view.buffer).toBe(largeAligned.buffer);
    expect(fxpr.view.byteOffset).toBe(largeAligned.byteOffset);
    expect(fxpr.view.byteLength).toBe(largeAligned.byteLength);
    expect(fxpr.u32.buffer).toBe(largeAligned.buffer);
    expect(fxpr.f32.buffer).toBe(largeAligned.buffer);
    expect(fxpr.u32.length).toBe((largeAligned.byteLength & ~3) >>> 2);
    expect(fxpr.f32.length).toBe((largeAligned.byteLength & ~3) >>> 2);

    // Long -> short counters-only packet keeps exact length and cannot read prior tail bytes.
    const shortCounters = buildFxpr({
      byteOffset: 0,
      counters: [1.25, 0, 0, 0, 0, 0, 0, 0],
    });
    fxpr.read(shortCounters);
    expect(fxpr.view.byteLength).toBe(shortCounters.byteLength);
    expect(fxpr.view.buffer).toBe(shortCounters.buffer);
    expect(() => fxpr.view.getUint32(shortCounters.byteLength, true)).toThrow(RangeError);
    expect(fxpr.readCountersInto(counters)).toBe(true);
    expect(counters.stepTotalMs).toBeCloseTo(1.25, 6);

    // Short packet claiming COUNTERS section without full 32-byte payload must throw RangeError, not read stale tail.
    const truncatedCounters = new Uint8Array(40);
    const tdv = new DataView(truncatedCounters.buffer);
    tdv.setUint32(0, FXPR_MAGIC, true);
    tdv.setUint16(4, FXPR_VERSION, true);
    tdv.setUint32(24, FXPR_SECTION.COUNTERS, true);
    fxpr.read(truncatedCounters);
    expect(fxpr.view.byteLength).toBe(40);
    expect(() => fxpr.readCountersInto(counters)).toThrow(RangeError);

    // Short unaligned non-empty packet has exact view/typed-array lengths and throws past end.
    const shortPopulated = buildFxpr({ byteOffset: 3, poses: 1 });
    fxpr.read(shortPopulated);
    expect(fxpr.view.byteLength).toBe(shortPopulated.byteLength);
    expect(fxpr.u32.length).toBe((shortPopulated.byteLength & ~3) >>> 2);
    expect(fxpr.f32.length).toBe((shortPopulated.byteLength & ~3) >>> 2);
    expect(() => fxpr.view.getUint32(shortPopulated.byteLength, true)).toThrow(RangeError);

    // FXQR: long -> short, unaligned, aligned large zero-copy, and truncated header/body.
    const fxqr = new FxqrResponseReader();
    const fxqrLarge = buildFxqr(512, 0);
    fxqr.read(fxqrLarge);
    const firstView = fxqr.view;
    expect(fxqr.bytes).toBe(fxqrLarge);
    expect(firstView.buffer).toBe(fxqrLarge.buffer);
    expect(firstView.byteLength).toBe(fxqrLarge.byteLength);
    // Direct per-packet DataView field (no cross-packet or lazy caching).
    fxqr.read(fxqrLarge);
    expect(fxqr.view).not.toBe(firstView);
    expect(fxqr.view.byteLength).toBe(fxqrLarge.byteLength);

    const fxqrShortUnaligned = buildFxqr(16, 3);
    fxqr.read(fxqrShortUnaligned);
    expect(fxqr.bytes).toBe(fxqrShortUnaligned);
    expect(fxqr.view.buffer).toBe(fxqrShortUnaligned.buffer);
    expect(fxqr.view.byteOffset).toBe(3);
    expect(fxqr.view.byteLength).toBe(fxqrShortUnaligned.byteLength);
    expect(() => fxqr.view.getUint32(fxqrShortUnaligned.byteLength, true)).toThrow(RangeError);
    expect(() => fxqr.read(new Uint8Array(15))).toThrow();
  });

  it('handles raycast raw, KCC scalar moves with pushed bodies/truncation, combined pose writes, and setUp flips', () => {
    let nextQueryResponse: Uint8Array | undefined;
    const poseVelOps: { mask: number; hasNextPos: boolean; hasNextQuat: boolean }[] = [];
    const lastExcluded: number[][] = [];
    let rayHitCollider = 0;
    let rayHitFlag = 0;
    let kccCollisions = 0;
    let kccPushed: Array<{
      handle: number;
      lx: number;
      ly: number;
      lz: number;
      ax: number;
      ay: number;
      az: number;
    }> = [];

    const host: NativePhysicsCAbiHost = {
      physicsCreateWorld: () => 1n,
      physicsDisposeWorld: () => {},
      physicsExecBatchFxp1: (_w, cmdBytes) => {
        const dv = new DataView(cmdBytes.buffer, cmdBytes.byteOffset, cmdBytes.byteLength);
        const count = dv.getUint32(8, true);
        let cursor = 16;
        for (let i = 0; i < count; i++) {
          const op = dv.getUint16(cursor, true);
          const len = dv.getUint32(cursor + 4, true);
          if (op === FXP1_OP.SET_BODY_POSE_VEL_BATCH) {
            const items = dv.getUint32(cursor + 8, true);
            let p = cursor + 12;
            for (let j = 0; j < items; j++) {
              const mask = dv.getUint32(p + 4, true);
              poseVelOps.push({
                mask,
                hasNextPos: (mask & 2) !== 0,
                hasNextQuat: (mask & 2) !== 0,
              });
              p += 60;
            }
          }
          cursor += 8 + ((len + 3) & ~3);
        }
        return buildFxpr({});
      },
      physicsQueryFxp1: (_w, qBytes) => {
        if (nextQueryResponse !== undefined) {
          const r = nextQueryResponse;
          nextQueryResponse = undefined;
          return r;
        }
        const dv = new DataView(qBytes.buffer, qBytes.byteOffset, qBytes.byteLength);
        const op = dv.getUint16(16, true);
        if (op === FXPQ_OP.RAYCAST) {
          const exclLen = dv.getUint32(64, true);
          const excl: number[] = [];
          for (let i = 0; i < exclLen; i++) excl.push(dv.getUint32(72 + i * 4, true));
          lastExcluded.push(excl);
          const buf = new ArrayBuffer(16 + 8 + 40);
          const out = new DataView(buf);
          out.setUint32(0, FXQR_MAGIC, true);
          out.setUint16(4, FXQR_VERSION, true);
          out.setUint32(8, 1, true);
          out.setUint32(12, buf.byteLength, true);
          out.setUint16(16, op, true);
          out.setUint32(20, 40, true);
          out.setUint32(24, rayHitFlag, true);
          out.setUint32(32, rayHitCollider, true);
          out.setFloat32(36, 2.5, true);
          return new Uint8Array(buf);
        }
        if (op === FXPQ_OP.KCC_MOVE_AND_SLIDE) {
          const moveFlags = dv.getUint32(44, true);
          const excl: number[] = [];
          if ((moveFlags & 4) !== 0) {
            const exclLen = dv.getUint32(56, true);
            for (let i = 0; i < exclLen; i++) excl.push(dv.getUint32(64 + i * 4, true));
          }
          lastExcluded.push(excl);
          const payloadLen = 40 + kccCollisions * 44 + 4 + kccPushed.length * 28;
          const buf = new ArrayBuffer(16 + 8 + payloadLen);
          const out = new DataView(buf);
          out.setUint32(0, FXQR_MAGIC, true);
          out.setUint16(4, FXQR_VERSION, true);
          out.setUint32(8, 1, true);
          out.setUint32(12, buf.byteLength, true);
          out.setUint16(16, op, true);
          out.setUint32(20, payloadLen, true);
          out.setFloat32(24, 1.25, true);
          out.setFloat32(28, -0.5, true);
          out.setFloat32(32, 0.75, true);
          out.setUint32(36, 1, true);
          out.setUint32(60, kccCollisions, true);
          const pOff = 64 + kccCollisions * 44;
          out.setUint32(pOff, kccPushed.length, true);
          for (let i = 0; i < kccPushed.length; i++) {
            const p = kccPushed[i] as (typeof kccPushed)[number];
            const c = pOff + 4 + i * 28;
            out.setUint32(c, p.handle, true);
            out.setFloat32(c + 4, p.lx, true);
            out.setFloat32(c + 8, p.ly, true);
            out.setFloat32(c + 12, p.lz, true);
            out.setFloat32(c + 16, p.ax, true);
            out.setFloat32(c + 20, p.ay, true);
            out.setFloat32(c + 24, p.az, true);
          }
          return new Uint8Array(buf);
        }
        throw new Error(`unexpected op ${op}`);
      },
      physicsSnapshot: () => new Uint8Array(0),
      physicsRestore: () => true,
      physicsCapabilitiesJson: () => '{}',
    };

    registerNativePhysicsHost(host);
    setPhysicsBackendPreference('native');
    const world = new Fxp1World(3, { x: 0, y: -9.81, z: 0 });
    try {
      const bNeg = world.createRigidBody(Fxp1RigidBodyDesc.kinematicPositionBased());
      bNeg.userData = -1;
      const cNeg = world.createCollider(Fxp1ColliderDesc.ball(0.4).setTranslation(1, 0, 0), bNeg);
      const bZero = world.createRigidBody(Fxp1RigidBodyDesc.dynamic());
      bZero.userData = 0;
      const cZero = world.createCollider(Fxp1ColliderDesc.ball(0.4), bZero);
      const freeCol = world.createCollider(Fxp1ColliderDesc.ball(0.2), null);
      const kcc = world.createCharacterController(0.01);

      // _queryRaycastRaw: miss, zero-dir, hit on -1, hit on free collider (0), duplicate exclusions, 0x8000_0000.
      rayHitFlag = 0;
      expect(
        world._queryRaycastRaw(0, 0, 0, 1, 0, 0, 10, true, undefined, undefined, undefined),
      ).toBeUndefined();
      rayHitFlag = 1;
      rayHitCollider = cNeg.handle;
      expect(
        world._queryRaycastRaw(0, 0, 0, 0, 0, 0, 10, true, undefined, undefined, undefined),
      ).toBeUndefined();
      expect(
        world._queryRaycastRaw(0, 0, 0, 1, 0, 0, 10, true, undefined, undefined, undefined),
      ).toBe(-1);
      expect(lastExcluded.at(-1)).toEqual([]);
      expect(world._queryRaycastRaw(0, 0, 0, 1, 0, 0, 10, true, undefined, undefined, -1)).toBe(-1);
      expect(lastExcluded.at(-1)).toEqual([bNeg.handle]);
      rayHitCollider = freeCol.handle;
      expect(world._queryRaycastRaw(0, 0, 0, 1, 0, 0, 10, true, undefined, undefined, 0)).toBe(0);
      expect(lastExcluded.at(-1)).toEqual([bZero.handle]);
      rayHitCollider = 99999;
      expect(
        world._queryRaycastRaw(0, 0, 0, 1, 0, 0, 10, true, undefined, undefined, undefined),
      ).toBeUndefined();

      // _execKccMoveScalarsExcludingUserData: pushes body velocity & clears prior collisions.
      kccCollisions = 2;
      kccPushed = [{ handle: bZero.handle, lx: 3, ly: 4, lz: 5, ax: 0.1, ay: 0.2, az: 0.3 }];
      world._execKccMoveScalarsExcludingUserData(kcc, cNeg, 1, 0, 0, 0);
      expect(kcc.computedMovement()).toEqual({ x: 1.25, y: -0.5, z: 0.75 });
      expect(kcc.computedGrounded()).toBe(true);
      expect(kcc.numComputedCollisions()).toBe(0);
      expect(bZero.linvel()).toEqual({ x: 3, y: 4, z: 5 });

      // Truncated short KCC response after a long response must throw RangeError, not read stale pushedCount.
      const shortKcc = new Uint8Array(40);
      const skdv = new DataView(shortKcc.buffer);
      skdv.setUint32(0, FXQR_MAGIC, true);
      skdv.setUint16(4, FXQR_VERSION, true);
      skdv.setUint32(8, 1, true);
      skdv.setUint32(12, 40, true);
      skdv.setUint16(16, FXPQ_OP.KCC_MOVE_AND_SLIDE, true);
      skdv.setUint32(20, 16, true);
      nextQueryResponse = shortKcc;
      expect(() => world._execKccMoveScalarsExcludingUserData(kcc, cNeg, 1, 0, 0, 0)).toThrow(
        RangeError,
      );

      // _setBodyTranslationImmediateAndNext + _setBodyRotationImmediateAndNext emit single merged pose record.
      world.step();
      poseVelOps.length = 0;
      world._setBodyTranslationImmediateAndNext(bNeg.slot, bNeg.handle, 2, 3, 4, true);
      world._setBodyRotationImmediateAndNext(bNeg.slot, bNeg.handle, 0, 0, 0, 1, true);
      world.step();
      expect(poseVelOps.length).toBe(1);
      expect((poseVelOps[0]?.mask ?? 0) & 3).toBe(3);

      // Mixed-order: next-only translation then combined rotation flushes first so order is preserved.
      poseVelOps.length = 0;
      bNeg.setNextKinematicTranslation({ x: 5, y: 6, z: 7 });
      world._setBodyRotationImmediateAndNext(
        bNeg.slot,
        bNeg.handle,
        0,
        0.70710677,
        0,
        0.70710677,
        true,
      );
      world.step();
      expect(poseVelOps.length).toBe(2);
      expect((poseVelOps[0]?.mask ?? 0) & 3).toBe(2);
      expect((poseVelOps[1]?.mask ?? 0) & 3).toBe(3);
      // Collider with non-zero local offset (1,0,0) rotated +90° around Y becomes (0,0,-1) added to body pos (5,6,7).
      expect(cNeg.translation().x).toBeCloseTo(5, 4);
      expect(cNeg.translation().y).toBeCloseTo(6, 4);
      expect(cNeg.translation().z).toBeCloseTo(6, 4);

      // Zero-offset identity collider matches body translation/rotation after pose epoch advances.
      bZero.setTranslation({ x: 7, y: 8, z: 9 }, true);
      expect(cZero.translation()).toEqual({ x: 0, y: 0, z: 0 });
      world.step();
      expect(cZero.translation()).toEqual({ x: 7, y: 8, z: 9 });

      // Fxp1CharacterController.setUp default fast path & A -> B -> A dirty flips.
      let dirtyCount = 0;
      const dirtyHost = {
        markKccConfigDirty() {
          dirtyCount += 1;
        },
      } as unknown as ConstructorParameters<typeof Fxp1CharacterController>[0];
      const upKcc = new Fxp1CharacterController(dirtyHost, 2, 0.01);
      upKcc.setUp({ x: 0, y: 1, z: 0 });
      expect(dirtyCount).toBe(0);
      upKcc.setUp({ x: 1, y: 0, z: 0 });
      expect(dirtyCount).toBe(1);
      upKcc.setUp({ x: 0, y: 1, z: 0 });
      expect(dirtyCount).toBe(2);
    } finally {
      world.free();
      registerNativePhysicsHost(undefined);
      setPhysicsBackendPreference('auto');
    }
  });

  it('skips empty writebackCollisionPairs, JointManager.sync, and terrain heightfield scans until components exist', () => {
    const world = new World({});
    world.components.register(Transform).unwrap();
    world.components.register(GlobalTransform).unwrap();
    const release = registerPhysicsComponents(world);
    try {
      const setSpy = vi.spyOn(world, 'set');
      writebackCollisionPairs(new Map(), world, CollidingEntities);
      expect(setSpy).toHaveBeenCalledTimes(0);

      const querySpy = vi.spyOn(world, 'query');
      const jm = new JointManager({
        createJoint: () => ({ ok: true, value: 1 }),
        updateJoint: () => {},
        removeJoint: () => {},
        jointBodyPose: () => undefined,
        readBodyHandle: () => undefined,
      } as never);
      jm.sync(world);
      expect(querySpy).toHaveBeenCalledTimes(0);

      const terrainOwner = { replace: vi.fn(), remove: vi.fn() };
      const syncTerrain = createTerrainHeightfieldSync(world, terrainOwner);
      syncTerrain();
      expect(terrainOwner.replace).toHaveBeenCalledTimes(0);
      world.components.register(Terrain).unwrap();
      world.components.register(RigidBody).unwrap();
      syncTerrain();
      expect(terrainOwner.replace).toHaveBeenCalledTimes(0);

      // Spawning a Joint triggers scanning immediately.
      world.spawn({ component: Joint, data: {} }).unwrap();
      jm.sync(world);
      expect(querySpy).toHaveBeenCalledTimes(1);
    } finally {
      release();
    }
  });
});
