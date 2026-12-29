import { describe, expect, it, vi } from 'vitest';
import { Fxp1ColliderDesc, Fxp1RigidBodyDesc, normUnitQuat } from '../fxp1/shapes-and-descs.js';
import { encodeUpsertCollider, encodeUpsertRigidBody } from '../fxp1/wire-codec.js';
import { Fxp1World } from '../fxp1/world.js';
import {
  FXP1_MAGIC,
  FXP1_VERSION,
  FXPR_EVENT_KIND,
  FXPR_MAGIC,
  FXPR_SECTION,
  FXPR_VERSION,
  Fxp1StreamEncoder,
  FxprResponseReader,
} from '../fxp1-binary.js';
import { type NativePhysicsCAbiHost, registerNativePhysicsHost } from '../fxp1-host.js';

interface FxprPacketOptions {
  byteOffset?: number;
  slabPaddingAfter?: number;
  poses?: number;
  events?: number;
  sleepTransitions?: number;
  softBlocks?: number;
  counters?: readonly number[];
  withVelocities?: boolean;
  errorCode?: number;
}

function writeFxprSections(
  dv: DataView,
  poses: number,
  events: number,
  sleeps: number,
  softBlocks: number,
  withVel: boolean,
  counters?: readonly number[],
): void {
  let cur = 32;
  for (let i = 0; i < poses; i++) {
    dv.setUint32(cur, i + 1, true);
    dv.setFloat32(cur + 4, i + 1.25, true);
    dv.setFloat32(cur + 8, i - 0.5, true);
    dv.setFloat32(cur + 12, i * 0.25, true);
    dv.setFloat32(cur + 16, 0, true);
    dv.setFloat32(cur + 20, 0, true);
    dv.setFloat32(cur + 24, 0, true);
    dv.setFloat32(cur + 28, 1, true);
    cur += 32;
  }
  if (withVel) {
    for (let i = 0; i < poses; i++) {
      dv.setFloat32(cur, 1.5 + i, true);
      dv.setFloat32(cur + 4, -0.5, true);
      dv.setFloat32(cur + 8, 0.25, true);
      dv.setFloat32(cur + 12, 0.1, true);
      dv.setFloat32(cur + 16, 0.2, true);
      dv.setFloat32(cur + 20, 0.3, true);
      cur += 24;
    }
  }
  for (let i = 0; i < sleeps; i++) {
    dv.setUint32(cur, i + 1, true);
    dv.setUint32(cur + 4, i % 2 === 0 ? 1 : 0, true);
    cur += 8;
  }
  for (let i = 0; i < events; i++) {
    dv.setUint32(cur, FXPR_EVENT_KIND.COLLISION_STARTED, true);
    dv.setUint32(cur + 4, 10 + i, true);
    dv.setUint32(cur + 8, 20 + i, true);
    cur += 32;
  }
  for (let i = 0; i < softBlocks; i++) {
    dv.setUint32(cur, 99 + i, true);
    dv.setUint32(cur + 4, 1, true);
    cur += 20;
  }
  if (counters) {
    for (let i = 0; i < 8; i++) dv.setFloat32(cur + i * 4, counters[i] ?? 0, true);
  }
}

function buildFxprPacket(opts: FxprPacketOptions): Uint8Array {
  const {
    byteOffset = 0,
    slabPaddingAfter = 0,
    poses = 0,
    events = 0,
    sleepTransitions: sleeps = 0,
    softBlocks = 0,
    counters,
    errorCode = 0,
  } = opts;
  const withVel = opts.withVelocities ?? poses > 0;
  let mask = 0;
  let bodyBytes = 0;
  if (poses > 0) {
    mask |= FXPR_SECTION.POSES | (withVel ? FXPR_SECTION.VELOCITIES : 0);
    bodyBytes += poses * (withVel ? 56 : 32);
  }
  if (sleeps > 0) {
    mask |= FXPR_SECTION.SLEEP_TRANSITIONS;
    bodyBytes += sleeps * 8;
  }
  if (events > 0) {
    mask |= FXPR_SECTION.EVENTS;
    bodyBytes += events * 32;
  }
  if (softBlocks > 0) {
    mask |= FXPR_SECTION.SOFT_VERTICES;
    bodyBytes += softBlocks * 20;
  }
  if (counters) {
    mask |= FXPR_SECTION.COUNTERS;
    bodyBytes += 32;
  }
  const size = 32 + bodyBytes;
  const buf = new ArrayBuffer(size + byteOffset + slabPaddingAfter);
  const u8 = new Uint8Array(buf, byteOffset, size);
  const dv = new DataView(buf, byteOffset, size);
  dv.setUint32(0, FXPR_MAGIC, true);
  dv.setUint16(4, FXPR_VERSION, true);
  dv.setUint16(6, errorCode, true);
  dv.setUint32(8, poses, true);
  dv.setUint32(12, events, true);
  dv.setUint32(16, softBlocks, true);
  dv.setUint32(20, sleeps, true);
  dv.setUint32(24, mask, true);
  dv.setUint32(28, poses, true);
  writeFxprSections(dv, poses, events, sleeps, softBlocks, withVel, counters);
  return u8;
}

function makeStubHost(responseFn?: (cmd: Uint8Array) => Uint8Array): NativePhysicsCAbiHost {
  const empty = buildFxprPacket({});
  return {
    physicsCreateWorld: () => 1n,
    physicsDisposeWorld: () => {},
    physicsExecBatchFxp1: (_w, cmd) => (responseFn ? responseFn(cmd) : empty),
    physicsQueryFxp1: () => new Uint8Array(24),
    physicsSnapshot: () => new Uint8Array(0),
    physicsRestore: () => true,
    physicsCapabilitiesJson: () => '{}',
  };
}

function assertDoesNotRetain(reader: FxprResponseReader, forbiddenBuf: ArrayBufferLike): void {
  expect(reader.view.buffer).not.toBe(forbiddenBuf);
  expect(reader.u32.buffer).not.toBe(forbiddenBuf);
  expect(reader.f32.buffer).not.toBe(forbiddenBuf);
  expect(reader.bytes.buffer).not.toBe(forbiddenBuf);
}

describe('FXP1 allocation contracts', () => {
  it('FxprResponseReader._readInternal handles empty, scratch, growth, large->small->empty, slab isolation, and truncated/error clearing', () => {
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

    // Empty ack with no typed views and zero retained buffer.
    const emptyAck = buildFxprPacket({ byteOffset: 1 });
    reader._readInternal(emptyAck);
    expect(reader.hasU32View).toBe(false);
    expect(reader.hasF32View).toBe(false);
    expect(reader.view.byteLength).toBe(0);
    expect(reader.u32.byteLength).toBe(0);
    expect(reader.f32.byteLength).toBe(0);
    expect(reader.bytes.byteLength).toBe(0);
    expect(reader.readCountersInto(counters)).toBe(false);

    // Small packet <= 256 B records initial 256 B scratch backing buffer.
    const smallCounters = buildFxprPacket({
      byteOffset: 2,
      slabPaddingAfter: 65536,
      counters: [2.5, 0.5, 0.75, 0.25, 0.5, 0, 0.25, 1],
    });
    reader._readInternal(smallCounters);
    const initialScratchBuf = reader.f32.buffer;
    expect(initialScratchBuf.byteLength).toBe(256);
    assertDoesNotRetain(reader, smallCounters.buffer);
    expect(reader.hasU32View).toBe(false);
    expect(reader.hasF32View).toBe(true);
    expect(reader.readCountersInto(counters)).toBe(true);
    expect(counters.stepTotalMs).toBe(2.5);
    expect(reader.bytes.buffer).toBe(initialScratchBuf);

    // Populated small packet inside a 64 KiB slab copies into scratch and drops slab reference.
    const smallSlabPopulated = buildFxprPacket({
      byteOffset: 3,
      slabPaddingAfter: 65536,
      poses: 2,
      withVelocities: true,
    });
    expect(smallSlabPopulated.byteLength).toBeLessThanOrEqual(256);
    reader._readInternal(smallSlabPopulated);
    assertDoesNotRetain(reader, smallSlabPopulated.buffer);
    expect(reader.u32.buffer).toBe(initialScratchBuf);
    expect(reader.f32.buffer).toBe(initialScratchBuf);
    expect(reader.view.byteLength).toBe(0);
    expect(reader.u32[reader.posesWordOffset]).toBe(1);
    expect(reader.f32[reader.posesWordOffset + 1]).toBe(1.25);

    // Large aligned packet via public read() populates view/u32/f32;
    // subsequent _readInternal(small) and _readInternal(empty) MUST release it from all fields.
    const largeAlignedRead = buildFxprPacket({
      byteOffset: 0,
      poses: 16,
      events: 2,
      counters: [6.5, 0, 0, 0, 0, 0, 0, 0],
    });
    reader.read(largeAlignedRead);
    expect(reader.view.buffer).toBe(largeAlignedRead.buffer);
    expect(reader.u32.buffer).toBe(largeAlignedRead.buffer);
    expect(reader.f32.buffer).toBe(largeAlignedRead.buffer);
    reader._readInternal(smallSlabPopulated);
    assertDoesNotRetain(reader, largeAlignedRead.buffer);
    reader._readInternal(emptyAck);
    assertDoesNotRetain(reader, largeAlignedRead.buffer);
    expect(reader.bytes.byteLength).toBe(0);

    // Large aligned packet via _readInternal allocates only f32; next small/empty releases it.
    const largeAlignedInternal = buildFxprPacket({
      byteOffset: 0,
      poses: 10,
      events: 2,
      counters: [7.25, 1, 2, 0.5, 1.5, 0, 0.25, 0],
    });
    expect(largeAlignedInternal.byteLength).toBeGreaterThan(256);
    reader._readInternal(largeAlignedInternal);
    expect(reader.hasU32View).toBe(false);
    expect(reader.hasF32View).toBe(true);
    expect(reader.view.byteLength).toBe(0);
    expect(reader.u32.byteLength).toBe(0);
    expect(reader.f32.buffer).toBe(largeAlignedInternal.buffer);
    expect(reader.readCountersInto(counters)).toBe(true);
    expect(counters.stepTotalMs).toBe(7.25);
    expect(counters.usedParallel).toBe(false);

    // Transition large -> small -> empty via _readInternal releases largeAlignedInternal everywhere.
    const smallAfterLarge = buildFxprPacket({ byteOffset: 0, poses: 1, withVelocities: true });
    reader._readInternal(smallAfterLarge);
    assertDoesNotRetain(reader, largeAlignedInternal.buffer);
    reader._readInternal(emptyAck);
    assertDoesNotRetain(reader, largeAlignedInternal.buffer);

    // Public read() transition large -> counters-only -> empty releases prior large buffer from u32/f32/view.
    reader.read(largeAlignedRead);
    const shortCounters = buildFxprPacket({ byteOffset: 0, counters: [1.5, 0, 0, 0, 0, 0, 0, 0] });
    reader.read(shortCounters);
    expect(reader.view.buffer).toBe(shortCounters.buffer);
    expect(reader.u32.byteLength).toBe(0);
    expect(reader.f32.byteLength).toBe(0);
    expect(reader.readCountersInto(counters)).toBe(true);
    expect(counters.stepTotalMs).toBe(1.5);
    reader.read(emptyAck);
    expect(reader.view.byteLength).toBe(0);
    expect(reader.u32.byteLength).toBe(0);
    expect(reader.f32.byteLength).toBe(0);

    // Large unaligned packet grows alignedScratch; alignedU32/alignedF32 must migrate off initial 256 B buffer.
    const largeUnaligned = buildFxprPacket({
      byteOffset: 1,
      poses: 10,
      counters: [3.5, 0, 0, 0, 0, 0, 0, 1],
    });
    reader._readInternal(largeUnaligned);
    const grownScratchBuf = reader.f32.buffer;
    expect(grownScratchBuf.byteLength).toBeGreaterThan(256);
    expect(grownScratchBuf).not.toBe(initialScratchBuf);
    assertDoesNotRetain(reader, initialScratchBuf);
    expect(reader.hasU32View).toBe(true);
    expect(reader.hasF32View).toBe(true);
    expect(reader.readCountersInto(counters)).toBe(true);
    expect(counters.stepTotalMs).toBe(3.5);

    // Small aligned packet after scratch growth reuses grown scratch (does NOT pin original 256 B buffer).
    const smallAfterGrow = buildFxprPacket({
      byteOffset: 0,
      poses: 1,
      counters: [9.75, 0, 0, 0, 0, 0, 0, 0],
    });
    reader._readInternal(smallAfterGrow);
    expect(reader.u32.buffer).toBe(grownScratchBuf);
    expect(reader.f32.buffer).toBe(grownScratchBuf);
    expect(reader.bytes.buffer).toBe(grownScratchBuf);
    assertDoesNotRetain(reader, initialScratchBuf);
    assertDoesNotRetain(reader, smallAfterGrow.buffer);
    expect(reader.f32[reader.posesWordOffset + 1]).toBe(1.25);
    expect(reader.readCountersInto(counters)).toBe(true);
    expect(counters.stepTotalMs).toBe(9.75);

    // Soft-vertex section keeps full typed views including DataView.
    const softPacket = buildFxprPacket({ byteOffset: 0, softBlocks: 1 });
    reader._readInternal(softPacket);
    expect(reader.hasU32View).toBe(true);
    expect(reader.hasF32View).toBe(true);
    expect(reader.view.getUint32(reader.softVerticesByteOffset, true)).toBe(99);

    // Error paths (truncated header, bad magic, errorCode) clear prior large packet references.
    reader.read(largeAlignedRead);
    expect(() => reader._readInternal(new Uint8Array(8))).toThrow();
    assertDoesNotRetain(reader, largeAlignedRead.buffer);

    reader.read(largeAlignedRead);
    const badMagic = new Uint8Array(32);
    expect(() => reader._readInternal(badMagic)).toThrow();
    assertDoesNotRetain(reader, largeAlignedRead.buffer);

    reader.read(largeAlignedRead);
    expect(() => reader._readInternal(buildFxprPacket({ errorCode: 7 }))).toThrow();
    assertDoesNotRetain(reader, largeAlignedRead.buffer);

    // Truncated COUNTERS throws RangeError immediately on _readInternal (zero stale scratch tail),
    // while public read() keeps the bounded 40 B empty-ack view and throws in readCountersInto.
    const truncated = new Uint8Array(40);
    const tdv = new DataView(truncated.buffer);
    tdv.setUint32(0, FXPR_MAGIC, true);
    tdv.setUint16(4, FXPR_VERSION, true);
    tdv.setUint32(24, FXPR_SECTION.COUNTERS, true);
    expect(() => reader._readInternal(truncated)).toThrow(RangeError);
    expect(reader.view.byteLength).toBe(0);
    expect(reader.u32.byteLength).toBe(0);
    expect(reader.f32.byteLength).toBe(0);
    expect(reader.bytes.byteLength).toBe(0);
    reader.read(truncated);
    expect(reader.view.byteLength).toBe(40);
    expect(() => reader.readCountersInto(counters)).toThrow(RangeError);

    // Truncated SOFT_VERTICES block header throws RangeError and clears references.
    const truncSoft = new Uint8Array(34);
    const sdv = new DataView(truncSoft.buffer);
    sdv.setUint32(0, FXPR_MAGIC, true);
    sdv.setUint16(4, FXPR_VERSION, true);
    sdv.setUint32(16, 1, true);
    sdv.setUint32(24, FXPR_SECTION.SOFT_VERTICES, true);
    expect(() => reader._readInternal(truncSoft)).toThrow(RangeError);
    expect(reader.view.byteLength).toBe(0);
    expect(reader.u32.byteLength).toBe(0);
    expect(reader.f32.byteLength).toBe(0);
    expect(reader.bytes.byteLength).toBe(0);
  });

  it('rejects truncated sections and invalid count/mask combinations without leaking prior pose data', () => {
    const reader = new FxprResponseReader();
    const makeHeader = (
      size: number,
      opts: {
        poses?: number;
        events?: number;
        softBlocks?: number;
        sleeps?: number;
        mask?: number;
        byteOffset?: number;
      },
    ): Uint8Array => {
      const off = opts.byteOffset ?? 0;
      const buf = new ArrayBuffer(size + off);
      const u8 = new Uint8Array(buf, off, size);
      const dv = new DataView(buf, off, size);
      dv.setUint32(0, FXPR_MAGIC, true);
      dv.setUint16(4, FXPR_VERSION, true);
      dv.setUint32(8, opts.poses ?? 0, true);
      dv.setUint32(12, opts.events ?? 0, true);
      dv.setUint32(16, opts.softBlocks ?? 0, true);
      dv.setUint32(20, opts.sleeps ?? 0, true);
      dv.setUint32(24, opts.mask ?? 0, true);
      return u8;
    };
    const assertCleared = (): void => {
      expect(reader.activePoseCount).toBe(0);
      expect(reader.eventCount).toBe(0);
      expect(reader.softBodyBlockCount).toBe(0);
      expect(reader.sleepTransitionCount).toBe(0);
      expect(reader.sectionMask).toBe(0);
      expect(reader.awakeDynamicBodyCount).toBe(0);
      expect(reader.view.byteLength).toBe(0);
      expect(reader.u32.byteLength).toBe(0);
      expect(reader.f32.byteLength).toBe(0);
      expect(reader.bytes.byteLength).toBe(0);
      expect(reader.u32[reader.posesWordOffset]).toBeUndefined();
      expect(reader.f32[reader.posesWordOffset + 1]).toBeUndefined();
    };

    // Exact admission repro: valid 64 B POSES (1234, 8.5) -> truncated 32 B header declaring 1 pose.
    const validPose = makeHeader(64, { poses: 1, mask: FXPR_SECTION.POSES });
    const pdv = new DataView(validPose.buffer, validPose.byteOffset, validPose.byteLength);
    pdv.setUint32(32, 1234, true);
    pdv.setFloat32(36, 8.5, true);

    for (const mode of ['internal', 'public'] as const) {
      const read = (b: Uint8Array): void =>
        mode === 'internal' ? reader._readInternal(b) : reader.read(b);

      read(validPose);
      expect(reader.u32[reader.posesWordOffset]).toBe(1234);
      expect(reader.f32[reader.posesWordOffset + 1]).toBe(8.5);
      expect(() => read(validPose.slice(0, 32))).toThrow(RangeError);
      assertCleared();
      assertDoesNotRetain(reader, validPose.buffer);

      // Recovery after rejection reads subsequent valid packet cleanly.
      const nextPose = makeHeader(64, { poses: 1, mask: FXPR_SECTION.POSES });
      const ndv = new DataView(nextPose.buffer, nextPose.byteOffset, nextPose.byteLength);
      ndv.setUint32(32, 5678, true);
      ndv.setFloat32(36, 3.25, true);
      read(nextPose);
      expect(reader.u32[reader.posesWordOffset]).toBe(5678);
      expect(reader.f32[reader.posesWordOffset + 1]).toBe(3.25);

      // Truncated POSES / VELOCITIES / SLEEP_TRANSITIONS / EVENTS / SOFT_VERTICES / COUNTERS.
      const cases: Array<[string, Uint8Array]> = [
        ['poses-63B', makeHeader(63, { poses: 1, mask: FXPR_SECTION.POSES })],
        [
          'vel-87B',
          makeHeader(87, { poses: 1, mask: FXPR_SECTION.POSES | FXPR_SECTION.VELOCITIES }),
        ],
        ['sleep-39B', makeHeader(39, { sleeps: 1, mask: FXPR_SECTION.SLEEP_TRANSITIONS })],
        ['events-63B', makeHeader(63, { events: 1, mask: FXPR_SECTION.EVENTS })],
        ['soft-hdr-39B', makeHeader(39, { softBlocks: 1, mask: FXPR_SECTION.SOFT_VERTICES })],
        [
          'soft-pos-51B',
          (() => {
            const p = makeHeader(51, { softBlocks: 1, mask: FXPR_SECTION.SOFT_VERTICES });
            new DataView(p.buffer).setUint32(36, 1, true);
            return p;
          })(),
        ],
        [
          'soft-vel-63B',
          (() => {
            const p = makeHeader(63, {
              softBlocks: 1,
              mask: FXPR_SECTION.SOFT_VERTICES | FXPR_SECTION.SOFT_VELOCITIES,
            });
            new DataView(p.buffer).setUint32(36, 1, true);
            return p;
          })(),
        ],
        [
          'soft-overflow-vCount',
          (() => {
            const p = makeHeader(64, { softBlocks: 1, mask: FXPR_SECTION.SOFT_VERTICES });
            new DataView(p.buffer).setUint32(36, 0x10000001, true);
            return p;
          })(),
        ],
        [
          'counters-on-payload-95B',
          makeHeader(95, { poses: 1, mask: FXPR_SECTION.POSES | FXPR_SECTION.COUNTERS }),
        ],
        ['pose-count-without-mask', makeHeader(64, { poses: 1, mask: 0 })],
        ['vel-mask-without-poses-0', makeHeader(32, { mask: FXPR_SECTION.VELOCITIES })],
        ['vel-mask-without-poses-1', makeHeader(88, { poses: 1, mask: FXPR_SECTION.VELOCITIES })],
        ['sleep-count-without-mask', makeHeader(40, { sleeps: 1, mask: 0 })],
        ['event-count-without-mask', makeHeader(64, { events: 1, mask: 0 })],
        ['soft-count-without-mask', makeHeader(40, { softBlocks: 1, mask: 0 })],
        ['soft-vel-without-soft-0', makeHeader(32, { mask: FXPR_SECTION.SOFT_VELOCITIES })],
        [
          'soft-vel-without-soft-1',
          makeHeader(56, { softBlocks: 1, mask: FXPR_SECTION.SOFT_VELOCITIES }),
        ],
        ['huge-pose-count', makeHeader(64, { poses: 0x20000000, mask: FXPR_SECTION.POSES })],
      ];

      for (const [label, pkt] of cases) {
        read(validPose);
        expect(() => read(pkt), `${mode}:${label}`).toThrow(RangeError);
        assertCleared();
      }

      // Valid empty counts with matching section bits and empty soft block (vCount = 0).
      const validEmptyFlags = makeHeader(32, {
        mask:
          FXPR_SECTION.POSES |
          FXPR_SECTION.VELOCITIES |
          FXPR_SECTION.SLEEP_TRANSITIONS |
          FXPR_SECTION.EVENTS |
          FXPR_SECTION.SOFT_VERTICES |
          FXPR_SECTION.SOFT_VELOCITIES,
      });
      read(validEmptyFlags);
      expect(reader.activePoseCount).toBe(0);
      const validZeroSoft = makeHeader(40, { softBlocks: 1, mask: FXPR_SECTION.SOFT_VERTICES });
      read(validZeroSoft);
      expect(reader.softBodyBlockCount).toBe(1);
    }

    // Truncated unaligned large packet rejects BEFORE growing alignedScratch.
    const freshReader = new FxprResponseReader();
    const validSmall = makeHeader(64, { poses: 1, mask: FXPR_SECTION.POSES });
    freshReader._readInternal(validSmall);
    const initialCap = freshReader.f32.buffer.byteLength;
    expect(initialCap).toBe(256);
    const truncLargeUnaligned = makeHeader(351, {
      byteOffset: 1,
      poses: 10,
      mask: FXPR_SECTION.POSES,
    });
    expect(() => freshReader._readInternal(truncLargeUnaligned)).toThrow(RangeError);
    freshReader._readInternal(validSmall);
    expect(freshReader.f32.buffer.byteLength).toBe(initialCap);
  });

  it('preserves authoritative sensor state on direct desc mutation and idempotent setSensor calls', () => {
    registerNativePhysicsHost(makeStubHost());
    const world = new Fxp1World(3, { x: 0, y: -9.81, z: 0 });
    const body = world.createRigidBody(Fxp1RigidBodyDesc.fixed());
    const col = world.createCollider(Fxp1ColliderDesc.ball(0.5).setSensor(false), body);
    const syncSpy = vi.spyOn(world, 'syncColliderUpdate');

    const countSensors = (): number => {
      let n = 0;
      world.forEachCollider((c) => {
        if (c.isSensor()) n += 1;
      });
      return n;
    };

    expect(countSensors()).toBe(0);
    col.setSensor(false);
    expect(syncSpy).toHaveBeenCalledTimes(0);

    col.setSensor(true);
    expect(syncSpy).toHaveBeenCalledTimes(1);
    expect(countSensors()).toBe(1);
    col.setSensor(true);
    expect(syncSpy).toHaveBeenCalledTimes(1);

    // Direct mutation of public desc.isSensor stays visible with no drifting parallel counter.
    col.desc.isSensor = false;
    expect(countSensors()).toBe(0);
    col.desc.isSensor = true;
    expect(countSensors()).toBe(1);

    world.removeCollider(col);
    expect(countSensors()).toBe(0);
    world.free();
  });

  it('reads large aligned FXPR active poses, sleep transitions, and counters accurately and releases packet refs after step', () => {
    let nextStep = false;
    let lastStepPacket: Uint8Array | undefined;
    const handles: number[] = [];
    registerNativePhysicsHost(
      makeStubHost(() => {
        if (!nextStep) return buildFxprPacket({});
        nextStep = false;
        const n = handles.length;
        const size = 32 + n * 32 + n * 24 + 8 + 32;
        const buf = new ArrayBuffer(size);
        const dv = new DataView(buf);
        dv.setUint32(0, FXPR_MAGIC, true);
        dv.setUint16(4, FXPR_VERSION, true);
        dv.setUint32(8, n, true);
        dv.setUint32(20, 1, true);
        dv.setUint32(
          24,
          FXPR_SECTION.POSES |
            FXPR_SECTION.VELOCITIES |
            FXPR_SECTION.SLEEP_TRANSITIONS |
            FXPR_SECTION.COUNTERS,
          true,
        );
        dv.setUint32(28, n, true);
        let cur = 32;
        for (let i = 0; i < n; i++) {
          dv.setUint32(cur, handles[i] as number, true);
          dv.setFloat32(cur + 4, 10 + i, true);
          dv.setFloat32(cur + 8, 2 + i * 0.5, true);
          dv.setFloat32(cur + 12, -3, true);
          dv.setFloat32(cur + 16, 0, true);
          dv.setFloat32(cur + 20, 0, true);
          dv.setFloat32(cur + 24, 0, true);
          dv.setFloat32(cur + 28, 1, true);
          cur += 32;
        }
        for (let i = 0; i < n; i++) {
          dv.setFloat32(cur, 1, true);
          dv.setFloat32(cur + 4, 2, true);
          dv.setFloat32(cur + 8, 3, true);
          dv.setFloat32(cur + 12, 0.1, true);
          dv.setFloat32(cur + 16, 0.2, true);
          dv.setFloat32(cur + 20, 0.3, true);
          cur += 24;
        }
        dv.setUint32(cur, handles[0] as number, true);
        dv.setUint32(cur + 4, 1, true);
        cur += 8;
        dv.setFloat32(cur, 4.25, true);
        lastStepPacket = new Uint8Array(buf);
        return lastStepPacket;
      }),
    );
    const world = new Fxp1World(3, { x: 0, y: -9.81, z: 0 });
    const bodies = [];
    for (let i = 0; i < 8; i++) {
      const b = world.createRigidBody(Fxp1RigidBodyDesc.dynamic());
      handles.push(b.handle);
      bodies.push(b);
    }
    nextStep = true;
    world.step();
    expect(bodies[0]?.isSleeping()).toBe(true);
    expect(bodies[3]?.translation()).toEqual({ x: 13, y: 3.5, z: -3 });
    expect(bodies[3]?.linvel()).toEqual({ x: 1, y: 2, z: 3 });
    expect(world.timingStep()).toBe(4.25);

    const reader = (world as unknown as { fxprReader: FxprResponseReader }).fxprReader;
    if (lastStepPacket !== undefined) {
      assertDoesNotRetain(reader, lastStepPacket.buffer);
    }
    expect(reader.view.byteLength).toBe(0);
    expect(reader.u32.byteLength).toBe(0);
    expect(reader.f32.byteLength).toBe(0);
    expect(reader.bytes.byteLength).toBe(0);
    world.free();
  });

  it('inlines Fxp1RigidBody rotation normalization, Fxp1Collider.setHalfExtents guard, and wire-codec quaternion encoding identically', () => {
    registerNativePhysicsHost(makeStubHost());
    const world = new Fxp1World(3, { x: 0, y: -9.81, z: 0 });
    const body = world.createRigidBody(Fxp1RigidBodyDesc.kinematicPositionBased());
    const col = world.createCollider(Fxp1ColliderDesc.cuboid(1, 2, 3), body);
    const syncSpy = vi.spyOn(world, 'syncColliderUpdate');

    // Numeric angle, non-unit quat, degenerate zero/NaN quat.
    body.setRotation(Math.PI / 2);
    expect(body.rotation().z).toBeCloseTo(Math.SQRT1_2, 6);
    expect(body.rotation().w).toBeCloseTo(Math.SQRT1_2, 6);
    body.setNextKinematicRotation({ x: 0, y: 3, z: 0, w: 4 });
    expect(body.nextRotation().y).toBeCloseTo(0.6, 6);
    expect(body.nextRotation().w).toBeCloseTo(0.8, 6);
    body.setRotation({ x: 0, y: 0, z: 0, w: 0 });
    expect(body.rotation()).toEqual({ x: 0, y: 0, z: 0, w: 1 });
    body.setNextKinematicRotation({ x: Number.NaN, y: 0, z: 0, w: 1 });
    expect(body.nextRotation()).toEqual({ x: 0, y: 0, z: 0, w: 1 });

    // Unchanged halfExtents skips syncColliderUpdate; changed extents still emit.
    col.setHalfExtents({ x: 1, y: 2, z: 3 });
    expect(syncSpy).toHaveBeenCalledTimes(0);
    col.setHalfExtents({ x: 1, y: 2, z: 3.5 });
    expect(syncSpy).toHaveBeenCalledTimes(1);
    expect(col.halfExtents()).toEqual({ x: 1, y: 2, z: 3.5 });

    // Wire-codec putNormalizedQuat matches normUnitQuat exactly.
    const samples = [
      { x: 0, y: 0, z: 0, w: 1 },
      { x: 0.5, y: -1.5, z: 2.0, w: 3.0 },
      { x: 0, y: 0, z: 0, w: 0 },
      { x: Number.NaN, y: 1, z: 0, w: 0 },
    ];
    for (const r of samples) {
      const enc = new Fxp1StreamEncoder(FXP1_MAGIC, FXP1_VERSION, 256);
      const bodyDesc = Fxp1RigidBodyDesc.dynamic().setRotation(r);
      encodeUpsertRigidBody(enc, 7, bodyDesc);
      const bytes = enc.finish();
      const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const expected = normUnitQuat(r);
      // 16B header + 8B record header + 4B handle + 4B flags/axes/dom + 12B translation = 44
      expect(dv.getFloat32(44, true)).toBeCloseTo(expected.x, 6);
      expect(dv.getFloat32(48, true)).toBeCloseTo(expected.y, 6);
      expect(dv.getFloat32(52, true)).toBeCloseTo(expected.z, 6);
      expect(dv.getFloat32(56, true)).toBeCloseTo(expected.w, 6);

      const encCol = new Fxp1StreamEncoder(FXP1_MAGIC, FXP1_VERSION, 256);
      const colDesc = Fxp1ColliderDesc.ball(1).setRotation(r);
      encodeUpsertCollider(encCol, 9, 7, colDesc, 3);
      const colBytes = encCol.finish();
      const cdv = new DataView(colBytes.buffer, colBytes.byteOffset, colBytes.byteLength);
      // 16B header + 8B rec hdr + 4B colHandle + 4B parent + 12B flags/events + 12B trans = 56
      expect(cdv.getFloat32(56, true)).toBeCloseTo(expected.x, 6);
      expect(cdv.getFloat32(60, true)).toBeCloseTo(expected.y, 6);
      expect(cdv.getFloat32(64, true)).toBeCloseTo(expected.z, 6);
      expect(cdv.getFloat32(68, true)).toBeCloseTo(expected.w, 6);
    }

    world.free();
  });
});
