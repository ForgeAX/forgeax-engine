import { describe, expect, it, vi } from 'vitest';
import { ClusterLodController, resolveClusterLodConfig } from '../cluster-lod/index.js';
import { kernelErr, type SamplerId, type TextureId } from '../kernel-primitives.js';
import { KernelSceneObjects } from '../scene-objects.js';
import { RendererVirtualShadowMapState } from '../virtual-shadow-map/index.js';
import { isVirtualShadowMapPlanCurrent } from '../virtual-shadow-map/vsm-plan-lifetime.js';
import {
  createMockVsmAssetEnv,
  makeMockCamera,
  makeMockCasterFixtures,
} from './virtual-shadow-map-fixtures.js';

function makeScene() {
  const env = createMockVsmAssetEnv();
  const completions: (() => void)[] = [];
  env.kernel.onSubmittedWorkDone = () => new Promise<void>((done) => completions.push(done));
  const resolveWorkDone = () => {
    for (const done of completions.splice(0)) done();
  };
  const state = new RendererVirtualShadowMapState(env.kernel, env.assets);
  const rows: number[] = [];
  const clusterController = new ClusterLodController(env.kernel, env.assets, () => true);
  const host = {
    objects: new KernelSceneObjects(),
    sceneSources: new Map(),
    meshesById: new Map(),
    materials: new Map(),
    materialMetaById: new Map(),
    clusterController,
    defaultWhiteTexture: 1 as TextureId,
    defaultMaterialSampler: 1 as SamplerId,
    getRowToObjectId: () => rows,
    resolveObject: () => undefined,
    supportsGpu: () => true,
  };
  state.bindHost(host);
  const camera = makeMockCamera();
  const lights = [
    {
      id: 1,
      kind: 'directional' as const,
      direction: [-0.2, -0.9, -0.35] as const,
      color: [1, 1, 1] as const,
      intensity: 3,
      castShadow: true,
    },
  ];
  const mk = (opts: Record<string, unknown>) => ({
    ...host,
    options: {
      enabled: true,
      firstLevelExtent: 32,
      maxPhysicalPages: 256,
      maxRasterWindows: 4,
      ...opts,
    },
    supportsCompute: true,
    deferredPath: true,
    isMsaa: false,
    hdrFormat: 'rgba16float' as GPUTextureFormat,
    viewWidth: 128,
    viewHeight: 128,
    camera,
    lights,
    shadowLightIdx: 0,
    hasContactShadow: false,
    rowToObjectId: rows,
    materialsByKey: host.materials,
    materialsById: new Map(),
    clusterConfig: resolveClusterLodConfig(false),
  });
  const prepareResult = (compositeOnly = false, enabled = () => true) =>
    state.prepareFromPassHost(
      {
        width: 128,
        height: 128,
        camera,
        lights,
        virtualShadowMap: {
          get enabled() {
            return enabled();
          },
          firstLevelExtent: 32,
          maxPhysicalPages: 256,
          maxRasterWindows: 4,
        },
      } as Parameters<typeof state.prepareFromPassHost>[0],
      { deferredPath: true, hdrFormat: 'rgba16float', compositeOnly } as Parameters<
        typeof state.prepareFromPassHost
      >[1],
      128,
      128,
      0,
      false,
    );
  return {
    env,
    rows,
    state,
    host,
    prepareResult,
    mk,
    clusterController,
    vsm: state.controller,
    resolveWorkDone,
  };
}

describe('VSM upload errors', () => {
  it.each([
    'discard',
    'replace',
    'discard-error',
    'replace-error',
    'replace-recover',
  ])('withdraws an unsubmitted plan before a feedback callback can observe it (%s)', (mode) => {
    const s = makeScene();
    const failure = new Error('abandon');
    const observations: boolean[] = [];
    try {
      s.env.assets.pollReadBuffer = () => undefined;
      s.env.assets.scheduleFrameReadBuffer = () => 42;
      const plan = s.vsm.prepareFrame(s.mk({ dynamicBudget: true }));
      if (!plan) throw new Error('Missing staged feedback');
      const copy = Object.freeze({ ...plan });
      s.env.assets.abandonStagedFrameReadBuffer = (ticket) => {
        expect(ticket).toBe(42);
        observations.push(
          isVirtualShadowMapPlanCurrent(plan),
          isVirtualShadowMapPlanCurrent(copy),
          s.vsm.currentPlan !== undefined,
        );
        if (mode.endsWith('error')) throw failure;
        if (mode.endsWith('recover')) s.vsm.recover();
      };
      const act = () =>
        mode.startsWith('replace') ? s.vsm.prepareFrame(s.mk({})) : s.vsm.discardPreparedFrame();
      if (mode.endsWith('error')) expect(act).toThrow(failure);
      else if (mode === 'replace') expect(act()).toBeDefined();
      else expect(act()).toBeUndefined();
      expect(observations).toEqual([false, false, false]);
      expect(isVirtualShadowMapPlanCurrent(copy)).toBe(false);
      if (mode !== 'replace') {
        expect(s.vsm.currentPlan).toBeUndefined();
        s.vsm.commitPreparedFrame();
        expect(s.vsm.prepareFrame(s.mk({}))?.diagnostics.committedSubmissionSerial).toBe(0);
      }
      expect(observations).toHaveLength(3);
    } finally {
      s.state.dispose();
      s.clusterController.dispose();
    }
  });

  it.each([
    'recover',
    'dispose',
    'discardPreparedFrame',
    'abortFrameBatch',
  ] as const)('does not arm a superseded plan when %s interrupts feedback scheduling', (action) => {
    const s = makeScene();
    const dropped: number[] = [];
    let calls = 0;
    try {
      s.env.assets.pollReadBuffer = () => undefined;
      s.env.assets.scheduleFrameReadBuffer = () => {
        calls++;
        s.vsm[action]();
        return 42;
      };
      s.env.assets.abandonStagedFrameReadBuffer = (ticket) => {
        dropped.push(ticket);
      };
      expect(s.vsm.prepareFrame(s.mk({ dynamicBudget: true }))).toBeUndefined();
      expect(calls).toBe(1);
      expect(s.vsm.currentPlan).toBeUndefined();
      expect(dropped).toEqual(action === 'recover' ? [] : [42]);
      s.vsm.commitPreparedFrame();
      const retry = s.vsm.prepareFrame(s.mk({}));
      expect(retry?.diagnostics.committedSubmissionSerial).toBe(0);
      expect(dropped).toEqual(action === 'recover' ? [] : [42]);
    } finally {
      s.state.dispose();
      s.clusterController.dispose();
    }
  });

  it.each([
    'recover',
    'dispose',
    'discardPreparedFrame',
    'abortFrameBatch',
  ] as const)('stops successful upload callbacks interrupted by %s', (action) => {
    for (const position of ['first', 'last'] as const) {
      const s = makeScene();
      const write = s.env.assets.writeBuffer;
      let cancelled = false;
      let lateWrites = 0;
      try {
        const warm = s.vsm.prepareFrame(s.mk({}));
        if (!warm) throw new Error('Expected a warm plan');
        if (position === 'last') s.vsm.commitPreparedFrame();
        else s.vsm.discardPreparedFrame();
        s.env.assets.writeBuffer = (id, offset, data) => {
          if (cancelled) lateWrites++;
          const result = write(id, offset, data);
          if (!cancelled && (position === 'first' || id === warm.frameUniformBuffer)) {
            cancelled = true;
            s.vsm[action]();
          }
          return result;
        };
        const result = s.prepareResult();
        expect(cancelled).toBe(true);
        expect(lateWrites).toBe(0);
        expect(result?.ok).toBe(false);
        expect(s.vsm.currentPlan).toBeUndefined();
      } finally {
        s.state.dispose();
        s.clusterController.dispose();
      }
    }
  });

  it.each([
    false,
    true,
  ])('withholds a forwarded plan superseded by nested preparation (failure %s)', (fail) => {
    const s = makeScene();
    const original = s.state.prepareForTopology.bind(s.state);
    const lost = kernelErr('kernel-device-lost', 'writeBuffer', 'valid', 'inner');
    let nested = false;
    try {
      s.state.prepareForTopology = (args) => {
        const plan = original(args);
        if (!nested) {
          nested = true;
          expect(plan).toBeDefined();
          if (fail) s.env.assets.writeBuffer = () => lost;
          const inner = s.prepareResult();
          if (fail) expect(inner).toBe(lost);
          else {
            expect(inner?.ok && inner.value).toBe(s.vsm.currentPlan);
            expect(s.vsm.currentPlan).not.toBe(plan);
          }
        }
        return plan;
      };
      const outer = s.prepareResult();
      expect(outer?.ok).toBe(false);
      expect(s.vsm.currentPlan !== undefined).toBe(!fail);
    } finally {
      s.state.dispose();
      s.clusterController.dispose();
    }
  });

  it('skips a composite view after a direct write failure in a host callback', () => {
    const s = makeScene();
    const q = makeScene();
    try {
      s.env.assets.writeBuffer = () => kernelErr('kernel-device-lost', 'writeBuffer', 'live', 'B');
      s.host.getRowToObjectId = () => {
        expect(s.state.controller.prepareFrame(q.mk({}))).toBeUndefined();
        return s.rows;
      };
      expect(s.prepareResult(true)).toBeUndefined();
      expect(s.state.diagnostics?.fallbackReason).toBe('resource-allocation-failed');
    } finally {
      s.state.dispose();
      s.host.clusterController.dispose();
      q.vsm.dispose();
      q.clusterController.dispose();
    }
  });

  it('handles a rejected write without probing unrelated properties of a direct input', () => {
    const { env, vsm, mk, clusterController } = makeScene();
    try {
      const input = new Proxy(mk({}), {
        getOwnPropertyDescriptor(target, key) {
          if (key === 'uploadStatus') throw new Error('Unexpected request property');
          return Reflect.getOwnPropertyDescriptor(target, key);
        },
      });
      expect(vsm.prepareFrame(input)?.active).toBe(true);
      vsm.commitPreparedFrame();
      const write = env.assets.writeBuffer;
      env.assets.writeBuffer = () =>
        kernelErr('kernel-device-lost', 'writeBuffer', 'valid', 'retry');
      expect(vsm.prepareFrame(input)).toBeUndefined();
      expect(vsm.currentPlan).toBeUndefined();
      expect(vsm.diagnostics?.active).toBe(false);
      env.assets.writeBuffer = write;
      expect(vsm.prepareFrame(input)?.active).toBe(true);
    } finally {
      vsm.dispose();
      clusterController.dispose();
    }
  });

  it.each([
    'disabled',
    'throw',
  ])('preserves direct policy failures before the next %s option read', (mode) => {
    const s = makeScene();
    const q = makeScene();
    const failure = kernelErr('kernel-device-lost', 'writeBuffer', 'valid', 'device lost');
    let lost = false;
    try {
      s.env.assets.writeBuffer = () => {
        lost = true;
        return failure;
      };
      s.state.prepareForTopology = function (args) {
        return this.controller.prepareFrame({
          ...q.mk({}),
          options: args.input.virtualShadowMap,
          clusterController: args.clusterController,
          resolveObject: args.resolveObject,
        });
      };
      const result = s.prepareResult(false, () => {
        if (lost && mode === 'throw') throw new Error('Device is gone');
        return !lost;
      });
      expect(lost).toBe(true);
      expect(result).toBe(failure);
    } finally {
      s.state.dispose();
      s.host.clusterController.dispose();
      q.vsm.dispose();
      q.clusterController.dispose();
    }
  });

  it.each(['disabled', 'throw'])('returns a write error before the next %s option read', (mode) => {
    const s = makeScene();
    const failure = kernelErr('kernel-device-lost', 'writeBuffer', 'valid', 'device lost');
    let lost = false;
    try {
      s.env.assets.writeBuffer = () => {
        lost = true;
        return failure;
      };
      const result = s.prepareResult(false, () => {
        if (lost && mode === 'throw') throw new Error('Device is gone');
        return !lost;
      });
      expect(lost).toBe(true);
      expect(result).toBe(failure);
    } finally {
      s.state.dispose();
      s.host.clusterController.dispose();
    }
  });

  it.each([
    'same',
    'independent',
  ] as const)('isolates writes from a nested %s controller', (mode) => {
    const s = makeScene();
    const outer = kernelErr('kernel-device-lost', 'writeBuffer', 'valid', 'outer');
    const inner = kernelErr('kernel-backend-runtime-error', 'writeBuffer', 'valid', 'inner');
    const ctl = s.state.controller;
    const original = ctl.prepareFrame.bind(ctl);
    const nested = mode === 'independent' ? makeScene() : undefined;
    let active = false;
    let calls = 0;
    try {
      ctl.prepareFrame = (args) => {
        s.env.assets.writeBuffer = () => {
          calls++;
          if (active) return inner;
          active = true;
          try {
            if (nested) {
              nested.env.assets.writeBuffer = s.env.assets.writeBuffer;
              expect(nested.vsm.prepareFrame(nested.mk({}))).toBeUndefined();
            } else {
              expect(original({ ...args })).toBeUndefined();
            }
          } finally {
            active = false;
          }
          return outer;
        };
        return original({ ...args });
      };
      expect(s.prepareResult()).toBe(outer);
      // Same-controller reentry is rejected before any write.
      expect(calls).toBe(nested ? 2 : 1);
    } finally {
      nested?.state.dispose();
      nested?.host.clusterController.dispose();
      s.state.dispose();
      s.host.clusterController.dispose();
    }
  });

  it('retains the original result through a single same-receiver forwarding override', () => {
    const s = makeScene();
    const first = kernelErr('kernel-device-lost', 'writeBuffer', 'valid', 'first');
    try {
      const call = s.state.prepareForTopology.bind(s.state);
      const prepare = s.state.controller.prepareFrame.bind(s.state.controller);
      s.state.prepareForTopology = (args) => call({ ...args });
      s.state.controller.prepareFrame = (args) => prepare(new Proxy(args, {}));
      s.env.assets.writeBuffer = () => first;
      expect(s.prepareResult()).toBe(first);
      expect(s.prepareResult(true)).toBeUndefined();
    } finally {
      s.state.dispose();
      s.host.clusterController.dispose();
    }
  });

  it('preserves a callable proxy and its receiver without reading hook properties', () => {
    const s = makeScene();
    const denied = kernelErr('kernel-device-lost', 'writeBuffer', 'valid', 'retry');
    const guarded = {
      get() {
        throw new Error('Unexpected hook property access');
      },
    };
    try {
      s.state.prepareForTopology = new Proxy(s.state.prepareForTopology, guarded);
      s.vsm.prepareFrame = new Proxy(s.vsm.prepareFrame, guarded);
      s.env.assets.writeBuffer = () => denied;
      expect(s.prepareResult()).toBe(denied);
    } finally {
      s.state.dispose();
      s.clusterController.dispose();
    }
  });

  it('restores an outer write failure after reentry on the same host', () => {
    const s = makeScene();
    const forward = s.state.prepareForTopology.bind(s.state);
    const first = kernelErr('kernel-device-lost', 'writeBuffer', 'live', 'outer');
    const second = kernelErr('kernel-backend-runtime-error', 'writeBuffer', 'live', 'inner');
    let nested = false;
    try {
      s.env.assets.writeBuffer = () => (nested ? second : first);
      s.state.prepareForTopology = (args) => {
        const plan = forward(args);
        if (!nested) {
          nested = true;
          expect(s.prepareResult()).toBe(second);
        }
        return plan;
      };
      expect(s.prepareResult()).toBe(first);
    } finally {
      s.state.dispose();
      s.clusterController.dispose();
    }
  });

  it('isolates nested hosts and restores the caller after a throwing override', () => {
    const outer = makeScene();
    const inner = makeScene();
    const lost = kernelErr('kernel-device-lost', 'writeBuffer', 'valid', 'outer');
    const denied = kernelErr('kernel-backend-runtime-error', 'writeBuffer', 'valid', 'inner');
    const forward = outer.state.prepareForTopology.bind(outer.state);
    const prepare = inner.state.controller.prepareFrame.bind(inner.state.controller);
    try {
      outer.env.assets.writeBuffer = () => lost;
      inner.env.assets.writeBuffer = () => denied;
      outer.state.prepareForTopology = (args) => {
        inner.state.controller.prepareFrame = () => {
          throw new Error('override');
        };
        expect(() => inner.prepareResult()).toThrow('override');
        inner.state.controller.prepareFrame = prepare;
        expect(inner.prepareResult()).toBe(denied);
        return forward(args);
      };
      expect(outer.prepareResult()).toBe(lost);
      expect(inner.prepareResult(true)).toBeUndefined();
    } finally {
      for (const scene of [outer, inner]) {
        scene.state.dispose();
        scene.clusterController.dispose();
      }
    }
  });

  it('isolates a bridge error when another controller reuses the same input', () => {
    const s = makeScene();
    const other = makeScene();
    const first = kernelErr('kernel-device-lost', 'writeBuffer', 'valid', 'first');
    const second = kernelErr('kernel-backend-runtime-error', 'writeBuffer', 'valid', 'second');
    try {
      const prepare = s.state.controller.prepareFrame.bind(s.state.controller);
      s.env.assets.writeBuffer = () => first;
      other.env.assets.writeBuffer = () => second;
      s.state.controller.prepareFrame = (input) => {
        const plan = prepare(input);
        other.state.controller.prepareFrame({ ...input });
        return plan;
      };
      expect(s.prepareResult()).toBe(first);
      const topology = s.state.prepareForTopology.bind(s.state);
      s.state.prepareForTopology = (args) => {
        topology(args);
        return topology({ ...args, supportsCompute: false });
      };
      expect(s.prepareResult()).toMatchObject({
        ok: false,
        error: { code: 'kernel-capability-unsupported', hint: 'compute-unsupported' },
      });
    } finally {
      for (const scene of [s, other]) {
        scene.state.dispose();
        scene.host.clusterController.dispose();
      }
    }
  });

  it('does not return a previous write error for a custom consumer that skips preparation', () => {
    const s = makeScene();
    const denied = kernelErr('kernel-device-lost', 'writeBuffer', 'live device', 'retry');
    try {
      s.env.assets.writeBuffer = () => denied;
      expect(s.prepareResult()).toBe(denied);
      s.state.prepareForTopology = () => undefined;
      const result = s.state.prepareFromPassHost(
        { virtualShadowMap: true } as Parameters<typeof s.state.prepareFromPassHost>[0],
        { deferredPath: true } as Parameters<typeof s.state.prepareFromPassHost>[1],
        128,
        128,
        0,
        false,
      );
      expect(result).not.toBe(denied);
      expect(result).toMatchObject({ ok: false, error: { code: 'kernel-capability-unsupported' } });
    } finally {
      s.state.dispose();
      s.host.clusterController.dispose();
    }
  });
});
it('includes both projected captures in peak bytes across a failed resize upload', async () => {
  const { env, vsm, mk, clusterController, resolveWorkDone } = makeScene();
  const live = () => Array.from(env.liveBuffers.values()).reduce((n, b) => n + b.size, 0);
  const reported = () =>
    (vsm.diagnostics?.activeBufferBytes ?? 0) + (vsm.diagnostics?.retiringBufferBytes ?? 0);
  try {
    const input = mk({ captureProjectedShadow: true });
    expect(vsm.prepareFrame(input)).toBeDefined();
    vsm.commitPreparedFrame();
    expect(reported()).toBe(live());
    env.assets.writeBuffer = () =>
      kernelErr('kernel-backend-runtime-error', 'writeBuffer', 'live buffer', 'retry');
    expect(vsm.prepareFrame({ ...input, viewWidth: 256 })).toBeUndefined();
    expect(vsm.diagnostics?.retiringBufferBytes).toBe(128 * 128 * 4);
    expect(reported()).toBe(live());
    expect(vsm.diagnostics?.peakBufferBytes).toBe(live());
    expect(vsm.diagnostics?.replacementPeakBytes).toBe(live());
    resolveWorkDone();
    await Promise.resolve();
    expect(reported()).toBe(live());
  } finally {
    vsm.dispose();
    clusterController.dispose();
  }
});

it('waits for a submitted projected shadow copy but releases a discarded replacement', async () => {
  const { env, vsm, mk, clusterController, resolveWorkDone } = makeScene();
  try {
    const input = mk({ captureProjectedShadow: true });
    const old = vsm.prepareFrame(input)?.projectedShadowReadbackBuffer;
    if (!old) throw new Error('Missing projected shadow readback');
    vsm.commitPreparedFrame();
    const next = vsm.prepareFrame({ ...input, viewWidth: 256 })?.projectedShadowReadbackBuffer;
    if (!next) throw new Error('Missing resized readback');
    vsm.discardPreparedFrame();
    vsm.prepareFrame(mk({}));
    expect(env.liveBuffers.has(next)).toBe(false);
    expect(env.liveBuffers.has(old)).toBe(true);
    resolveWorkDone();
    await Promise.resolve();
    expect(env.liveBuffers.has(old)).toBe(false);
  } finally {
    vsm.dispose();
    clusterController.dispose();
  }
});

it('keeps an aborted pool dirty when the recovery uniform write fails', () => {
  const { env, vsm, mk, clusterController } = makeScene();
  const input = mk({ dynamicBudget: false });
  try {
    const warm = vsm.prepareFrame(input);
    if (!warm) throw new Error('Missing initial frame');
    vsm.commitPreparedFrame();
    vsm.beginFrameBatch();
    expect(vsm.prepareFrame(input)?.uncachedFullReset).toBe(false);
    vsm.commitPreparedFrame();
    vsm.abortFrameBatch();
    const write = env.assets.writeBuffer;
    env.assets.writeBuffer = (id, offset, data) =>
      id === warm.frameUniformBuffer
        ? kernelErr('kernel-device-lost', 'writeBuffer', 'valid', 'retry')
        : write(id, offset, data);
    expect(vsm.prepareFrame(input)).toBeUndefined();
    vsm.commitPreparedFrame();
    expect(vsm.diagnostics?.committedSubmissionSerial).toBe(1);
    env.assets.writeBuffer = write;
    const retry = vsm.prepareFrame(input);
    expect(retry?.depthPoolBuffer).toBe(warm.depthPoolBuffer);
    expect(retry?.uncachedFullReset).toBe(true);
    const frame = env.writes.get(warm.frameUniformBuffer);
    if (!frame) throw new Error('Missing recovery uniform');
    expect(new Uint32Array(frame.buffer, frame.byteOffset)[34]).toBe(1);
    vsm.commitPreparedFrame();
    expect(vsm.prepareFrame(input)?.uncachedFullReset).toBe(false);
    expect(vsm.diagnostics?.committedSubmissionSerial).toBe(2);
  } finally {
    vsm.dispose();
    clusterController.dispose();
  }
});

it.each([
  'resize',
  'disable',
])('keeps projected readers on a synchronous %s failure', async (mode) => {
  const { env, vsm, mk, clusterController, resolveWorkDone } = makeScene();
  const input = mk({ captureProjectedShadow: true });
  const change = mode === 'disable' ? mk({}) : { ...input, viewWidth: 256 };
  try {
    const id = vsm.prepareFrame(input)?.projectedShadowReadbackBuffer;
    if (!id) throw new Error('Missing capture');
    vsm.commitPreparedFrame();
    const before = new Set(env.liveBuffers.keys());
    const wait = env.kernel.onSubmittedWorkDone;
    if (!wait) throw new Error('Missing completion hook');
    const failure = new Error('Completion unavailable');
    env.kernel.onSubmittedWorkDone = () => {
      throw failure;
    };
    for (let i = 0; i < 2; i++) {
      expect(vsm.prepareFrame(input)).toBeDefined();
      expect(() => vsm.prepareFrame(change)).toThrow(failure);
      expect(new Set(env.liveBuffers.keys())).toEqual(before);
      expect(vsm.currentPlan).toBeUndefined();
      vsm.commitPreparedFrame();
      expect(vsm.diagnostics?.committedSubmissionSerial).toBe(1);
    }
    env.kernel.onSubmittedWorkDone = wait;
    expect(vsm.prepareFrame(change)).toBeDefined();
    expect(env.liveBuffers.has(id)).toBe(true);
    resolveWorkDone();
    await Promise.resolve();
    expect(env.liveBuffers.has(id)).toBe(false);
  } finally {
    vsm.dispose();
    clusterController.dispose();
  }
  expect(env.liveBuffers.size).toBe(0);
  expect(new Set(env.destroyed).size).toBe(env.destroyed.length);
});

it('holds mixed work slices after a rejected write and a failed retirement', async () => {
  const { env, vsm, mk, clusterController, resolveWorkDone } = makeScene();
  const wait = env.kernel.onSubmittedWorkDone;
  if (!wait) throw new Error('Missing completion hook');
  const disabled = mk({ enabled: false });
  try {
    const first = vsm.prepareFrame(mk({ maxWindowClusterIndices: 12 }));
    if (!first) throw new Error('Missing initial work');
    vsm.commitPreparedFrame();
    env.assets.writeBuffer = () => kernelErr('kernel-device-lost', 'writeBuffer', 'live', 'retry');
    expect(vsm.prepareFrame(mk({ maxWindowClusterIndices: 65536 }))).toBeUndefined();
    const held = new Set(env.liveBuffers.keys());
    const failure = new Error('Work completion unavailable');
    let calls = 0;
    env.kernel.onSubmittedWorkDone = () => {
      if (++calls === 1) return wait();
      throw failure;
    };
    // The pool registered. Retrying the work group must not register that pool again.
    for (let i = 0; i < 2; i++) {
      expect(() => vsm.prepareFrame(disabled)).toThrow(failure);
      expect(new Set(env.liveBuffers.keys())).toEqual(held);
    }
    resolveWorkDone();
    await Promise.resolve();
    expect(env.liveBuffers.has(first.depthPoolBuffer)).toBe(false);
    expect(env.liveBuffers.has(first.clusterWindowIndicesBuffer)).toBe(false);
    expect(env.liveBuffers.size).toBe(6);
    env.kernel.onSubmittedWorkDone = wait;
    expect(vsm.prepareFrame(disabled)).toBeUndefined();
    expect(env.liveBuffers.size).toBe(5);
    expect(env.liveBuffers.has(first.regularCastersBuffer)).toBe(true);
    expect(env.liveBuffers.has(first.clusterWindowCountersBuffer)).toBe(true);
    expect(env.liveBuffers.has(first.clusterIndirectArgsBuffer)).toBe(true);
    expect(env.liveBuffers.has(first.rasterDrawsBuffer)).toBe(true);
    resolveWorkDone();
    await Promise.resolve();
    expect(env.liveBuffers.size).toBe(0);
  } finally {
    vsm.dispose();
    clusterController.dispose();
  }
  expect(new Set(env.destroyed).size).toBe(env.destroyed.length);
});

function makeRegularScene(count: number) {
  const { env, mk, vsm, clusterController } = makeScene();
  const { objects, ...rows } = makeMockCasterFixtures(count);
  const regular = { ...mk({}), ...rows, resolveObject: (id: number) => objects.get(id) };
  return {
    env,
    regular,
    fix: { objects, rowToObjectId: rows.rowToObjectId },
    vsm,
    clusterController,
  };
}

describe('VSM regular caster staging', () => {
  it.each([
    'recover',
    'dispose',
  ] as const)('can abandon regular rows during %s and rebuild them on the next frame', (operation) => {
    const { env, regular, fix, vsm, clusterController } = makeRegularScene(49);
    const create = vi.spyOn(env.assets, 'createBuffer');
    const dropped = vsm.prepareFrame({
      ...regular,
      resolveObject(id) {
        if (id === 33) {
          vsm[operation]();
          create.mockClear();
        }
        return fix.objects.get(id);
      },
    });
    expect(dropped).toBeUndefined();
    expect(create).not.toHaveBeenCalled();
    create.mockRestore();
    const retry = vsm.prepareFrame(regular);
    expect(retry?.regularDraws).toHaveLength(49);
    expect(retry?.regularDraws[48]?.sceneRow).toBe(48);
    vsm.dispose();
    clusterController.dispose();
  });

  it('packs only admitted regular rows and republishes the prefix after interrupted growth', () => {
    const { env, regular, fix, vsm, clusterController } = makeRegularScene(41);
    const source = fix.objects.get(1);
    if (!source) throw new Error('Missing caster');
    // The source reuses its matrix storage between object visits.
    const world = new Float32Array(source.world);
    let shift = 0;
    let interrupt = false;
    const resolveObject = (id: number) => {
      if (interrupt && id === 35) throw new Error('stopped while collecting');
      if (id % 3 === 0) return undefined;
      world[12] = (id < 35 ? shift : 0) + id / 8;
      return { ...source, objectId: id, world };
    };
    const prepare = (count: number) => {
      const plan = vsm.prepareFrame({
        ...regular,
        resolveObject,
        rowToObjectId: fix.rowToObjectId.subarray(0, count),
      });
      if (!plan) throw new Error('Missing VSM plan');
      const bytes = env.writes.get(plan.regularCastersBuffer);
      if (!bytes) throw new Error('Missing caster upload');
      const packed = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const rows = Array.from({ length: count }, (_, i) => i).filter((i) => (i + 1) % 3 !== 0);
      expect(plan.regularDraws.map((d) => d.sceneRow)).toEqual(rows);
      for (const [index, sceneRow] of rows.entries()) {
        const x = (sceneRow + 1 < 35 ? shift : 0) + (sceneRow + 1) / 8;
        expect(plan.regularDraws[index]?.casterIndex).toBe(index);
        expect(packed.getFloat32(index * 48, true)).toBe(x - 0.5);
        expect(packed.getFloat32(index * 48 + 16, true)).toBe(x + 0.5);
      }
      vsm.commitPreparedFrame();
      return plan;
    };
    const first = prepare(4);
    interrupt = true;
    shift = 2;
    expect(() => prepare(41)).toThrow('stopped while collecting');
    interrupt = false;
    const grown = prepare(41);
    expect(grown.regularCastersBuffer).not.toBe(first.regularCastersBuffer);
    // The same destination must not mistake an abandoned CPU prefix for uploaded data.
    interrupt = true;
    shift = 3;
    expect(() => prepare(41)).toThrow('stopped while collecting');
    interrupt = false;
    expect(prepare(41).regularCastersBuffer).toBe(grown.regularCastersBuffer);
    shift = -1;
    prepare(2);
    prepare(41);
    expect(first.regularDraws.map((d) => d.sceneRow)).toEqual([0, 1, 3]);
    vsm.dispose();
    clusterController.dispose();
  });
});

it('rejects a forwarded plan withdrawn by an observer preparing on the same controller', () => {
  const s = makeScene();
  const original = s.state.prepareForTopology.bind(s.state);
  const failure = kernelErr('kernel-device-lost', 'writeBuffer', 'live buffer', 'rejected');
  const write = s.env.assets.writeBuffer;
  let attempts = 0;
  const observe = () => {
    s.env.assets.writeBuffer = () => {
      attempts++;
      return failure;
    };
    expect(s.vsm.prepareFrame(s.mk({}))).toBeUndefined();
    s.env.assets.writeBuffer = write;
  };
  try {
    s.state.prepareForTopology = (args) => {
      const own = original(args);
      expect(own?.active).toBe(true);
      observe();
      return own;
    };
    const result = s.prepareResult();
    expect(attempts).toBe(1);
    expect(s.vsm.currentPlan).toBeUndefined();
    expect(result?.ok).toBe(false);
  } finally {
    s.state.dispose();
    s.clusterController.dispose();
  }
});

it('expires the committed plan before an upload can synchronously observe or mutate its buffers', () => {
  const s = makeScene();
  const error = new Error('upload callback');
  const write = s.env.assets.writeBuffer;
  const seen: boolean[] = [];
  try {
    const first = s.vsm.prepareFrame(s.mk({}));
    if (!first) throw new Error('Expected a committed plan');
    s.vsm.commitPreparedFrame();
    s.env.assets.writeBuffer = (...args) => {
      write(...args);
      seen.push(isVirtualShadowMapPlanCurrent(first), s.vsm.currentPlan !== undefined);
      throw error;
    };
    expect(() => s.vsm.prepareFrame(s.mk({}))).toThrow(error);
    expect(seen).toEqual([false, false]);
    expect(isVirtualShadowMapPlanCurrent(first)).toBe(false);
    expect(s.vsm.currentPlan).toBeUndefined();
    s.env.assets.writeBuffer = write;
    const retry = s.vsm.prepareFrame(s.mk({}));
    if (!retry) throw new Error('Expected a replacement plan');
    expect(isVirtualShadowMapPlanCurrent(retry)).toBe(true);
    expect(isVirtualShadowMapPlanCurrent(first)).toBe(false);
  } finally {
    s.state.dispose();
    s.clusterController.dispose();
  }
});
