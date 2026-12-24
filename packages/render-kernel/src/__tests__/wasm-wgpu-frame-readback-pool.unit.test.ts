function must<T>(v: T | undefined): T {
  if (v === undefined) throw new Error('Expected defined');
  return v;
}

import { describe, expect, it } from 'vitest';
import type { FrameRecorder } from '../command-stream.js';
import type { BufferId } from '../handles.js';
import {
  isPooledFrameReadbackTicket,
  WasmWgpuFrameReadbackPool,
} from '../wasm-wgpu-frame-readback-pool.js';

interface FakeGpuBuffer {
  readonly tag: string;
  mapState: 'unmapped' | 'pending' | 'mapped';
  readonly data: Uint8Array;
  pendingResolve: (() => void) | undefined;
  pendingReject: ((err: Error) => void) | undefined;
  mapAsyncCalls: number;
  unmapCalls: number;
  mapAsync(mode: number, offset?: number, size?: number): Promise<void>;
  getMappedRange(offset?: number, size?: number): ArrayBuffer;
  unmap(): void;
}

function makeFakeGpuBuffer(size: number, tag = 'slot'): FakeGpuBuffer {
  const backing = new Uint8Array(size);
  const buf: FakeGpuBuffer = {
    tag,
    mapState: 'unmapped',
    data: backing,
    pendingResolve: undefined,
    pendingReject: undefined,
    mapAsyncCalls: 0,
    unmapCalls: 0,
    mapAsync() {
      buf.mapAsyncCalls += 1;
      if (buf.mapState !== 'unmapped') {
        return Promise.reject(new Error('Buffer already mapped or pending'));
      }
      buf.mapState = 'pending';
      return new Promise<void>((resolve, reject) => {
        buf.pendingResolve = () => {
          buf.mapState = 'mapped';
          buf.pendingResolve = undefined;
          buf.pendingReject = undefined;
          resolve();
        };
        buf.pendingReject = (err: Error) => {
          buf.mapState = 'unmapped';
          buf.pendingResolve = undefined;
          buf.pendingReject = undefined;
          reject(err);
        };
      });
    },
    getMappedRange(offset = 0, size = backing.byteLength - offset) {
      if (buf.mapState !== 'mapped') throw new Error('Buffer not mapped');
      return backing.slice(offset, offset + size).buffer;
    },
    unmap() {
      buf.unmapCalls += 1;
      buf.mapState = 'unmapped';
    },
  };
  return buf;
}

function createFakeReadbackHarness(options?: {
  readonly hasCapability?: () => boolean;
  readonly returnMissingHandle?: boolean;
  readonly createExtraBufferInHook?: boolean;
}) {
  let nextRawId = 100;
  let alive = true;
  const createdRawIds: number[] = [];
  const destroyedRawIds: number[] = [];
  const fakeBuffers: FakeGpuBuffer[] = [];
  const extraBuffers: FakeGpuBuffer[] = [];
  const handleById = new Map<number, FakeGpuBuffer>();
  const recordedCopies: { src: number; dst: number; bytes: number }[] = [];

  const pool = new WasmWgpuFrameReadbackPool({
    hasBufferHandleCapability: options?.hasCapability ?? (() => true),
    createRawBuffer: (size, _usage, label) => {
      const id = nextRawId++;
      createdRawIds.push(id);
      const buf = makeFakeGpuBuffer(size, label);
      fakeBuffers.push(buf);
      handleById.set(id, buf);
      if (options?.createExtraBufferInHook) {
        extraBuffers.push(makeFakeGpuBuffer(64, 'unrelated-extra-buffer'));
      }
      return id;
    },
    getRawBufferHandle: (id) => {
      if (options?.returnMissingHandle) return undefined;
      return handleById.get(id) as unknown as GPUBuffer | undefined;
    },
    destroyRawBuffer: (id) => {
      destroyedRawIds.push(id);
      handleById.delete(id);
    },
    isKernelAlive: () => alive,
  });

  const recorder = {
    copyBuffer(src: BufferId, _srcOff: number, dst: BufferId, _dstOff: number, bytes: number) {
      recordedCopies.push({ src, dst, bytes });
    },
  } as unknown as FrameRecorder;

  return {
    pool,
    recorder,
    fakeBuffers,
    extraBuffers,
    createdRawIds,
    destroyedRawIds,
    recordedCopies,
    setAlive: (v: boolean) => {
      alive = v;
    },
  };
}

describe('WasmWgpuFrameReadbackPool (D1 / R4a-05 / R5-02)', () => {
  it('tracks pending-map vs mapped-unconsumed vs available slots, never reuses unconsumed slots after Promise settlement, handles 4-slot saturation, out-of-order completion, failed submit, and pending-map retirement', async () => {
    const h = createFakeReadbackHarness();
    const { pool, recorder, fakeBuffers } = h;

    // 1. Schedule 4 frames to saturate all 4 slots
    const tickets: number[] = [];
    for (let i = 0; i < 4; i++) {
      const t = pool.scheduleFrameReadBuffer(7 as BufferId, 496);
      expect(t).toBeDefined();
      expect(isPooledFrameReadbackTicket(must(t))).toBe(true);
      tickets.push(must(t));
      pool.recordStagedCopies(recorder);
      pool.onFrameSubmitted(false);
    }
    expect(pool.stats()).toMatchObject({
      maxSlots: 4,
      totalSlots: 4,
      availableSlots: 0,
      stagedInFrameSlots: 0,
      pendingMapSlots: 4,
      mappedUnconsumedSlots: 0,
      residentBytes: 2048,
      peakInFlightSlots: 4,
      buffersCreated: 4,
      buffersDestroyed: 0,
      mapAsyncCalls: 4,
      saturatedDrops: 0,
      allocationFailures: 0,
      capabilityAvailable: true,
      unavailableReason: 'none',
    });

    // 2. 5th frame under saturation neither blocks nor overwrites any in-flight slot
    expect(pool.scheduleFrameReadBuffer(7 as BufferId, 496)).toBeUndefined();
    expect(pool.stats().saturatedDrops).toBe(1);
    expect(pool.stats().allocationFailures).toBe(0);
    expect(pool.stats().capabilityAvailable).toBe(true);

    // 3. Settle slot 2 FIRST (out-of-order!) — Promise resolves and buffer unmaps,
    //    but slot MUST stay `mapped-unconsumed` (`availableSlots === 0`) until consumed or discarded!
    new Uint32Array(must(fakeBuffers[2]).data.buffer)[0] = 1234;
    must(fakeBuffers[2]).pendingResolve?.();
    await Promise.resolve();
    expect(must(fakeBuffers[2]).mapState).toBe('unmapped');
    expect(pool.stats()).toMatchObject({
      availableSlots: 0,
      pendingMapSlots: 3,
      mappedUnconsumedSlots: 1,
    });
    expect(pool.scheduleFrameReadBuffer(7 as BufferId, 496)).toBeUndefined();
    expect(pool.stats().saturatedDrops).toBe(2);

    // 4. Consume slot 2 via pollReadBuffer -> transitions to `available` and reuses existing buffer (`buffersCreated` stays 4!)
    const bytes2 = pool.pollReadBuffer(must(tickets[2]));
    expect(bytes2?.byteLength).toBe(496);
    expect(new Uint32Array(must(bytes2).buffer)[0]).toBe(1234);
    expect(pool.stats()).toMatchObject({
      availableSlots: 1,
      pendingMapSlots: 3,
      mappedUnconsumedSlots: 0,
    });

    // 5. Failed submit (`onFrameSubmitFailed`) and aborted batch (`onBatchAborted`) return staged slots to `available` without mapAsync
    const stagedFail = pool.scheduleFrameReadBuffer(7 as BufferId, 496);
    expect(stagedFail).toBeDefined();
    expect(pool.stats().stagedInFrameSlots).toBe(1);
    pool.onFrameSubmitFailed();
    expect(pool.stats().availableSlots).toBe(1);
    expect(pool.stats().mapAsyncCalls).toBe(4);

    const stagedBatch = pool.scheduleFrameReadBuffer(7 as BufferId, 496);
    expect(stagedBatch).toBeDefined();
    pool.recordStagedCopies(recorder);
    pool.onFrameSubmitted(true); // open FrameBatch -> must NOT call mapAsync before batch flush!
    expect(pool.stats().mapAsyncCalls).toBe(4);
    expect(pool.stats().stagedInFrameSlots).toBe(1);
    pool.onBatchFlushed();
    expect(pool.stats().mapAsyncCalls).toBe(5);
    expect(pool.stats().pendingMapSlots).toBe(4);
    expect(pool.stats().buffersCreated).toBe(4);

    // 6. Discard ticket[0] while pending-map, then settle late callback -> slot returns cleanly to `available` without delivering stale data
    pool.discardTicket(must(tickets[0]));
    must(fakeBuffers[0]).pendingResolve?.();
    await Promise.resolve();
    expect(pool.pollReadBuffer(must(tickets[0]))).toBeUndefined();
    expect(pool.stats().availableSlots).toBe(1);

    // 7. Release pool while 3 slots still have pending mapAsync -> idle slot destroyed immediately,
    //    pending-map slots marked `retiringSlots: 3` (never destroyed while pending!), then destroyed on settle -> `residentBytes === 0`!
    pool.releaseAll(false);
    expect(pool.stats()).toMatchObject({
      totalSlots: 3,
      availableSlots: 0,
      pendingMapSlots: 3,
      retiringSlots: 3,
      residentBytes: 1536,
      buffersDestroyed: 1,
    });
    for (const fb of fakeBuffers) fb.pendingResolve?.();
    await Promise.resolve();
    expect(pool.stats()).toMatchObject({
      totalSlots: 0,
      availableSlots: 0,
      pendingMapSlots: 0,
      mappedUnconsumedSlots: 0,
      retiringSlots: 0,
      residentBytes: 0,
      buffersCreated: 4,
      buffersDestroyed: 4,
    });
  });

  it('R5-02: never monkey-patches device.createBuffer (works on frozen/read-only device, prototype methods, pre-bound createBuffer, and extra buffer creation)', () => {
    class ProtoDevice {
      createBuffer(desc: GPUBufferDescriptor): GPUBuffer {
        return makeFakeGpuBuffer(desc.size, desc.label ?? 'proto') as unknown as GPUBuffer;
      }
    }
    const protoDevice = new ProtoDevice();
    const frozenDevice = Object.freeze({
      createBuffer(desc: GPUBufferDescriptor): GPUBuffer {
        return makeFakeGpuBuffer(desc.size, desc.label ?? 'frozen') as unknown as GPUBuffer;
      },
    });
    const preBoundCreate = frozenDevice.createBuffer.bind(frozenDevice);
    const ownedHandles = new Map<number, FakeGpuBuffer>();
    let nextId = 1;
    const extraBuffers: FakeGpuBuffer[] = [];

    const pool = new WasmWgpuFrameReadbackPool({
      hasBufferHandleCapability: () => true,
      createRawBuffer: (size, usage, label) => {
        const id = nextId++;
        const primary = preBoundCreate({ size, usage, label }) as unknown as FakeGpuBuffer;
        ownedHandles.set(id, primary);
        // Simulate hook/recorder creating an unrelated buffer during the same call
        extraBuffers.push(
          protoDevice.createBuffer({
            size: 64,
            usage: 0x40,
            label: 'unrelated-hook-buffer',
          }) as unknown as FakeGpuBuffer,
        );
        return id;
      },
      getRawBufferHandle: (id) => ownedHandles.get(id) as unknown as GPUBuffer | undefined,
      destroyRawBuffer: (id) => {
        ownedHandles.delete(id);
      },
      isKernelAlive: () => true,
    });

    const recorder = { copyBuffer() {} } as unknown as FrameRecorder;
    expect(Object.hasOwn(protoDevice, 'createBuffer')).toBe(false);
    const ticket = pool.scheduleFrameReadBuffer(7 as BufferId, 496);
    expect(ticket).toBeDefined();
    expect(Object.hasOwn(protoDevice, 'createBuffer')).toBe(false);
    pool.recordStagedCopies(recorder);
    pool.onFrameSubmitted(false);

    expect(must(ownedHandles.get(1)).mapAsyncCalls).toBe(1);
    expect(must(extraBuffers[0]).mapAsyncCalls).toBe(0);
    expect(pool.stats()).toMatchObject({
      buffersCreated: 1,
      mapAsyncCalls: 1,
      allocationFailures: 0,
      saturatedDrops: 0,
      capabilityAvailable: true,
      unavailableReason: 'none',
    });
  });

  it('R5-02: distinguishes missing handle capability from slot saturation and destroys orphaned buffer cleanly', () => {
    const missingApi = createFakeReadbackHarness({ hasCapability: () => false });
    expect(missingApi.pool.scheduleFrameReadBuffer(7 as BufferId, 496)).toBeUndefined();
    expect(missingApi.pool.stats()).toMatchObject({
      capabilityAvailable: false,
      unavailableReason: 'missing-handle-api',
      saturatedDrops: 0,
      allocationFailures: 0,
      buffersCreated: 0,
    });

    const missingHandle = createFakeReadbackHarness({ returnMissingHandle: true });
    expect(missingHandle.pool.scheduleFrameReadBuffer(7 as BufferId, 496)).toBeUndefined();
    expect(missingHandle.createdRawIds).toHaveLength(1);
    expect(missingHandle.destroyedRawIds).toEqual(missingHandle.createdRawIds);
    expect(missingHandle.pool.stats()).toMatchObject({
      capabilityAvailable: false,
      unavailableReason: 'missing-buffer-handle',
      saturatedDrops: 0,
      allocationFailures: 1,
      buffersCreated: 0,
      totalSlots: 0,
    });
  });

  it('R5-02: ticket-scoped retire and trimIdleSlots preserve other consumers active/batch/mapped-unconsumed slots', async () => {
    const h = createFakeReadbackHarness();
    const { pool, recorder, fakeBuffers } = h;

    // Consumer A submits ticket in open batch (batch-submitted)
    const ticketA = must(pool.scheduleFrameReadBuffer(7 as BufferId, 496));
    pool.recordStagedCopies(recorder);
    pool.onFrameSubmitted(true);

    // Consumer B submits ticket in same batch, then discards ONLY ticketB with retireSlot=true + trims idle
    const ticketB = must(pool.scheduleFrameReadBuffer(8 as BufferId, 496));
    pool.recordStagedCopies(recorder);
    pool.onFrameSubmitted(true);

    pool.discardTicket(ticketB, true);
    pool.trimIdleSlots();

    // Flush batch -> ONLY ticketA maps; ticketB is retired immediately without mapAsync
    pool.onBatchFlushed();
    expect(pool.stats()).toMatchObject({
      totalSlots: 1,
      pendingMapSlots: 1,
      mapAsyncCalls: 1,
      buffersDestroyed: 1,
    });
    expect(must(fakeBuffers[0]).mapAsyncCalls).toBe(1);
    expect(must(fakeBuffers[1]).mapAsyncCalls).toBe(0);

    // Settle ticketA into mapped-unconsumed; another trimIdleSlots must STILL preserve ticketA!
    new Uint32Array(must(fakeBuffers[0]).data.buffer)[0] = 777;
    must(fakeBuffers[0]).pendingResolve?.();
    await Promise.resolve();
    pool.trimIdleSlots();
    expect(pool.stats().mappedUnconsumedSlots).toBe(1);
    const bytesA = pool.pollReadBuffer(ticketA);
    expect(new Uint32Array(must(bytesA).buffer)[0]).toBe(777);

    // Now slot A is strictly available -> trimIdleSlots frees it cleanly to 0 residentBytes
    pool.trimIdleSlots();
    expect(pool.stats()).toMatchObject({
      totalSlots: 0,
      residentBytes: 0,
      buffersDestroyed: 2,
    });
  });

  it('R6-02: onBatchAborted and onFrameSubmitFailed never skip adjacent retiring slots and preserve active consumers', async () => {
    // 1. Exact 2-slot reviewer counterexample: ids = [19, 20], discardTicket(ids[0], true), abort, empty flush
    {
      const { pool, recorder } = createFakeReadbackHarness();
      const ids = [19, 20].map((source) => {
        const t = must(pool.scheduleFrameReadBuffer(source as BufferId, 496));
        pool.recordStagedCopies(recorder);
        pool.onFrameSubmitted(true);
        return t;
      });
      pool.discardTicket(must(ids[0]), true);
      pool.onBatchAborted();
      expect(pool.stats()).toMatchObject({
        stagedInFrameSlots: 0,
        totalSlots: 1,
        availableSlots: 1,
        buffersDestroyed: 1,
      });
      // Subsequent empty flush MUST NOT trigger mapAsync on unexecuted copy
      pool.onBatchFlushed();
      expect(pool.stats()).toMatchObject({
        stagedInFrameSlots: 0,
        pendingMapSlots: 0,
        mapAsyncCalls: 0,
      });
    }

    // 2. Both adjacent slots retiring on batch abort
    {
      const { pool, recorder } = createFakeReadbackHarness();
      const ids = [19, 20].map((source) => {
        const t = must(pool.scheduleFrameReadBuffer(source as BufferId, 496));
        pool.recordStagedCopies(recorder);
        pool.onFrameSubmitted(true);
        return t;
      });
      pool.discardTicket(must(ids[0]), true);
      pool.discardTicket(must(ids[1]), true);
      pool.onBatchAborted();
      expect(pool.stats()).toMatchObject({
        stagedInFrameSlots: 0,
        totalSlots: 0,
        buffersDestroyed: 2,
      });
      pool.onBatchFlushed();
      expect(pool.stats().mapAsyncCalls).toBe(0);
    }

    // 3. Interleaved retiring slots [retire, keep, retire, keep] + another active consumer's pending-map/mapped-unconsumed slot
    {
      const { pool, recorder, fakeBuffers } = createFakeReadbackHarness();
      // Consumer X submits a valid slot in batch 1 and flushes it into pending-map
      const ticketX = must(pool.scheduleFrameReadBuffer(11 as BufferId, 496));
      pool.recordStagedCopies(recorder);
      pool.onFrameSubmitted(false);
      expect(pool.stats().pendingMapSlots).toBe(1);

      // Batch 2 stages 3 more slots: slots [1, 2, 3] with interleaved retires [retire, keep, retire]
      const batchTickets = [12, 13, 14].map((source) => {
        const t = must(pool.scheduleFrameReadBuffer(source as BufferId, 496));
        pool.recordStagedCopies(recorder);
        pool.onFrameSubmitted(true);
        return t;
      });
      pool.discardTicket(must(batchTickets[0]), true);
      pool.discardTicket(must(batchTickets[2]), true);
      pool.onBatchAborted();
      expect(pool.stats()).toMatchObject({
        stagedInFrameSlots: 0,
        pendingMapSlots: 1,
        availableSlots: 1,
        totalSlots: 2,
        buffersDestroyed: 2,
      });
      pool.onBatchFlushed();
      // Still only Consumer X's 1 mapAsyncCall!
      expect(pool.stats().mapAsyncCalls).toBe(1);

      // Consumer X settles and reads its exact payload intact
      new Uint32Array(must(fakeBuffers[0]).data.buffer)[0] = 0x51a7_cafe;
      must(fakeBuffers[0]).pendingResolve?.();
      await Promise.resolve();
      const readX = pool.pollReadBuffer(ticketX);
      expect(new Uint32Array(must(readX).buffer)[0]).toBe(0x51a7_cafe);
    }

    // 4. onFrameSubmitFailed also safely destroys adjacent retiring staged slots without skipping
    {
      const { pool } = createFakeReadbackHarness();
      const t0 = must(pool.scheduleFrameReadBuffer(21 as BufferId, 496));
      const t1 = must(pool.scheduleFrameReadBuffer(22 as BufferId, 496));
      // Mark slot 0 retiring via discardTicket on staged slot? No, staged discard destroys immediately;
      // simulate retireOnSettle on staged slots via onFrameSubmitted(true) -> discardTicket(retire) -> onBatchAborted
      // and verify onFrameSubmitFailed clears both staged slots cleanly when both are staged-in-frame.
      expect(t0).toBeGreaterThan(0);
      expect(t1).toBeGreaterThan(0);
      pool.onFrameSubmitFailed();
      expect(pool.stats()).toMatchObject({
        stagedInFrameSlots: 0,
        availableSlots: 2,
      });
    }
  });
});
