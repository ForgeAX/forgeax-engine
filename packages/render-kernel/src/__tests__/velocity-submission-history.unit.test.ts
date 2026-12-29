import { describe, expect, it, vi } from 'vitest';
import {
  type BufferId,
  FrameRecorder,
  KernelCustomVelocityTracker,
  type KernelPipelineTargets,
  KernelRenderGraphBuilder,
  KernelSkinPaletteManager,
  type KernelStandardPipelineFrame,
  KernelStandardSceneRenderer,
  ok,
  type SkinVelBufferApi,
} from '../index.js';
import { createSceneVelocityKernelFeature } from '../pipeline/features/scene-velocity-feature.js';

function makeIdentityMat4(): Float32Array {
  return new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
}

function makeTranslatedMat4(tx: number): Float32Array {
  const m = makeIdentityMat4();
  m[12] = tx;
  return m;
}

function makeFakeAssets() {
  let nextId = 1;
  const bufData = new Map<number, Float32Array>();
  const destroyed: number[] = [];
  const assets = {
    createBuffer: vi.fn((desc: { size: number }, init?: Uint8Array) => {
      const id = nextId++ as BufferId;
      const arr = new Float32Array(Math.ceil(desc.size / 4));
      if (init) new Uint8Array(arr.buffer).set(init.subarray(0, arr.byteLength));
      bufData.set(id, arr);
      return ok(id);
    }),
    writeBuffer: vi.fn((id: BufferId, offset: number, bytes: Uint8Array) => {
      const arr = bufData.get(id);
      if (arr) new Uint8Array(arr.buffer).set(bytes, offset);
      return ok(undefined);
    }),
    destroyBuffer: vi.fn((id: BufferId) => {
      destroyed.push(id);
      bufData.delete(id);
      return ok(undefined);
    }),
    createTexture: vi.fn(() => ok(nextId++)),
    destroyTexture: vi.fn(() => ok(undefined)),
    createDynamicTexture: vi.fn(() => ok(nextId++)),
    destroyDynamicTexture: vi.fn(() => ok(undefined)),
    createSampler: vi.fn(() => ok(nextId++)),
    destroySampler: vi.fn(() => ok(undefined)),
    createShader: vi.fn(() => ok(nextId++)),
    destroyShader: vi.fn(() => ok(undefined)),
    registerShaderProgram: vi.fn(() => ok(nextId++)),
    destroyShaderProgram: vi.fn(() => ok(undefined)),
    unregisterShaderProgram: vi.fn(() => ok(undefined)),
    createBindingSet: vi.fn(() => ok(nextId++)),
    destroyBindingSet: vi.fn(() => ok(undefined)),
    writeTexture: vi.fn(() => ok(undefined)),
  };
  return { assets, bufData, destroyed };
}

function makeMockKernel() {
  const { assets } = makeFakeAssets();
  let frameId = 0;
  let nextStatus: 'ready' | 'pending-pipelines' = 'ready';
  const kernel = {
    backendKind: 'webgpu',
    supportsScene4Bgl: () => true,
    supportsDepth32FloatStencil8: () => true,
    supportsRg11b10ufloatRenderable: () => true,
    assets,
    commitSceneDelta: vi.fn(() => ok(1)),
    beginFrame: vi.fn(() => ok(new FrameRecorder())),
    cull: vi.fn(() => ok({ cullId: 1, visibleCount: 0, totalCount: 0 })),
    submitFrame: vi.fn(() =>
      ok({
        frameId: ++frameId,
        sceneRevision: 1,
        status: nextStatus,
        submittedPassCount: 1,
        mergedPassCount: 0,
        submittedDrawCount: 0,
        submittedSceneDrawCount: 0,
        submittedTriangleCount: 0,
      }),
    ),
    beginFrameBatch: vi.fn(),
    endFrameBatch: vi.fn(() => ok(undefined)),
    abortFrameBatch: vi.fn(),
  };
  return {
    kernel: kernel as unknown as Parameters<typeof KernelStandardSceneRenderer.create>[0],
    setNextStatus(status: 'ready' | 'pending-pipelines') {
      nextStatus = status;
    },
    raw: kernel,
  };
}

describe('Velocity submission history and batch settlement', () => {
  it('Camera: SceneVelocityKernelFeature must not advance camera history before onFrameSubmitted', () => {
    const { assets } = makeFakeAssets();
    const vel = createSceneVelocityKernelFeature(assets as never).unwrap();
    vel.setActive(true);
    vel.setEmitCoverage(false);
    const builder = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
    const color = builder.createTexture('color', { format: 'rgba16float' }).unwrap();
    const depth = builder.createTexture('depth', { format: 'depth32float' }).unwrap();
    const out = builder.importSurface('surface', { format: 'bgra8unorm' }).unwrap();
    const targets: KernelPipelineTargets = {
      sceneColor: color,
      sceneDepth: depth,
      output: out,
      sceneScale: 1,
    } as unknown as KernelPipelineTargets;
    vel.feature.install(builder, targets).unwrap();
    const graph = builder.compile({ surfaceSize: { width: 64, height: 64 } }).unwrap();
    const record = (x: number, t: number, skipTemporal = false) => {
      const vp = makeIdentityMat4();
      vp[12] = -x;
      graph.record(new FrameRecorder(), {
        width: 64,
        height: 64,
        compositeOnly: false,
        elapsedSeconds: t,
        camera: {
          position: [x, 0, 5],
          viewProj: vp,
          unjitteredViewProj: vp,
          near: 0.1,
          far: 100,
          viewHistoryKey: 'main',
          skipTemporal,
        },
      } as unknown as KernelStandardPipelineFrame);
      const bytes = vel.getVelocityViewBytes();
      const view = new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
      return [view[212 + 12], view[232], view[235]];
    };
    try {
      record(1, 1);
      vel.feature.onFrameSubmitted?.();
      expect(record(2, 2)).toEqual([-1, 1, 2]);
      vel.feature.onFrameDiscarded?.();
      // Retry at x=3 after discard must still see prev camera x=1
      expect(record(3, 3)).toEqual([-1, 1, 3]);
      // Subsequent skipTemporal view in same batch must not erase staged x=3 before submit
      record(99, 3, true);
      vel.feature.onFrameSubmitted?.();
      expect(record(4, 4)).toEqual([-3, 3, 2]);
    } finally {
      vel.dispose();
    }
  });

  it('StandardSceneRenderer: defers onFrameSubmitted until outermost endFrameBatch and skips on abort/pending-pipelines', () => {
    const { kernel, setNextStatus, raw } = makeMockKernel();
    const renderer = KernelStandardSceneRenderer.create(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    const submitted = vi.fn();
    const discarded = vi.fn();
    try {
      renderer
        .registerFeature({
          name: 'vel-batch-probe',
          stage: 'before-present',
          install: () => ok(undefined),
          onFrameSubmitted: submitted,
          onFrameDiscarded: discarded,
        })
        .unwrap();
      const cam = {
        view: makeIdentityMat4(),
        proj: makeIdentityMat4(),
        viewProj: makeIdentityMat4(),
        position: [0, 0, 5] as const,
        near: 0.1,
        far: 100,
      };
      // 1. Nested batch + abort: must NOT invoke onFrameSubmitted, must invoke onFrameDiscarded
      renderer.beginFrameBatch();
      renderer.beginFrameBatch();
      expect(renderer.renderCompositeFrame({ width: 16, height: 16, camera: cam }).ok).toBe(true);
      expect(submitted).toHaveBeenCalledTimes(0);
      renderer.endFrameBatch().unwrap();
      expect(submitted).toHaveBeenCalledTimes(0);
      renderer.abortFrameBatch();
      expect(submitted).toHaveBeenCalledTimes(0);
      expect(discarded).toHaveBeenCalledTimes(1);

      // 2. Pending pipelines: must NOT invoke onFrameSubmitted
      setNextStatus('pending-pipelines');
      expect(renderer.renderCompositeFrame({ width: 16, height: 16, camera: cam }).ok).toBe(true);
      expect(submitted).toHaveBeenCalledTimes(0);
      expect(discarded).toHaveBeenCalledTimes(2);

      // 3. Nested batch succeeding at outermost endFrameBatch: invokes onFrameSubmitted once
      setNextStatus('ready');
      renderer.beginFrameBatch();
      renderer.beginFrameBatch();
      expect(renderer.renderCompositeFrame({ width: 16, height: 16, camera: cam }).ok).toBe(true);
      renderer.endFrameBatch().unwrap();
      expect(submitted).toHaveBeenCalledTimes(0);
      renderer.endFrameBatch().unwrap();
      expect(submitted).toHaveBeenCalledTimes(1);
      expect(discarded).toHaveBeenCalledTimes(2);

      // 4. Multi-view batch where View 1 is pending-pipelines and View 2 is ready -> batch stays pending
      renderer.beginFrameBatch();
      setNextStatus('pending-pipelines');
      expect(renderer.renderCompositeFrame({ width: 16, height: 16, camera: cam }).ok).toBe(true);
      setNextStatus('ready');
      expect(renderer.renderCompositeFrame({ width: 16, height: 16, camera: cam }).ok).toBe(true);
      renderer.endFrameBatch().unwrap();
      expect(submitted).toHaveBeenCalledTimes(1);
      expect(discarded).toHaveBeenCalledTimes(3);

      // A pending receipt for the aborted view must not block the next batch.
      const submit = raw.submitFrame.getMockImplementation();
      if (!submit) throw new Error('Missing submitFrame fixture');
      renderer.beginFrameBatch();
      raw.submitFrame.mockImplementationOnce(() => {
        renderer.abortFrameBatch();
        renderer.beginFrameBatch();
        return submit();
      });
      setNextStatus('pending-pipelines');
      renderer.renderCompositeFrame({ width: 16, height: 16, camera: cam }).unwrap();
      setNextStatus('ready');
      renderer.renderCompositeFrame({ width: 16, height: 16, camera: cam }).unwrap();
      renderer.endFrameBatch().unwrap();
      expect(discarded).toHaveBeenCalledTimes(4);
      expect(submitted).toHaveBeenCalledTimes(2);
    } finally {
      renderer.dispose();
    }
  });

  it('Skinned joints: prepareVelocityDraw must preserve previous joint palette across failed submission retry', () => {
    const { assets, bufData } = makeFakeAssets();
    const mgr = new KernelSkinPaletteManager();
    const ibm = makeIdentityMat4();
    const palette = {
      key: 1,
      id: 1,
      jointCount: 1,
      joints: [10],
      inverseBindMatrices: ibm,
      matrices: new Float32Array(16),
      jointWorlds: new Float32Array(16),
      cpuManaged: false,
      jointOffset: 13,
      revision: 1,
      affinePoint: false,
    };
    let jointX = 1;
    const readJoint = (_j: number, out: Float32Array) => out.set(makeTranslatedMat4(jointX));
    // Frame 1: x=1, submit
    const f1 = mgr.prepareVelocityDraw(
      100,
      palette as never,
      assets as SkinVelBufferApi,
      true,
      readJoint,
    );
    expect(f1).toBeDefined();
    expect(f1?.moved).toBe(false);
    expect(f1?.sceneJointOffset).toBe(13);
    mgr.finishVelocity(true);

    // Frame 2: move to x=5, then fail/discard
    jointX = 5;
    const f2Fail = mgr.prepareVelocityDraw(
      100,
      palette as never,
      assets as SkinVelBufferApi,
      true,
      readJoint,
    );
    expect(f2Fail?.moved).toBe(true);
    expect(f2Fail?.sceneJointOffset).toBe(13);
    if (!f2Fail) throw new Error('Expected f2Fail');
    expect(bufData.get(f2Fail.currJointsBuf)?.[12]).toBe(5);
    expect(bufData.get(f2Fail.prevJointsBuf)?.[12]).toBe(1);
    mgr.finishVelocity(false);

    // Retry Frame 2 at x=5: must STILL see prev=1, curr=5, moved=true!
    const f2Retry = mgr.prepareVelocityDraw(
      100,
      palette as never,
      assets as SkinVelBufferApi,
      true,
      readJoint,
    );
    expect(f2Retry?.moved).toBe(true);
    if (!f2Retry) throw new Error('Expected f2Retry');
    expect(bufData.get(f2Retry.currJointsBuf)?.[12]).toBe(5);
    expect(bufData.get(f2Retry.prevJointsBuf)?.[12]).toBe(1);
    mgr.finishVelocity(true);

    // Frame 3 stationary at x=5: moved=false, reuses committed prev buffer with zero extra uploads
    const writesBeforeStationary = assets.writeBuffer.mock.calls.length;
    const f3 = mgr.prepareVelocityDraw(
      100,
      palette as never,
      assets as SkinVelBufferApi,
      true,
      readJoint,
    );
    expect(f3?.moved).toBe(false);
    if (!f3) throw new Error('Expected f3');
    expect(f3.currJointsBuf).toBe(f3.prevJointsBuf);
    expect(bufData.get(f3.currJointsBuf)?.[12]).toBe(5);
    expect(assets.writeBuffer.mock.calls.length).toBe(writesBeforeStationary);
    mgr.finishVelocity(true);
  });

  it('Custom velocity tracker: material replacement must survive failed submission retry', () => {
    const { assets } = makeFakeAssets();
    const tracker = new KernelCustomVelocityTracker();
    const makeProg = (key: string) => ({
      key,
      hasAnimatedMotion: true,
      buildCode: () => '// wgsl',
      packValues: () => new Float32Array(4),
    });
    const base = {
      eNum: 7,
      meshHandle: 1,
      mode: 'rigid' as const,
      supportsCompute: true,
      assets: assets as SkinVelBufferApi,
      readMeshRevision: () => 1,
      buildPackedVb: () => new Float32Array(24),
      readLiveValues: () => ({}),
    };
    // Frame 1: material 10, committed
    expect(
      tracker.resolveEntity({ ...base, matHandle: 10, prog: makeProg('a') })?.materialReplaced,
    ).toBe(false);
    tracker.finishVelocity(true);

    // Frame 2: switch to material 20, failed/discarded
    expect(
      tracker.resolveEntity({ ...base, matHandle: 20, prog: makeProg('b') })?.materialReplaced,
    ).toBe(true);
    tracker.finishVelocity(false);

    // Retry Frame 2 with material 20: must STILL report materialReplaced=true!
    expect(
      tracker.resolveEntity({ ...base, matHandle: 20, prog: makeProg('b') })?.materialReplaced,
    ).toBe(true);
    tracker.finishVelocity(true);

    // Frame 3 steady on material 20: materialReplaced=false
    expect(
      tracker.resolveEntity({ ...base, matHandle: 20, prog: makeProg('b') })?.materialReplaced,
    ).toBe(false);
  });
});
