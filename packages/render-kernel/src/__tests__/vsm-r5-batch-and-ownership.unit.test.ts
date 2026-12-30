import { ClusterLodController } from '@forgeax/engine-shader/feature-cluster-lod';
import {
  normalizeVirtualShadowMapDynamicBudgetOptions,
  type PrepareVirtualShadowMapFrameInput,
  VirtualShadowMapController,
  VsmDeferredBufferRetirementQueue,
  VsmDynamicBudgetFeedbackController,
} from '@forgeax/engine-shader/feature-vsm';
import {
  isVirtualShadowMapPlanCurrent,
  resolveClusterLodConfig,
} from '@forgeax/engine-shader/kernel-frame';
import { describe, expect, expectTypeOf, it } from 'vitest';
import type { FrameRecorder } from '../command-stream.js';
import type { KernelAssetApi } from '../contract.js';
import { ok } from '../errors.js';
import type { BufferId, SamplerId, TextureId } from '../handles.js';
import { WasmWgpuFrameReadbackPool } from '../wasm-wgpu-frame-readback-pool.js';

function must<T>(v: T | undefined): T {
  if (v === undefined) throw new Error('Expected defined');
  return v;
}

interface FakeGpuBuffer {
  mapState: 'unmapped' | 'pending' | 'mapped';
  readonly data: Uint8Array;
  pendingResolve: (() => void) | undefined;
  mapAsyncCalls: number;
  mapAsync(mode: number, offset?: number, size?: number): Promise<void>;
  getMappedRange(offset?: number, size?: number): ArrayBuffer;
  unmap(): void;
}

function createSharedPoolAssets(options?: {
  readonly returnMissingHandle?: boolean;
  readonly includeLegacyFallback?: boolean;
}) {
  let nextRawId = 100;
  let nextLegacyTicket = 0x8000_0001;
  const fakeBuffers: FakeGpuBuffer[] = [];
  const handleById = new Map<number, FakeGpuBuffer>();
  const legacyPayloads = new Map<number, Uint8Array>();

  const pool = new WasmWgpuFrameReadbackPool({
    hasBufferHandleCapability: () => true,
    createRawBuffer: (size) => {
      const id = nextRawId++;
      const backing = new Uint8Array(size);
      const buf: FakeGpuBuffer = {
        mapState: 'unmapped',
        data: backing,
        pendingResolve: undefined,
        mapAsyncCalls: 0,
        mapAsync() {
          buf.mapAsyncCalls += 1;
          buf.mapState = 'pending';
          return new Promise<void>((resolve) => {
            buf.pendingResolve = () => {
              buf.mapState = 'mapped';
              buf.pendingResolve = undefined;
              resolve();
            };
          });
        },
        getMappedRange(offset = 0, sz = backing.byteLength - offset) {
          return backing.slice(offset, offset + sz).buffer;
        },
        unmap() {
          buf.mapState = 'unmapped';
        },
      };
      fakeBuffers.push(buf);
      handleById.set(id, buf);
      return id;
    },
    getRawBufferHandle: (id) =>
      options?.returnMissingHandle
        ? undefined
        : (handleById.get(id) as unknown as GPUBuffer | undefined),
    destroyRawBuffer: (id) => {
      handleById.delete(id);
    },
    isKernelAlive: () => true,
  });

  const recorder = { copyBuffer() {} } as unknown as FrameRecorder;
  const assets: Partial<KernelAssetApi> = {
    scheduleFrameReadBuffer: (id, size) => pool.scheduleFrameReadBuffer(id, size),
    abandonStagedFrameReadBuffer: (t) => pool.abandonStagedTicket(t),
    discardReadbackTicket: (t, opts) => {
      if (t >= 0x8000_0001) {
        legacyPayloads.delete(t);
        return;
      }
      pool.discardTicket(t, opts?.retireSlot === true);
    },
    trimIdleFrameReadbackPool: () => pool.trimIdleSlots(),
    releaseFrameReadbackPool: () => pool.releaseAll(false),
    getFrameReadbackPoolStats: () => pool.stats(),
    pollReadBuffer: (t) => {
      if (t >= 0x8000_0001) {
        const bytes = legacyPayloads.get(t);
        if (bytes !== undefined) legacyPayloads.delete(t);
        return bytes;
      }
      return pool.pollReadBuffer(t);
    },
    ...(options?.includeLegacyFallback
      ? {
          beginReadBuffer: (_id: BufferId, size: number) => {
            const ticket = nextLegacyTicket++;
            const buf = new Uint8Array(size);
            new Uint32Array(buf.buffer)[0] = 600; // requestedPages
            legacyPayloads.set(ticket, buf);
            return ticket;
          },
        }
      : {}),
  };

  return {
    pool,
    recorder,
    fakeBuffers,
    assets: assets as KernelAssetApi,
  };
}

describe('VSM R5-01 & R5-02 batch boundaries and per-controller readback ownership', () => {
  it('R5-01: 1 abort and 4 consecutive batch aborts leave zero phantom in-flight tickets and allow immediate 5th retry sampling', async () => {
    const h = createSharedPoolAssets();
    const ctrl = new VsmDynamicBudgetFeedbackController();
    const opts = normalizeVirtualShadowMapDynamicBudgetOptions({ enabled: true });

    const runAbortedBatch = (frameIdx: number) => {
      ctrl.beginFrameBatch();
      ctrl.pollBeforePrepare({
        options: opts,
        assets: h.assets,
        deviceEpoch: 1,
        poolBufferId: 7 as BufferId,
        poolCapacity: 512,
        clipmapLevels: 3,
        committedGeneration: 1,
        currentFrameIndex: frameIdx,
      });
      ctrl.stageBeforeSubmit({
        enabled: true,
        assets: h.assets,
        deviceEpoch: 1,
        poolBufferId: 7 as BufferId,
        poolCapacity: 512,
        clipmapLevels: 3,
        submittedLodBias: 0,
      });
      h.pool.recordStagedCopies(h.recorder);
      h.pool.onFrameSubmitted(true);
      ctrl.commitStagedOrIssue({
        enabled: true,
        assets: h.assets,
        deviceEpoch: 1,
        poolBufferId: 7 as BufferId,
        poolCapacity: 512,
        clipmapLevels: 3,
        projectionGeneration: 1,
        committedFrameIndex: frameIdx,
        submittedLodBias: 0,
      });
      h.pool.onBatchAborted();
      ctrl.abortFrameBatch(h.assets, 1);
    };

    // 1 abort check
    runAbortedBatch(1);
    expect(ctrl.snapshot()).toMatchObject({
      feedbackReadbacksIssued: 0,
      inFlightCount: 0,
      feedbackTicketsReclaimed: 0,
    });
    expect(h.pool.stats()).toMatchObject({
      availableSlots: 1,
      stagedInFrameSlots: 0,
      mapAsyncCalls: 0,
    });

    // 3 more consecutive aborts (4 total)
    for (let i = 2; i <= 4; i++) runAbortedBatch(i);
    expect(ctrl.snapshot()).toMatchObject({
      feedbackReadbacksIssued: 0,
      inFlightCount: 0,
      feedbackTicketsReclaimed: 0,
    });
    expect(h.pool.stats()).toMatchObject({
      availableSlots: 1,
      stagedInFrameSlots: 0,
      mapAsyncCalls: 0,
    });

    // 5th normal retry immediately stages, flushes, and delivers pressure feedback
    ctrl.beginFrameBatch();
    ctrl.pollBeforePrepare({
      options: opts,
      assets: h.assets,
      deviceEpoch: 1,
      poolBufferId: 7 as BufferId,
      poolCapacity: 512,
      clipmapLevels: 3,
      committedGeneration: 1,
      currentFrameIndex: 5,
    });
    ctrl.stageBeforeSubmit({
      enabled: true,
      assets: h.assets,
      deviceEpoch: 1,
      poolBufferId: 7 as BufferId,
      poolCapacity: 512,
      clipmapLevels: 3,
      submittedLodBias: 0,
    });
    expect(h.pool.stats().stagedInFrameSlots).toBe(1);
    h.pool.recordStagedCopies(h.recorder);
    h.pool.onFrameSubmitted(true);
    ctrl.commitStagedOrIssue({
      enabled: true,
      assets: h.assets,
      deviceEpoch: 1,
      poolBufferId: 7 as BufferId,
      poolCapacity: 512,
      clipmapLevels: 3,
      projectionGeneration: 1,
      committedFrameIndex: 5,
      submittedLodBias: 0,
    });
    // Not yet published before outermost endFrameBatch!
    expect(ctrl.snapshot().feedbackReadbacksIssued).toBe(0);
    expect(h.pool.stats().mapAsyncCalls).toBe(0);

    h.pool.onBatchFlushed();
    ctrl.endFrameBatch(true, h.assets, 1);
    expect(ctrl.snapshot()).toMatchObject({
      feedbackReadbacksIssued: 1,
      inFlightCount: 1,
    });
    expect(h.pool.stats().mapAsyncCalls).toBe(1);

    // Resolve GPU feedback with high pressure (> 0.85 load) and verify next frame applies it
    const words = new Uint32Array(must(h.fakeBuffers[0]).data.buffer);
    words[0] = 600; // requestedPages > 512 capacity
    must(h.fakeBuffers[0]).pendingResolve?.();
    await Promise.resolve();
    const bias = ctrl.pollBeforePrepare({
      options: opts,
      assets: h.assets,
      deviceEpoch: 1,
      poolBufferId: 7 as BufferId,
      poolCapacity: 512,
      clipmapLevels: 3,
      committedGeneration: 1,
      currentFrameIndex: 6,
    });
    expect(bias).toBeGreaterThan(0);
    expect(ctrl.snapshot().feedbackUpdatesApplied).toBe(1);
  });

  it('R5-01: nested batch commits ONLY at outermost endFrameBatch, and endFrameBatch(false) rolls back all pending tickets', () => {
    const h = createSharedPoolAssets();
    const ctrl = new VsmDynamicBudgetFeedbackController();
    const opts = normalizeVirtualShadowMapDynamicBudgetOptions({ enabled: true });

    // Nested success: outer begin -> inner begin -> view 1 -> inner end (no commit yet) -> view 2 -> outer end (commits both!)
    ctrl.beginFrameBatch();
    ctrl.beginFrameBatch();
    for (const frameIdx of [1, 2]) {
      ctrl.pollBeforePrepare({
        options: opts,
        assets: h.assets,
        deviceEpoch: 1,
        poolBufferId: 7 as BufferId,
        poolCapacity: 512,
        clipmapLevels: 3,
        committedGeneration: 1,
        currentFrameIndex: frameIdx,
      });
      ctrl.stageBeforeSubmit({
        enabled: true,
        assets: h.assets,
        deviceEpoch: 1,
        poolBufferId: 7 as BufferId,
        poolCapacity: 512,
        clipmapLevels: 3,
        submittedLodBias: 0,
      });
      h.pool.recordStagedCopies(h.recorder);
      h.pool.onFrameSubmitted(true);
      ctrl.commitStagedOrIssue({
        enabled: true,
        assets: h.assets,
        deviceEpoch: 1,
        poolBufferId: 7 as BufferId,
        poolCapacity: 512,
        clipmapLevels: 3,
        projectionGeneration: 1,
        committedFrameIndex: frameIdx,
        submittedLodBias: 0,
      });
      if (frameIdx === 1) {
        ctrl.endFrameBatch(true, h.assets, 1); // inner end
        expect(ctrl.snapshot().feedbackReadbacksIssued).toBe(0);
        expect(ctrl.snapshot().inFlightCount).toBe(0);
      }
    }
    h.pool.onBatchFlushed();
    ctrl.endFrameBatch(true, h.assets, 1); // outer end
    expect(ctrl.snapshot()).toMatchObject({
      feedbackReadbacksIssued: 2,
      inFlightCount: 2,
    });
    expect(h.pool.stats().mapAsyncCalls).toBe(2);

    // Next batch fails on endFrameBatch(false) -> zero new tickets issued
    ctrl.beginFrameBatch();
    ctrl.stageBeforeSubmit({
      enabled: true,
      assets: h.assets,
      deviceEpoch: 1,
      poolBufferId: 7 as BufferId,
      poolCapacity: 512,
      clipmapLevels: 3,
      submittedLodBias: 0,
    });
    h.pool.recordStagedCopies(h.recorder);
    h.pool.onFrameSubmitted(true);
    ctrl.commitStagedOrIssue({
      enabled: true,
      assets: h.assets,
      deviceEpoch: 1,
      poolBufferId: 7 as BufferId,
      poolCapacity: 512,
      clipmapLevels: 3,
      projectionGeneration: 1,
      committedFrameIndex: 3,
      submittedLodBias: 0,
    });
    h.pool.onBatchAborted();
    ctrl.endFrameBatch(false, h.assets, 1);
    expect(ctrl.snapshot()).toMatchObject({
      feedbackReadbacksIssued: 2,
      inFlightCount: 2,
    });
    expect(h.pool.stats().mapAsyncCalls).toBe(2);
  });

  function createBatchFixture(onSubmittedWorkDone?: () => Promise<void>) {
    const live = new Set<BufferId>();
    const destroyed: BufferId[] = [];
    const writes = new Map<BufferId, Uint8Array>();
    let nextBufId = 1;
    let nextTexId = 1;
    let nextShaderId = 1;
    let nextSamplerId = 1;
    const h = createSharedPoolAssets();
    const unexpectedFrameCall = (): never => {
      throw new Error('Unexpected frame call in the VSM ownership fixture');
    };
    const fakeKernel = {
      backendKind: 'rust-wasm-rhi' as const,
      beginFrame: unexpectedFrameCall,
      cull: unexpectedFrameCall,
      submitFrame: unexpectedFrameCall,
      isDisposed: () => false,
      deviceLimits: () => ({ maxStorageBuffersPerShaderStage: 8 }),
      ...(onSubmittedWorkDone ? { onSubmittedWorkDone } : {}),
    };
    const fullAssets = {
      ...h.assets,
      createBuffer() {
        const value = nextBufId++ as BufferId;
        live.add(value);
        return { ok: true as const, value };
      },
      writeBuffer(id: BufferId, offset: number, bytes: Uint8Array) {
        if (offset === 0) writes.set(id, bytes.slice());
        return { ok: true as const, value: undefined };
      },
      destroyBuffer(id: BufferId) {
        live.delete(id);
        destroyed.push(id);
        return ok(undefined);
      },
      createTexture: () => ({ ok: true as const, value: nextTexId++ }),
      destroyTexture: () => {},
      createSampler: () => ({ ok: true as const, value: nextSamplerId++ }),
      destroySampler: () => {},
      registerShaderProgram: () => ({ ok: true as const, value: nextShaderId++ }),
      destroyShaderProgram: () => {},
    } as unknown as KernelAssetApi;

    const clusterController = new ClusterLodController(fakeKernel, fullAssets, () => true);
    const vsm = new VirtualShadowMapController(fakeKernel, fullAssets);
    const makeInput = (camX: number) => ({
      supportsCompute: true,
      deferredPath: true,
      isMsaa: false,
      viewWidth: 256,
      viewHeight: 256,
      hdrFormat: 'rgba16float' as GPUTextureFormat,
      camera: {
        position: [camX, 2.5, 0] as const,
        viewProj: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -camX, -2.5, 0, 1]),
        viewMatrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -camX, -2.5, 0, 1]),
        projectionMatrix: new Float32Array(16),
      },
      lights: [
        {
          id: 1,
          kind: 'directional' as const,
          direction: [0, -1, 0] as const,
          color: [1, 1, 1] as const,
          intensity: 1,
          castShadow: true,
          shadowDistance: 80,
        },
      ],
      shadowLightIdx: 0,
      hasContactShadow: false,
      defaultWhiteTexture: 1 as TextureId,
      defaultMaterialSampler: 1 as SamplerId,
      rowToObjectId: [] as readonly number[],
      resolveObject: () => undefined,
      meshesById: new Map() as never,
      materialsByKey: new Map() as never,
      materialsById: new Map() as never,
      materialMetaById: new Map() as never,
      clusterController,
      clusterConfig: resolveClusterLodConfig(undefined),
      options: {
        enabled: true,
        clipmapLevels: 3 as const,
        firstLevelExtent: 32,
        middleLevelExtent: 64,
        maxPhysicalPages: 256,
        dynamicBudget: { enabled: true },
      },
    });

    return {
      h,
      vsm,
      clusterController,
      makeInput,
      writes,
      live,
      destroyed,
      fullAssets,
      kernel: fakeKernel,
    };
  }

  it.each([
    'resolve',
    'reject',
    'throw',
    'throw-after-flush',
    'recover',
  ] as const)('settles external retirement once during synchronous %s reentry', async (mode) => {
    const queue = new VsmDeferredBufferRetirementQueue();
    const error = new Error('completion registration failed');
    const events: string[] = [];
    const {
      kernel,
      vsm,
      clusterController,
      fullAssets: assets,
      destroyed,
    } = createBatchFixture(() => {
      if (mode === 'throw') throw error;
      if (mode === 'recover') queue.dropOnDeviceRecovery();
      else queue.flushImmediate(assets, () => events.push('flush'));
      if (mode === 'throw-after-flush') throw error;
      return mode === 'reject' ? Promise.reject(error) : Promise.resolve();
    });
    try {
      const buffer = assets.createBuffer({ size: 64, usage: 128 });
      if (!buffer.ok) throw buffer.error;
      const register = () =>
        queue.retireBuffers({
          kernel,
          assets,
          deviceEpoch: 1,
          buffers: [buffer.value],
          bytes: 64,
          usedInSubmittedFrame: true,
          countAsPoolRetirement: true,
          onRetired: () => events.push('async'),
        });
      if (mode === 'throw' || mode === 'throw-after-flush') expect(register).toThrow(error);
      else register();
      const released = mode !== 'recover' && mode !== 'throw';
      expect(events).toEqual(released ? ['flush'] : []);
      expect(queue.pendingCount).toBe(0);
      expect(queue.retiringBytes).toBe(0);
      await Promise.resolve();
      queue.flushImmediate(assets, () => events.push('late'));
      expect(events).toEqual(released ? ['flush'] : []);
      expect(destroyed).toEqual(released ? [buffer.value] : []);
      if (mode === 'throw') assets.destroyBuffer(buffer.value);
    } finally {
      vsm.dispose();
      clusterController.dispose();
    }
  });

  it('keeps external queue subclasses and proxies independent of controller hooks', () => {
    class GameQueue extends VsmDeferredBufferRetirementQueue {
      generation = 7;
      deviceGeneration = 23;
      destroyBuffers(): never {
        throw new Error('unrelated operation');
      }
    }
    const queue = new Proxy(new GameQueue(), {
      get(target, key, receiver) {
        if (typeof key === 'symbol') throw new Error('unexpected public operation');
        return Reflect.get(target, key, receiver);
      },
    });
    const { kernel, vsm, clusterController, fullAssets: assets, destroyed } = createBatchFixture();
    try {
      const buffer = assets.createBuffer({ size: 64, usage: 128 });
      if (!buffer.ok) throw buffer.error;
      let calls = 0;
      queue.retireBuffers({
        kernel,
        assets,
        deviceEpoch: 1,
        buffers: [buffer.value],
        bytes: 64,
        usedInSubmittedFrame: false,
        countAsPoolRetirement: true,
        onRetired: () => {
          calls++;
        },
      });
      queue.flushImmediate(assets, () => {
        calls++;
      });
      queue.dropOnDeviceRecovery();
      expect([calls, queue.generation, queue.deviceGeneration]).toEqual([1, 7, 23]);
      expect(destroyed).toEqual([buffer.value]);
    } finally {
      vsm.dispose();
      clusterController.dispose();
    }
  });

  it('keeps ownership hooks off the public retirement queue contract', () => {
    type Request = Parameters<VsmDeferredBufferRetirementQueue['retireBuffers']>[0];
    expectTypeOf<Request>().toExtend<Record<string, unknown>>();
    expectTypeOf<keyof VsmDeferredBufferRetirementQueue>().toEqualTypeOf<
      'pendingCount' | 'retiringBytes' | 'retireBuffers' | 'dropOnDeviceRecovery' | 'flushImmediate'
    >();
  });

  it.each([
    'empty',
    'immediate',
    'fulfilled',
    'rejected',
    'metadata',
    'closed',
  ] as const)('preserves the public retirement callback receiver for %s requests', async (mode) => {
    const queue = new VsmDeferredBufferRetirementQueue();
    const deferred = mode === 'fulfilled' || mode === 'rejected';
    const {
      kernel,
      vsm,
      clusterController,
      fullAssets: assets,
      destroyed,
    } = createBatchFixture(() =>
      mode === 'rejected' ? Promise.reject(new Error('device lost')) : Promise.resolve(),
    );
    try {
      const buffers: BufferId[] = [];
      if (mode !== 'empty') {
        const buffer = assets.createBuffer({ size: 64, usage: 128 });
        if (!buffer.ok) throw buffer.error;
        buffers.push(buffer.value);
      }
      const receivers: unknown[] = [];
      const request = {
        kernel,
        assets,
        deviceEpoch: 1,
        buffers,
        bytes: buffers.length * 64,
        usedInSubmittedFrame: deferred,
        countAsPoolRetirement: true,
        onRetired(pool: boolean) {
          expect(pool).toBe(true);
          receivers.push(this);
        },
      };
      // User metadata on a structural request does not control the queue.
      if (mode === 'metadata') Object.assign(request, { isCurrent: false });
      const input =
        mode === 'closed'
          ? new Proxy(request, {
              get(target, key, receiver) {
                if (!Object.hasOwn(target, key)) throw new Error('Undeclared retirement field');
                return Reflect.get(target, key, receiver);
              },
            })
          : request;
      queue.retireBuffers(input);
      expect(queue.pendingCount).toBe(deferred ? 1 : 0);
      if (deferred) expect(receivers).toHaveLength(0);
      await Promise.resolve();
      expect(receivers).toHaveLength(1);
      expect(receivers[0]).toBe(input);
      expect(destroyed).toEqual(buffers);
      expect(queue.pendingCount).toBe(0);
      expect(queue.retiringBytes).toBe(0);
    } finally {
      vsm.dispose();
      clusterController.dispose();
    }
  });

  it.each([
    'prepare',
    'dispose',
  ] as const)('supports a transparent controller proxy on %s', (step) => {
    const { vsm, makeInput, clusterController, live } = createBatchFixture();
    const proxy = new Proxy(vsm, {});
    try {
      must((step === 'prepare' ? proxy : vsm).prepareFrame(makeInput(0)));
      expect(live.size).toBeGreaterThan(0);
      proxy.dispose();
      expect(live.size).toBe(0);
    } finally {
      vsm.dispose();
      clusterController.dispose();
    }
  });

  it('expires borrowed VSM buffers across replacement or discard without affecting other owners', () => {
    const a = createBatchFixture();
    const b = createBatchFixture();
    try {
      const plan = must(a.vsm.prepareFrame(a.makeInput(0)));
      const copy = { ...plan, shaders: { ...plan.shaders } };
      const other = must(b.vsm.prepareFrame(b.makeInput(0)));
      a.vsm.commitPreparedFrame();
      expect(isVirtualShadowMapPlanCurrent(copy)).toBe(true);
      const next = must(a.vsm.prepareFrame(a.makeInput(1)));
      expect(isVirtualShadowMapPlanCurrent(plan)).toBe(false);
      expect(isVirtualShadowMapPlanCurrent(copy)).toBe(false);
      expect(isVirtualShadowMapPlanCurrent(next)).toBe(true);
      a.vsm.discardPreparedFrame();
      expect(isVirtualShadowMapPlanCurrent(next)).toBe(false);
      expect(isVirtualShadowMapPlanCurrent(other)).toBe(true);
      b.vsm.recover();
      expect(isVirtualShadowMapPlanCurrent(other)).toBe(false);
    } finally {
      a.vsm.dispose();
      b.vsm.dispose();
      a.clusterController.dispose();
      b.clusterController.dispose();
    }
  });

  it('keeps application lifecycle names available to controller subclasses', () => {
    class GameController extends VirtualShadowMapController {
      readonly preparing = 'scene';
      readonly disposing = 'scene';
      readonly disposeResources = 'scene';
      readonly prepareCurrentFrame = 'scene';
      readonly flushUpload = 'game';
      readonly checkPreparation = 'game';
      readonly writeFrameInput = 'game';
    }
    const { vsm, makeInput, fullAssets, kernel, clusterController, live } = createBatchFixture();
    const custom = new GameController(kernel, fullAssets);
    try {
      must(custom.prepareFrame(makeInput(0)));
      expect(custom.preparing).toBe('scene');
      custom.dispose();
      expect(custom.disposing).toBe('scene');
      expect(live.size).toBe(0);
    } finally {
      custom.dispose();
      vsm.dispose();
      clusterController.dispose();
    }
  });

  it('stops rolling back a replacement after its device is lost', () => {
    const error = new Error('registration failed');
    const { vsm, makeInput, clusterController, destroyed, fullAssets } = createBatchFixture(() => {
      throw error;
    });
    const input = makeInput(0);
    const prepare = (pages: number) =>
      vsm.prepareFrame({
        ...input,
        options: { ...input.options, maxPhysicalPages: pages, dynamicBudget: false },
      });
    const destroy = fullAssets.destroyBuffer.bind(fullAssets);
    try {
      must(prepare(256));
      vsm.commitPreparedFrame();
      const before = destroyed.length;
      fullAssets.destroyBuffer = (id) => {
        const result = destroy(id);
        if (destroyed.length === before + 1) vsm.recover();
        return result;
      };
      expect(() => prepare(128)).toThrow(error);
      expect(destroyed).toHaveLength(before + 1);
      expect(vsm.currentPlan).toBeUndefined();
      fullAssets.destroyBuffer = destroy;
      must(prepare(128));
      vsm.commitPreparedFrame();
      expect(must(vsm.diagnostics).committedSubmissionSerial).toBe(2);
    } finally {
      fullAssets.destroyBuffer = destroy;
      vsm.dispose();
      clusterController.dispose();
    }
  });

  it('withdraws the superseded plan before entering a completion hook', async () => {
    let registrations = 0;
    const { vsm, makeInput, clusterController } = createBatchFixture(() => {
      registrations += 1;
      vsm.commitPreparedFrame();
      return Promise.resolve();
    });
    const input = makeInput(0);
    const prepare = (pages: number) =>
      vsm.prepareFrame({
        ...input,
        options: { ...input.options, maxPhysicalPages: pages, dynamicBudget: false },
      });
    try {
      must(prepare(256));
      vsm.commitPreparedFrame();
      must(prepare(256));
      const next = must(prepare(128));
      expect(registrations).toBeGreaterThan(0);
      expect(vsm.currentPlan).toBe(next);
      expect(must(vsm.diagnostics).committedSubmissionSerial).toBe(1);
      vsm.commitPreparedFrame();
      await Promise.resolve();
      expect(must(vsm.diagnostics).committedSubmissionSerial).toBe(2);
      expect(must(vsm.diagnostics).lifecycle.pendingRetirements).toBe(0);
    } finally {
      vsm.dispose();
      clusterController.dispose();
    }
  });

  it.each([
    'pool',
    'projection',
  ] as const)('withdraws a transferred %s when a later completion hook ends the batch', async (first) => {
    const pending: (() => void)[] = [];
    const { vsm, makeInput, clusterController, live } = createBatchFixture(() => {
      if (pending.length === 1) vsm.endFrameBatch();
      return new Promise<void>((resolve) => pending.push(resolve));
    });
    const input = makeInput(0);
    const prepare = (grow: boolean) =>
      vsm.prepareFrame({
        ...input,
        viewWidth: grow && first === 'projection' ? 512 : 256,
        options: {
          ...input.options,
          captureProjectedShadow: true,
          maxPhysicalPages: grow && first === 'pool' ? 128 : 256,
          maxWindowClusterIndices: grow ? 65536 : 12,
          maxRasterWindows: 16,
          dynamicBudget: false,
        },
      });
    try {
      must(prepare(false));
      vsm.commitPreparedFrame();
      vsm.beginFrameBatch();
      const prev = must(prepare(false));
      vsm.commitPreparedFrame();
      expect(prepare(true)).toBeUndefined();
      expect(pending).toHaveLength(2);
      expect(vsm.currentPlan).toBeUndefined();
      if (first === 'pool') expect(must(vsm.diagnostics).buffers).toBeUndefined();
      expect(must(vsm.diagnostics).activeBufferBytes).toBeGreaterThan(0);
      expect(vsm.diagnostics?.lifecycle.pendingRetirements).toBe(1);
      const old = first === 'pool' ? prev.depthPoolBuffer : prev.projectedShadowReadbackBuffer;
      expect(live.has(old)).toBe(true);
      for (const resolve of pending) resolve();
      await Promise.resolve();
      expect(live.has(old)).toBe(false);
      expect(await vsm.readGpuAttribution()).toBeUndefined();
      const retry = must(prepare(false));
      expect(live.has(retry.depthPoolBuffer)).toBe(true);
      expect(live.has(retry.projectedShadowReadbackBuffer)).toBe(true);
    } finally {
      vsm.dispose();
      clusterController.dispose();
    }
  });

  it.each([
    'dispose',
    'discardPreparedFrame',
  ] as const)('hands off the old pool before immediate destruction triggers %s', (cancel) => {
    const { vsm, makeInput, clusterController, live, destroyed, fullAssets } = createBatchFixture();
    const input = makeInput(0);
    const prepare = (pages: number) =>
      vsm.prepareFrame({
        ...input,
        options: { ...input.options, maxPhysicalPages: pages, dynamicBudget: false },
      });
    try {
      must(prepare(256));
      vsm.commitPreparedFrame();
      const destroy = fullAssets.destroyBuffer.bind(fullAssets);
      let first = true;
      fullAssets.destroyBuffer = (id) => {
        const result = destroy(id);
        if (first) {
          first = false;
          vsm[cancel]();
        }
        return result;
      };
      expect(prepare(128)).toBeUndefined();
      expect(first).toBe(false);
      expect(vsm.currentPlan).toBeUndefined();
      if (cancel === 'discardPreparedFrame') {
        const retry = must(prepare(256));
        expect(live.has(retry.depthPoolBuffer)).toBe(true);
      }
      vsm.dispose();
      expect(live.size).toBe(0);
      expect(new Set(destroyed).size).toBe(destroyed.length);
    } finally {
      vsm.dispose();
      clusterController.dispose();
    }
  });

  it('publishes the successful retirement when a later group fails to register', async () => {
    const pending: (() => void)[] = [];
    const fault = new Error('Work completion unavailable');
    const { vsm, makeInput, clusterController, live } = createBatchFixture(() => {
      if (pending.length === 1) throw fault;
      return new Promise<void>((resolve) => pending.push(resolve));
    });
    try {
      const input = makeInput(0);
      const first = must(vsm.prepareFrame(input));
      vsm.commitPreparedFrame();
      expect(() => vsm.prepareFrame({ ...input, options: { enabled: false } })).toThrow(fault);
      expect(vsm.diagnostics?.lifecycle.pendingRetirements).toBe(1);
      expect(vsm.diagnostics?.retiringBufferBytes).toBeGreaterThan(0);
      expect(live.has(first.depthPoolBuffer)).toBe(true);
      pending[0]?.();
      await Promise.resolve();
      expect(vsm.diagnostics?.lifecycle.pendingRetirements).toBe(0);
      expect(live.has(first.depthPoolBuffer)).toBe(false);
      expect(live.has(first.regularCastersBuffer)).toBe(true);
    } finally {
      vsm.dispose();
      clusterController.dispose();
    }
  });

  it('charges the optional projection buffer until its last reader completes', async () => {
    const pending: (() => void)[] = [];
    const { vsm, makeInput, clusterController, live } = createBatchFixture(
      () => new Promise<void>((done) => pending.push(done)),
    );
    const input = makeInput(0);
    const prepare = (captureProjectedShadow: boolean) => {
      const plan = must(
        vsm.prepareFrame({
          ...input,
          options: { ...input.options, captureProjectedShadow, dynamicBudget: false },
        }),
      );
      vsm.commitPreparedFrame();
      return plan;
    };
    try {
      const base = prepare(false).diagnostics.activeBufferBytes;
      const captured = prepare(true);
      const size = input.viewWidth * input.viewHeight * 4;
      expect(captured.diagnostics.activeBufferBytes).toBe(base + size);
      const next = prepare(false);
      expect(next.diagnostics.activeBufferBytes).toBe(base);
      expect(next.diagnostics.retiringBufferBytes).toBe(size);
      expect(live.has(captured.projectedShadowReadbackBuffer)).toBe(true);
      expect(pending).toHaveLength(1);
      pending[0]?.();
      await Promise.resolve();
      expect(vsm.diagnostics?.retiringBufferBytes).toBe(0);
      expect(live.has(captured.projectedShadowReadbackBuffer)).toBe(false);
    } finally {
      vsm.dispose();
      clusterController.dispose();
    }
  });

  it.each([
    'abort',
    'discard',
    'end',
  ] as const)('does not release the pool used by a retry when a completion hook triggers %s', async (action) => {
    let interrupt = false;
    const pending: (() => void)[] = [];
    let cancel: () => void;
    const { vsm, makeInput, clusterController, live, destroyed } = createBatchFixture(() => {
      if (interrupt) cancel();
      return new Promise<void>((done) => pending.push(done));
    });
    const input = makeInput(0);
    const prepare = (maxPhysicalPages: number) =>
      vsm.prepareFrame({
        ...input,
        options: { ...input.options, maxPhysicalPages, dynamicBudget: false },
      });
    cancel = () => {
      if (action === 'abort') vsm.abortFrameBatch();
      else if (action === 'discard') vsm.discardPreparedFrame();
      else vsm.endFrameBatch();
    };
    try {
      const previous = must(prepare(64));
      vsm.commitPreparedFrame();
      const pool = must(prepare(256));
      vsm.commitPreparedFrame();
      expect(pending).toHaveLength(1);
      if (action !== 'discard') {
        vsm.beginFrameBatch();
        must(prepare(256));
        vsm.commitPreparedFrame();
      }
      interrupt = true;
      expect(prepare(128)).toBeUndefined();
      interrupt = false;
      const retry = must(prepare(256));
      expect(retry.depthPoolBuffer).toBe(pool.depthPoolBuffer);
      vsm.commitPreparedFrame();
      expect(pending).toHaveLength(2);
      for (const done of pending.reverse()) {
        done();
        await Promise.resolve();
        expect(live.has(retry.depthPoolBuffer)).toBe(true);
      }
      expect(live.has(previous.depthPoolBuffer)).toBe(false);
      vsm.dispose();
      expect(destroyed.length).toBe(new Set(destroyed).size);
      expect(live.size).toBe(0);
    } finally {
      vsm.dispose();
      clusterController.dispose();
    }
  });

  it('keeps submitted work slices alive after replacing and discarding a sibling', async () => {
    const pending: (() => void)[] = [];
    const { vsm, makeInput, clusterController, live, destroyed } = createBatchFixture(
      () => new Promise<void>((resolve) => pending.push(resolve)),
    );
    const input = makeInput(0);
    const prepare = (maxWindowClusterIndices: number) =>
      must(
        vsm.prepareFrame({
          ...input,
          options: {
            ...input.options,
            maxWindowClusterIndices,
            maxRasterWindows: 16,
            dynamicBudget: false,
          },
        }),
      );
    try {
      const first = prepare(12);
      vsm.commitPreparedFrame();
      const second = prepare(65536);
      expect(second.clusterWindowIndicesBuffer).not.toBe(first.clusterWindowIndicesBuffer);
      expect(second.regularCastersBuffer).toBe(first.regularCastersBuffer);
      expect(second.rasterDrawsBuffer).toBe(first.rasterDrawsBuffer);
      vsm.discardPreparedFrame();
      vsm.prepareFrame({ ...input, options: { enabled: false } });
      for (const buffer of [
        first.regularCastersBuffer,
        first.rasterDrawsBuffer,
        first.clusterWindowIndicesBuffer,
      ]) {
        expect(live.has(buffer)).toBe(true);
      }
      for (const done of pending) done();
      await Promise.resolve();
      expect(live.size).toBe(0);
      expect(destroyed.length).toBe(new Set(destroyed).size);
    } finally {
      vsm.dispose();
      clusterController.dispose();
    }
  });

  for (const transition of ['dispose', 'recover'] as const) {
    it.each([
      'disable',
      'replace',
      'work',
      'projection',
    ] as const)(`keeps a single buffer owner when the completion hook calls ${transition} during %s`, async (change) => {
      for (const throws of [true, false]) {
        const failure = new Error('Registration failed after transition');
        let count = 0;
        const { vsm, makeInput, clusterController, live, destroyed } = createBatchFixture(
          (): Promise<void> => {
            count++;
            if (transition === 'dispose') {
              vsm.dispose();
            } else {
              vsm.recover();
              // The replacement device can immediately reuse every numeric buffer ID.
              destroyed.length = 0;
            }
            if (throws) throw failure;
            return Promise.resolve();
          },
        );
        const input = makeInput(0);
        const prepare = (next: boolean) =>
          vsm.prepareFrame({
            ...input,
            viewWidth: next && change === 'projection' ? 512 : 256,
            options: {
              ...input.options,
              enabled: !next || change !== 'disable',
              captureProjectedShadow: change === 'projection',
              maxPhysicalPages: next && change === 'replace' ? 128 : 256,
              maxWindowClusterIndices: next && change === 'work' ? 65536 : 12,
              maxRasterWindows: 16,
              dynamicBudget: false,
            },
          });
        try {
          must(prepare(false));
          vsm.commitPreparedFrame();
          if (throws) {
            expect(() => prepare(true)).toThrow(failure);
          } else {
            expect(prepare(true)).toBeUndefined();
          }
          await Promise.resolve();
          expect(count).toBe(1);
          vsm.dispose();
          if (transition === 'dispose') {
            expect(live.size).toBe(0);
            expect(destroyed.length).toBe(new Set(destroyed).size);
          } else {
            expect(destroyed).toEqual([]);
          }
        } finally {
          vsm.dispose();
          clusterController.dispose();
        }
      }
    });
  }

  it.each([
    'replace',
    'disable',
    'work',
  ] as const)('keeps ownership across repeated synchronous completion failures on %s', async (mode) => {
    const failure = new Error('Completion unavailable');
    let blocked = true;
    const pending: ((error: Error) => void)[] = [];
    const { vsm, makeInput, clusterController, live, destroyed } = createBatchFixture(() => {
      if (blocked) throw failure;
      return new Promise<void>((_, reject) => pending.push(reject));
    });
    const input = makeInput(0);
    const prepare = (change = false) =>
      vsm.prepareFrame({
        ...input,
        options: {
          ...input.options,
          enabled: !change || mode !== 'disable',
          maxPhysicalPages: change && mode === 'replace' ? 128 : 256,
          maxWindowClusterIndices: change && mode === 'work' ? 65536 : 12,
          maxRasterWindows: 16,
          dynamicBudget: false,
        },
      });
    try {
      vsm.beginFrameBatch();
      const first = must(prepare());
      vsm.commitPreparedFrame();
      vsm.abortFrameBatch();
      const original = new Set(live);
      for (let i = 0; i < 3; i++) {
        try {
          prepare(true);
          throw new Error('Missing completion error');
        } catch (error) {
          expect(error).toBe(failure);
        }
        expect(live).toEqual(original);
      }
      const retry = must(prepare());
      expect(retry.depthPoolBuffer).toBe(first.depthPoolBuffer);
      expect(retry.uncachedFullReset).toBe(true);
      expect(retry.diagnostics.retiringBufferBytes).toBe(0);
      expect(retry.diagnostics.lifecycle.pendingRetirements).toBe(0);
      vsm.commitPreparedFrame();
      blocked = false;
      const next = prepare(true);
      expect(!!next).toBe(mode !== 'disable');
      const retired = mode === 'work' ? first.clusterWindowIndicesBuffer : first.depthPoolBuffer;
      expect(live.has(retired)).toBe(true);
      expect(pending.length).toBeGreaterThan(0);
      for (const reject of pending) reject(new Error('Device lost'));
      await Promise.resolve();
      expect(live.has(retired)).toBe(false);
      if (next) expect(live.has(next.depthPoolBuffer)).toBe(true);
    } finally {
      vsm.dispose();
      clusterController.dispose();
    }
    expect(live.size).toBe(0);
    expect(new Set(destroyed).size).toBe(destroyed.length);
  });

  it('rebuilds the same pool after a submitted pan, including a discarded retry', () => {
    const { vsm, clusterController, makeInput, writes } = createBatchFixture();
    const prepare = (x: number) => {
      const input = makeInput(x);
      const view = must(
        vsm.prepareFrame({ ...input, options: { ...input.options, dynamicBudget: false } }),
      );
      const bytes = must(writes.get(view.frameUniformBuffer));
      const u = new Int32Array(bytes.buffer, bytes.byteOffset, 36);
      return {
        pool: view.depthPoolBuffer,
        reset: view.uncachedFullReset,
        generation: u[31],
        delta: [u[32], u[33]],
        uniformReset: u[34],
        reason: u[35],
      };
    };
    try {
      const warm = prepare(0);
      vsm.commitPreparedFrame();
      vsm.beginFrameBatch();
      const shifted = prepare(1);
      expect(shifted.pool).toBe(warm.pool);
      expect(shifted.delta).not.toEqual([0, 0]);
      expect(shifted.reset).toBe(false);
      vsm.commitPreparedFrame();
      vsm.abortFrameBatch();

      for (let attempt = 0; attempt < 2; attempt++) {
        vsm.beginFrameBatch();
        expect(prepare(0)).toMatchObject({ pool: warm.pool, reset: true, uniformReset: 1 });
        vsm.commitPreparedFrame();
        vsm.abortFrameBatch();
        expect(vsm.diagnostics?.committedSubmissionSerial).toBe(1);
      }
      const retry = prepare(0);
      expect(retry.pool).toBe(warm.pool);
      expect(retry.reset).toBe(true);
      expect(retry.uniformReset).toBe(1);
      expect(retry.reason).not.toBe(0);
      expect(retry.generation).not.toBe(warm.generation);
      expect(retry.delta).toEqual([0, 0]);
      vsm.discardPreparedFrame();
      expect(prepare(0)).toEqual(retry);
      vsm.commitPreparedFrame();
      expect(prepare(0)).toMatchObject({
        reset: false,
        uniformReset: 0,
        generation: retry.generation,
      });
    } finally {
      vsm.dispose();
      clusterController.dispose();
    }
  });

  it('R5-01: VirtualShadowMapController preserves intra-batch view state, rolls back projections & dirty boxes on batch abort, and preserves single-frame discardPreparedFrame', () => {
    const { h, vsm, makeInput } = createBatchFixture();

    // Establish initial committed Frame 1 outside batch
    const f1 = vsm.prepareFrame(makeInput(0));
    expect(f1).toBeDefined();
    h.pool.recordStagedCopies(h.recorder);
    h.pool.onFrameSubmitted(false);
    vsm.commitPreparedFrame();
    const committedSerialAfterF1 = must(vsm.diagnostics).committedSubmissionSerial;
    const committedGenAfterF1 = must(vsm.diagnostics).committedProjectionGeneration;
    expect(committedSerialAfterF1).toBe(1);
    expect(must(vsm.diagnostics).submissionState).toBe('committed');

    // Queue a dirty caster AABB edit, then run a 2-view batch where View 1 succeeds and View 2 aborts the batch!
    vsm.recordInvalidatedWorldBounds(-2, 0, -6, 2, 4, -2);
    vsm.beginFrameBatch();
    // A preparation alone leaves the old mapping and dirty box available for retry.
    const staged = must(vsm.prepareFrame(makeInput(0)));
    expect(staged.diagnostics.invalidRectCount).toBeGreaterThan(0);
    vsm.discardPreparedFrame();
    h.pool.onBatchAborted();
    vsm.abortFrameBatch();
    vsm.beginFrameBatch();
    const v1 = vsm.prepareFrame(makeInput(0));
    expect(must(v1).uncachedFullReset).toBe(false);
    expect(v1).toBeDefined();
    expect(must(v1).diagnostics.invalidRectCount).toBeGreaterThan(0);
    h.pool.recordStagedCopies(h.recorder);
    h.pool.onFrameSubmitted(true);
    vsm.commitPreparedFrame();
    // View 2 inside the SAME batch sees View 1's state (dirty box already consumed for View 2!)
    const v2 = vsm.prepareFrame(makeInput(1.5));
    expect(v2).toBeDefined();
    expect(must(v2).diagnostics.invalidRectCount).toBe(0);
    expect(must(v2).diagnostics.submissionState).toBe('prepared');
    // View 2 fails -> discardPreparedFrame + abortFrameBatch!
    vsm.discardPreparedFrame();
    h.pool.onBatchAborted();
    vsm.abortFrameBatch();

    expect(must(vsm.diagnostics).submissionState).toBe('discarded');
    expect(must(vsm.diagnostics).committedSubmissionSerial).toBe(committedSerialAfterF1);
    expect(must(vsm.diagnostics).committedProjectionGeneration).toBe(committedGenAfterF1);
    expect(must(vsm.diagnostics).dynamicBudget?.feedbackReadbacksIssued).toBe(1);

    // A full rebuild covers all pending boxes, even after a discarded retry.
    const retry = must(vsm.prepareFrame(makeInput(0)));
    expect(retry.uncachedFullReset).toBe(true);
    expect(retry.diagnostics.invalidRectCount).toBe(0);
    vsm.discardPreparedFrame();
    expect(must(vsm.diagnostics).submissionState).toBe('discarded');
    const retry2 = vsm.prepareFrame(makeInput(0));
    expect(must(retry2).uncachedFullReset).toBe(true);
    h.pool.recordStagedCopies(h.recorder);
    h.pool.onFrameSubmitted(false);
    vsm.commitPreparedFrame();
    expect(must(vsm.diagnostics).submissionState).toBe('committed');
    expect(must(vsm.diagnostics).committedSubmissionSerial).toBe(committedSerialAfterF1 + 1);
  });

  it('R5-02: dual-consumer reclaimAndReset never destroys another consumer un-flushed, pending-map, or mapped-unconsumed slot', async () => {
    const h = createSharedPoolAssets();
    const ctrlA = new VsmDynamicBudgetFeedbackController();
    const ctrlB = new VsmDynamicBudgetFeedbackController();
    const opts = normalizeVirtualShadowMapDynamicBudgetOptions({ enabled: true });

    // Controller A submits inside an open batch (not yet flushed)
    ctrlA.beginFrameBatch();
    ctrlA.pollBeforePrepare({
      options: opts,
      assets: h.assets,
      deviceEpoch: 1,
      poolBufferId: 7 as BufferId,
      poolCapacity: 512,
      clipmapLevels: 3,
      committedGeneration: 1,
      currentFrameIndex: 1,
    });
    ctrlA.stageBeforeSubmit({
      enabled: true,
      assets: h.assets,
      deviceEpoch: 1,
      poolBufferId: 7 as BufferId,
      poolCapacity: 512,
      clipmapLevels: 3,
      submittedLodBias: 0,
    });
    h.pool.recordStagedCopies(h.recorder);
    h.pool.onFrameSubmitted(true);
    ctrlA.commitStagedOrIssue({
      enabled: true,
      assets: h.assets,
      deviceEpoch: 1,
      poolBufferId: 7 as BufferId,
      poolCapacity: 512,
      clipmapLevels: 3,
      projectionGeneration: 1,
      committedFrameIndex: 1,
      submittedLodBias: 0,
    });
    expect(h.pool.stats().totalSlots).toBe(1);

    // Controller B resets on the SAME shared assets -> MUST NOT touch Controller A's slot!
    ctrlB.reclaimAndReset(h.assets, 1, false);
    expect(h.pool.stats().totalSlots).toBe(1);
    expect(h.pool.stats().stagedInFrameSlots).toBe(1);

    // Flush batch -> Controller A's slot maps cleanly!
    h.pool.onBatchFlushed();
    ctrlA.endFrameBatch(true, h.assets, 1);
    expect(h.pool.stats().mapAsyncCalls).toBe(1);
    expect(h.pool.stats().pendingMapSlots).toBe(1);

    // Controller B toggles ON, stages & submits its own ticket, then resets again while A is pending-map -> A still untouched!
    ctrlB.pollBeforePrepare({
      options: opts,
      assets: h.assets,
      deviceEpoch: 1,
      poolBufferId: 8 as BufferId,
      poolCapacity: 512,
      clipmapLevels: 3,
      committedGeneration: 1,
      currentFrameIndex: 1,
    });
    ctrlB.stageBeforeSubmit({
      enabled: true,
      assets: h.assets,
      deviceEpoch: 1,
      poolBufferId: 8 as BufferId,
      poolCapacity: 512,
      clipmapLevels: 3,
      submittedLodBias: 0,
    });
    h.pool.recordStagedCopies(h.recorder);
    h.pool.onFrameSubmitted(false);
    ctrlB.commitStagedOrIssue({
      enabled: true,
      assets: h.assets,
      deviceEpoch: 1,
      poolBufferId: 8 as BufferId,
      poolCapacity: 512,
      clipmapLevels: 3,
      projectionGeneration: 1,
      committedFrameIndex: 1,
      submittedLodBias: 0,
    });
    expect(h.pool.stats().pendingMapSlots).toBe(2);
    ctrlB.reclaimAndReset(h.assets, 1, false);

    // Settle BOTH buffers -> B's slot retires cleanly; A's slot stays mapped-unconsumed and delivers its pressure!
    new Uint32Array(must(h.fakeBuffers[0]).data.buffer)[0] = 600;
    must(h.fakeBuffers[0]).pendingResolve?.();
    must(h.fakeBuffers[1]).pendingResolve?.();
    await Promise.resolve();

    expect(h.pool.stats()).toMatchObject({
      totalSlots: 1,
      mappedUnconsumedSlots: 1,
      buffersDestroyed: 1,
    });

    // Late reset by B while A is mapped-unconsumed STILL preserves A!
    ctrlB.reclaimAndReset(h.assets, 1, false);
    expect(h.pool.stats().mappedUnconsumedSlots).toBe(1);

    const biasA = ctrlA.pollBeforePrepare({
      options: opts,
      assets: h.assets,
      deviceEpoch: 1,
      poolBufferId: 7 as BufferId,
      poolCapacity: 512,
      clipmapLevels: 3,
      committedGeneration: 1,
      currentFrameIndex: 2,
    });
    expect(biasA).toBeGreaterThan(0);

    // Device recovery drops controller state safely without touching new-device tickets
    ctrlA.dropOnDeviceRecovery();
    expect(ctrlA.snapshot().inFlightCount).toBe(0);
    expect(ctrlA.snapshot().enabled).toBe(false);
  });

  it('R5-02: observes missing buffer-handle capability and falls back cleanly instead of silently starving feedback', () => {
    const h = createSharedPoolAssets({
      returnMissingHandle: true,
      includeLegacyFallback: true,
    });
    const ctrl = new VsmDynamicBudgetFeedbackController();
    const opts = normalizeVirtualShadowMapDynamicBudgetOptions({ enabled: true });

    ctrl.pollBeforePrepare({
      options: opts,
      assets: h.assets,
      deviceEpoch: 1,
      poolBufferId: 7 as BufferId,
      poolCapacity: 512,
      clipmapLevels: 3,
      committedGeneration: 1,
      currentFrameIndex: 1,
    });
    ctrl.stageBeforeSubmit({
      enabled: true,
      assets: h.assets,
      deviceEpoch: 1,
      poolBufferId: 7 as BufferId,
      poolCapacity: 512,
      clipmapLevels: 3,
      submittedLodBias: 0,
    });
    expect(h.pool.stats()).toMatchObject({
      capabilityAvailable: false,
      unavailableReason: 'missing-buffer-handle',
      allocationFailures: 1,
      saturatedDrops: 0,
    });

    ctrl.commitStagedOrIssue({
      enabled: true,
      assets: h.assets,
      deviceEpoch: 1,
      poolBufferId: 7 as BufferId,
      poolCapacity: 512,
      clipmapLevels: 3,
      projectionGeneration: 1,
      committedFrameIndex: 1,
      submittedLodBias: 0,
    });
    expect(ctrl.snapshot().transportMode).toBe('legacy-out-of-frame');
    expect(ctrl.snapshot().feedbackReadbacksIssued).toBe(1);
    expect(ctrl.snapshot().poolStats?.capabilityAvailable).toBe(false);
    expect(ctrl.snapshot().poolStats?.unavailableReason).toBe('missing-buffer-handle');
  });

  it('R6-01: outer batch lifetime survives mid-batch VSM and dynamicBudget toggles across commit, abort, endFrameBatch(false), and nested batches', async () => {
    const createVsmHarness = () => {
      let nextBufId = 1;
      let nextTexId = 1;
      let nextShaderId = 1;
      let nextSamplerId = 1;
      const h = createSharedPoolAssets();
      const fakeKernel = {
        isDisposed: () => false,
        deviceLimits: () => ({ maxStorageBuffersPerShaderStage: 8 }),
        waitSubmittedWorkDone: () => Promise.resolve(),
      };
      const fullAssets = {
        ...h.assets,
        createBuffer: () => ({ ok: true as const, value: nextBufId++ as BufferId }),
        writeBuffer: () => ({ ok: true as const, value: undefined }),
        destroyBuffer: () => {},
        createTexture: () => ({ ok: true as const, value: nextTexId++ }),
        destroyTexture: () => {},
        createSampler: () => ({ ok: true as const, value: nextSamplerId++ }),
        destroySampler: () => {},
        registerShaderProgram: () => ({ ok: true as const, value: nextShaderId++ }),
        destroyShaderProgram: () => {},
      } as unknown as KernelAssetApi;
      const clusterController = new ClusterLodController(
        fakeKernel as never,
        fullAssets,
        () => true,
      );
      const vsm = new VirtualShadowMapController(fakeKernel as never, fullAssets);
      const makeInput = (options: PrepareVirtualShadowMapFrameInput['options']) => ({
        supportsCompute: true,
        deferredPath: true,
        isMsaa: false,
        viewWidth: 256,
        viewHeight: 256,
        hdrFormat: 'rgba16float' as GPUTextureFormat,
        camera: {
          position: [0, 2.5, 0] as const,
          viewProj: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, -2.5, 0, 1]),
          viewMatrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, -2.5, 0, 1]),
          projectionMatrix: new Float32Array(16),
        },
        lights: [
          {
            id: 1,
            kind: 'directional' as const,
            direction: [0, -1, 0] as const,
            color: [1, 1, 1] as const,
            intensity: 1,
            castShadow: true,
            shadowDistance: 80,
          },
        ],
        shadowLightIdx: 0,
        hasContactShadow: false,
        defaultWhiteTexture: 1 as TextureId,
        defaultMaterialSampler: 1 as SamplerId,
        rowToObjectId: [] as readonly number[],
        resolveObject: () => undefined,
        meshesById: new Map() as never,
        materialsByKey: new Map() as never,
        materialsById: new Map() as never,
        materialMetaById: new Map() as never,
        clusterController,
        clusterConfig: resolveClusterLodConfig(undefined),
        options,
      });
      const flushAllFakeMaps = async () => {
        for (const buf of h.fakeBuffers) buf.pendingResolve?.();
        await Promise.resolve();
        await Promise.resolve();
      };
      return { h, vsm, makeInput, flushAllFakeMaps };
    };

    const vsmDynOn = {
      enabled: true,
      clipmapLevels: 3 as const,
      firstLevelExtent: 32,
      middleLevelExtent: 64,
      maxPhysicalPages: 256,
      dynamicBudget: { enabled: true },
    };
    const vsmDynOff = { ...vsmDynOn, dynamicBudget: { enabled: false } };

    // Case A: on -> off -> on inside outer batch, then ABORT (exact R6-01a counterexample + dirty edit)
    {
      const { h, vsm, makeInput, flushAllFakeMaps } = createVsmHarness();
      expect(vsm.prepareFrame(makeInput(vsmDynOn))).toBeDefined();
      h.pool.recordStagedCopies(h.recorder);
      h.pool.onFrameSubmitted(false);
      vsm.commitPreparedFrame();
      await flushAllFakeMaps();
      expect(must(vsm.diagnostics).committedSubmissionSerial).toBe(1);
      expect(must(vsm.diagnostics).dynamicBudget.feedbackReadbacksIssued).toBe(1);

      // Queue dirty world box before batch
      vsm.recordInvalidatedWorldBounds(0, 0, 0, 2, 2, 2);

      // Nested outer batch: begin -> begin -> View A off -> View B restore VSM -> inner end -> outer abort
      vsm.beginFrameBatch();
      vsm.beginFrameBatch();
      expect(vsm.prepareFrame(makeInput(false))).toBeUndefined();
      expect(vsm.prepareFrame(makeInput(vsmDynOn))).toBeDefined();
      h.pool.recordStagedCopies(h.recorder);
      h.pool.onFrameSubmitted(true);
      vsm.commitPreparedFrame();

      // Still inside outer batch: diagnostics must NOT report committed serial 2 or issue phantom ticket!
      expect(must(vsm.diagnostics).submissionState).toBe('prepared');
      expect(must(vsm.diagnostics).committedSubmissionSerial).toBe(1);
      expect(must(vsm.diagnostics).dynamicBudget.inFlightCount).toBe(0);

      // Inner end must NOT publish yet
      vsm.endFrameBatch();
      expect(must(vsm.diagnostics).submissionState).toBe('prepared');
      expect(must(vsm.diagnostics).committedSubmissionSerial).toBe(1);

      // Outer abort rolls back serial to 1, discards uncommitted ticket, and forces cold rebuild (retired pool never resurrected)
      h.pool.onBatchAborted();
      vsm.abortFrameBatch();
      expect(must(vsm.diagnostics).committedSubmissionSerial).toBe(1);
      expect(must(vsm.diagnostics).dynamicBudget.feedbackReadbacksIssued).toBe(1);
      expect(must(vsm.diagnostics).dynamicBudget.inFlightCount).toBe(0);
      expect(h.pool.stats().pendingMapSlots).toBe(0);
      expect(h.pool.stats().stagedInFrameSlots).toBe(0);

      // Next retry frame MUST force cold rebuild AND immediately sample from a free slot
      const retryPlan = vsm.prepareFrame(makeInput(vsmDynOn));
      expect(retryPlan).toBeDefined();
      expect(must(vsm.diagnostics).cacheMode).toBe('uncached');
      expect(must(vsm.diagnostics).invalidationReasons.length).toBeGreaterThan(0);
      h.pool.recordStagedCopies(h.recorder);
      h.pool.onFrameSubmitted(false);
      vsm.commitPreparedFrame();
      expect(must(vsm.diagnostics).committedSubmissionSerial).toBe(2);
      expect(must(vsm.diagnostics).dynamicBudget.inFlightCount).toBe(1);
      expect(h.pool.stats().pendingMapSlots).toBe(1);
    }

    // Case B: dynamicBudget off -> on inside batch, then ABORT (exact R6-01b counterexample)
    {
      const { h, vsm, makeInput, flushAllFakeMaps } = createVsmHarness();
      expect(vsm.prepareFrame(makeInput(vsmDynOn))).toBeDefined();
      h.pool.recordStagedCopies(h.recorder);
      h.pool.onFrameSubmitted(false);
      vsm.commitPreparedFrame();
      await flushAllFakeMaps();

      vsm.beginFrameBatch();
      expect(vsm.prepareFrame(makeInput(vsmDynOff))).toBeDefined();
      h.pool.recordStagedCopies(h.recorder);
      h.pool.onFrameSubmitted(true);
      vsm.commitPreparedFrame();

      expect(vsm.prepareFrame(makeInput(vsmDynOn))).toBeDefined();
      h.pool.recordStagedCopies(h.recorder);
      h.pool.onFrameSubmitted(true);
      vsm.commitPreparedFrame();

      expect(must(vsm.diagnostics).submissionState).toBe('prepared');
      expect(must(vsm.diagnostics).dynamicBudget.feedbackReadbacksIssued).toBe(1);
      expect(must(vsm.diagnostics).dynamicBudget.inFlightCount).toBe(0);

      h.pool.onBatchAborted();
      vsm.abortFrameBatch();
      expect(must(vsm.diagnostics).committedSubmissionSerial).toBe(1);
      expect(must(vsm.diagnostics).dynamicBudget.feedbackReadbacksIssued).toBe(1);
      expect(must(vsm.diagnostics).dynamicBudget.inFlightCount).toBe(0);
      expect(h.pool.stats().stagedInFrameSlots).toBe(0);
      expect(h.pool.stats().pendingMapSlots).toBe(0);
    }

    // Case C: cold off -> on inside batch under COMMIT succeeds cleanly and publishes ticket once
    {
      const { h, vsm, makeInput } = createVsmHarness();
      vsm.beginFrameBatch();
      expect(vsm.prepareFrame(makeInput(false))).toBeUndefined();
      expect(vsm.prepareFrame(makeInput(vsmDynOn))).toBeDefined();
      h.pool.recordStagedCopies(h.recorder);
      h.pool.onFrameSubmitted(true);
      vsm.commitPreparedFrame();
      expect(must(vsm.diagnostics).submissionState).toBe('prepared');
      expect(must(vsm.diagnostics).committedSubmissionSerial).toBe(0);
      expect(must(vsm.diagnostics).dynamicBudget.feedbackReadbacksIssued).toBe(0);

      h.pool.onBatchFlushed();
      vsm.endFrameBatch();
      expect(must(vsm.diagnostics).submissionState).toBe('committed');
      expect(must(vsm.diagnostics).committedSubmissionSerial).toBe(1);
      expect(must(vsm.diagnostics).dynamicBudget.feedbackReadbacksIssued).toBe(1);
      expect(must(vsm.diagnostics).dynamicBudget.inFlightCount).toBe(1);
    }

    // Case D: budgetFeedback.endFrameBatch(false) after mid-batch off -> on rolls back cleanly
    {
      const h = createSharedPoolAssets();
      const ctrl = new VsmDynamicBudgetFeedbackController();
      const optsOn = normalizeVirtualShadowMapDynamicBudgetOptions({ enabled: true });
      const optsOff = normalizeVirtualShadowMapDynamicBudgetOptions({ enabled: false });

      ctrl.beginFrameBatch();
      ctrl.pollBeforePrepare({
        options: optsOff,
        assets: h.assets,
        deviceEpoch: 1,
        poolBufferId: 7 as BufferId,
        poolCapacity: 256,
        clipmapLevels: 3,
        committedGeneration: 1,
        currentFrameIndex: 1,
      });
      ctrl.pollBeforePrepare({
        options: optsOn,
        assets: h.assets,
        deviceEpoch: 1,
        poolBufferId: 7 as BufferId,
        poolCapacity: 256,
        clipmapLevels: 3,
        committedGeneration: 1,
        currentFrameIndex: 1,
      });
      ctrl.stageBeforeSubmit({
        enabled: true,
        assets: h.assets,
        deviceEpoch: 1,
        poolBufferId: 7 as BufferId,
        poolCapacity: 256,
        clipmapLevels: 3,
        submittedLodBias: 0,
      });
      h.pool.recordStagedCopies(h.recorder);
      h.pool.onFrameSubmitted(true);
      ctrl.commitStagedOrIssue({
        enabled: true,
        assets: h.assets,
        deviceEpoch: 1,
        poolBufferId: 7 as BufferId,
        poolCapacity: 256,
        clipmapLevels: 3,
        projectionGeneration: 1,
        committedFrameIndex: 1,
        submittedLodBias: 0,
      });
      expect(ctrl.snapshot().feedbackReadbacksIssued).toBe(0);
      expect(ctrl.snapshot().inFlightCount).toBe(0);
      h.pool.onBatchAborted();
      ctrl.endFrameBatch(false, h.assets, 1);
      expect(ctrl.snapshot().feedbackReadbacksIssued).toBe(0);
      expect(ctrl.snapshot().inFlightCount).toBe(0);
      expect(h.pool.stats().stagedInFrameSlots).toBe(0);
    }
  });

  it('R6-03: external readbacks obey committed identity inside un-flushed batches and unused VSM allocates zero batch snapshots', async () => {
    let nextBufId = 1;
    let nextTexId = 1;
    let nextShaderId = 1;
    let nextSamplerId = 1;
    let readBufferCalls = 0;
    let deferredReadResolve: ((bytes: Uint8Array) => void) | undefined;
    let deferNextRead = false;

    const h = createSharedPoolAssets();
    const fakeKernel = {
      isDisposed: () => false,
      deviceLimits: () => ({ maxStorageBuffersPerShaderStage: 8 }),
      waitSubmittedWorkDone: () => Promise.resolve(),
    };
    const fullAssets = {
      ...h.assets,
      createBuffer: () => ({ ok: true as const, value: nextBufId++ as BufferId }),
      writeBuffer: () => ({ ok: true as const, value: undefined }),
      destroyBuffer: () => {},
      createTexture: () => ({ ok: true as const, value: nextTexId++ }),
      destroyTexture: () => {},
      createSampler: () => ({ ok: true as const, value: nextSamplerId++ }),
      destroySampler: () => {},
      registerShaderProgram: () => ({ ok: true as const, value: nextShaderId++ }),
      destroyShaderProgram: () => {},
      readBuffer: async (_id: BufferId, byteLength: number) => {
        readBufferCalls += 1;
        const makeBytes = () => {
          const out = new Uint8Array(byteLength);
          if (byteLength >= 4) new Uint32Array(out.buffer)[0] = 51;
          return out;
        };
        if (deferNextRead) {
          deferNextRead = false;
          return new Promise<Uint8Array>((resolve) => {
            deferredReadResolve = resolve;
          });
        }
        return makeBytes();
      },
    } as unknown as KernelAssetApi;

    const clusterController = new ClusterLodController(fakeKernel as never, fullAssets, () => true);
    const vsm = new VirtualShadowMapController(fakeKernel as never, fullAssets);

    // Part 1: 12 empty begin/end cycles when VSM is completely unused allocate 0 Float32Arrays & 0 GPU resources
    const OrigF32 = globalThis.Float32Array;
    let f32Allocs = 0;
    const ProxyF32 = new Proxy(OrigF32, {
      construct(target, argArray, newTarget) {
        f32Allocs += 1;
        return Reflect.construct(target, argArray, newTarget);
      },
    });
    globalThis.Float32Array = ProxyF32;
    try {
      for (let i = 0; i < 12; i++) {
        vsm.beginFrameBatch();
        vsm.endFrameBatch();
      }
    } finally {
      globalThis.Float32Array = OrigF32;
    }
    expect(f32Allocs).toBe(0);
    expect(nextBufId).toBe(1);
    expect(nextTexId).toBe(1);

    const makeInput = () => ({
      supportsCompute: true,
      deferredPath: true,
      isMsaa: false,
      viewWidth: 256,
      viewHeight: 256,
      hdrFormat: 'rgba16float' as GPUTextureFormat,
      camera: {
        position: [0, 2.5, 0] as const,
        viewProj: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, -2.5, 0, 1]),
        viewMatrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, -2.5, 0, 1]),
        projectionMatrix: new Float32Array(16),
      },
      lights: [
        {
          id: 1,
          kind: 'directional' as const,
          direction: [0, -1, 0] as const,
          color: [1, 1, 1] as const,
          intensity: 1,
          castShadow: true,
          shadowDistance: 80,
        },
      ],
      shadowLightIdx: 0,
      hasContactShadow: false,
      defaultWhiteTexture: 1 as TextureId,
      defaultMaterialSampler: 1 as SamplerId,
      rowToObjectId: [] as readonly number[],
      resolveObject: () => undefined,
      meshesById: new Map() as never,
      materialsByKey: new Map() as never,
      materialsById: new Map() as never,
      materialMetaById: new Map() as never,
      clusterController,
      clusterConfig: resolveClusterLodConfig(undefined),
      options: {
        enabled: true,
        clipmapLevels: 3 as const,
        firstLevelExtent: 32,
        middleLevelExtent: 64,
        maxPhysicalPages: 256,
        dynamicBudget: { enabled: false },
      },
    });

    // Part 2: Commit Frame 1 and establish lastCompletedTelemetry (frameIndex=1)
    expect(vsm.prepareFrame(makeInput())).toBeDefined();
    vsm.commitPreparedFrame();
    const warmTel = await vsm.readGpuTelemetry();
    expect(warmTel?.frameIndex).toBe(1);
    const callsAfterWarm = readBufferCalls;

    // Start a deferred telemetry readback on Frame 1 before entering batch
    deferNextRead = true;
    const deferredTelPromise = vsm.readGpuTelemetry();
    expect(readBufferCalls).toBe(callsAfterWarm + 1);

    // Enter outer batch, stage & tentatively commit View 2 (NOT flushed yet)
    vsm.beginFrameBatch();
    expect(vsm.prepareFrame(makeInput())).toBeDefined();
    vsm.commitPreparedFrame();

    // Resolve the deferred Frame-1 readback while batch is open -> must drop as stale and keep frameIndex=1
    const stalePayload = new Uint8Array(512);
    new Uint32Array(stalePayload.buffer)[0] = 999;
    deferredReadResolve?.(stalePayload);
    const deferredTelResult = await deferredTelPromise;
    expect(deferredTelResult?.frameIndex).toBe(1);

    // External readbacks called BEFORE outer flush MUST NOT issue GPU reads or overwrite lastCompletedTelemetry
    const callsBeforeMidBatchReads = readBufferCalls;
    const midOwn = await vsm.readGpuOwnership();
    const midTel = await vsm.readGpuTelemetry();
    const midAttr = await vsm.readGpuAttribution();
    expect(readBufferCalls).toBe(callsBeforeMidBatchReads);
    expect(midOwn).toBeUndefined();
    expect(midAttr).toBeUndefined();
    expect(midTel?.frameIndex).toBe(1);
    expect(must(vsm.diagnostics).committedSubmissionSerial).toBe(1);
    expect(must(vsm.diagnostics).submissionState).toBe('prepared');
    expect(must(vsm.diagnostics).lastCompletedGpuTelemetry?.frameIndex).toBe(1);

    // Frame 1 remains published, but the submitted view may have overwritten its pool.
    vsm.abortFrameBatch();
    expect(must(vsm.diagnostics).committedSubmissionSerial).toBe(1);
    expect(must(vsm.diagnostics).lastCompletedGpuTelemetry?.frameIndex).toBe(1);
    expect(await vsm.readGpuOwnership()).toBeUndefined();
    expect(await vsm.readGpuAttribution()).toBeUndefined();
    expect(await vsm.readGpuTelemetry()).toBe(warmTel);
    expect(readBufferCalls).toBe(callsBeforeMidBatchReads);

    // Now run a committing batch -> AFTER outer endFrameBatch, readbacks expose committed Frame 2
    vsm.beginFrameBatch();
    expect(vsm.prepareFrame(makeInput())).toBeDefined();
    vsm.commitPreparedFrame();
    vsm.endFrameBatch();
    expect(must(vsm.diagnostics).committedSubmissionSerial).toBe(2);
    expect(must(vsm.diagnostics).submissionState).toBe('committed');
    const committedOwn = await vsm.readGpuOwnership();
    const committedTel = await vsm.readGpuTelemetry();
    const committedAttr = await vsm.readGpuAttribution();
    expect(committedOwn?.committedSubmissionSerial).toBe(2);
    expect(committedOwn?.frameIndex).toBe(2);
    expect(committedTel?.frameIndex).toBe(2);
    expect(committedAttr?.frameIndex).toBe(2);
    expect(must(vsm.diagnostics).lastCompletedGpuTelemetry?.frameIndex).toBe(2);
  });
});
