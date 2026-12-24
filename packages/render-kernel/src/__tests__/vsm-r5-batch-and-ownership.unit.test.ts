import {
  ClusterLodController,
  normalizeVirtualShadowMapDynamicBudgetOptions,
  resolveClusterLodConfig,
  VirtualShadowMapController,
  VsmDynamicBudgetFeedbackController,
} from '@forgeax/engine-shader/kernel-srp';
import { describe, expect, it } from 'vitest';
import type { FrameRecorder } from '../command-stream.js';
import type { KernelAssetApi } from '../contract.js';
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

  it('R5-01: VirtualShadowMapController preserves intra-batch view state, rolls back projections & dirty boxes on batch abort, and preserves single-frame discardPreparedFrame', () => {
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

    const clusterController = new ClusterLodController(fakeKernel as never, fullAssets, () => true);
    const vsm = new VirtualShadowMapController(fakeKernel as never, fullAssets);
    const makeInput = (camX: number) => ({
      supportsCompute: true,
      deferredPath: true,
      isMsaa: false,
      viewWidth: 256,
      viewHeight: 256,
      hdrFormat: 'rgba16float' as GPUTextureFormat,
      camera: {
        position: [camX, 2.5, 0] as const,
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
    const v1 = vsm.prepareFrame(makeInput(0));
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

    // Retry frame MUST still see the restored dirty box from before the aborted batch!
    const retry = vsm.prepareFrame(makeInput(0));
    expect(retry).toBeDefined();
    expect(must(retry).diagnostics.invalidRectCount).toBeGreaterThan(0);
    // Also verify single-frame discardPreparedFrame outside batch still preserves dirty box
    vsm.discardPreparedFrame();
    expect(must(vsm.diagnostics).submissionState).toBe('discarded');
    const retry2 = vsm.prepareFrame(makeInput(0));
    expect(must(retry2).diagnostics.invalidRectCount).toBeGreaterThan(0);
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
      const makeInput = (options: unknown) => ({
        supportsCompute: true,
        deferredPath: true,
        isMsaa: false,
        viewWidth: 256,
        viewHeight: 256,
        hdrFormat: 'rgba16float' as GPUTextureFormat,
        camera: {
          position: [0, 2.5, 0] as const,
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

    // Abort outer batch -> committed identity stays Frame 1 and readbacks work cleanly for Frame 1
    vsm.abortFrameBatch();
    expect(must(vsm.diagnostics).committedSubmissionSerial).toBe(1);
    expect(must(vsm.diagnostics).lastCompletedGpuTelemetry?.frameIndex).toBe(1);
    const afterAbortOwn = await vsm.readGpuOwnership();
    expect(afterAbortOwn?.committedSubmissionSerial).toBe(1);
    expect(afterAbortOwn?.frameIndex).toBe(1);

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
