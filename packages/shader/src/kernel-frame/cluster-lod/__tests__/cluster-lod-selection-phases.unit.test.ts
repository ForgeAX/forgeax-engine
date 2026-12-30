import { expect, it } from 'vitest';
import type {
  KernelGraphComputeEncoder,
  KernelGraphComputePassDesc,
  KernelGraphFrameResources,
  KernelPipelineTargets,
  KernelRenderGraphBuilderLike,
} from '../../kernel-interfaces.js';
import { ok } from '../../kernel-primitives.js';
import type { KernelStandardPipelineFrame as Frame } from '../../types.js';
import { addClusterLodSelectPass } from '../cluster-lod-graph-passes.js';
import {
  type PreparedClusterLodFrameBundle,
  resolveClusterLodTopologyOverlay,
} from '../cluster-lod-renderer-bridge.js';

function capture(
  profile: boolean,
  deferred: number,
  split = false,
  pooled = false,
  withShadowPlan = false,
) {
  const passes = new Map<string, KernelGraphComputePassDesc<Frame>>();
  const importedBuffers = new Map<string, (frame: Frame) => unknown>();
  const builder = {
    importBuffer: (name: string, resolve: (frame: Frame) => unknown) => {
      importedBuffers.set(name, resolve);
      return ok(name);
    },
    addComputePass(name: string, desc: KernelGraphComputePassDesc<Frame>) {
      passes.set(name, desc);
      return ok(undefined);
    },
  } as unknown as KernelRenderGraphBuilderLike<Frame>;
  let depth = 0;
  let binding = 0;
  const targets = {
    extraMeta: { 'cluster-lod-prepare-depth': () => depth++ },
  } as unknown as KernelPipelineTargets;
  expect(addClusterLodSelectPass(builder, targets, profile, split).ok).toBe(true);
  const makeDispatch = (stride: number, index: number, bufBase: number) => ({
    index,
    indexPool: pooled ? { shader: 7, capacity: 4096 } : undefined,
    batchSize: index + 1,
    reuseSelection: index === 2,
    batchUniformBytes: new Uint8Array(32),
    decisionsBuffer: bufBase + 1,
    countersBuffer: bufBase + 2,
    drawPairsBuffer: bufBase + 3,
    asset: {
      tables: { groupCount: 65 },
      levelRanges: [
        [0, 1],
        [1, 64],
      ],
      levelUniformBytes: [new Uint8Array(16), new Uint8Array(16)],
    },
    hierarchyTraverse: {
      compactReferences: true,
      traverseShaderId: 5,
      emitVisibleShaderId: 6,
      frustumUniformBytes: new Uint8Array(112),
      visibleRecordStride: stride,
    },
  });
  const plan = {
    active: true,
    initShaderId: 1,
    decideShaderId: 2,
    emitShaderId: 3,
    finishShaderId: 4,
    occlusion: {
      defers: (b: { index: number }) => depth === 1 && b.index < deferred,
      referenceFrustum: (_: unknown, bytes: Uint8Array) => bytes,
    },
    dispatches: [67067, 30813, 51].map((stride, index) => makeDispatch(stride, index, 100)),
  };
  const shadowPlan = {
    active: true,
    initShaderId: 1,
    decideShaderId: 2,
    emitShaderId: 3,
    finishShaderId: 4,
    dispatches: [makeDispatch(12000, 0, 200)],
  };
  const frame = {
    clusterLodMainPlan: plan,
    clusterLodPlans: withShadowPlan ? [plan, shadowPlan] : [plan],
  } as unknown as Frame;
  const res = {
    writeUniform: (bytes: Uint8Array) => ({ offset: 0, length: bytes.length }),
    beginBindingSet: () => ({ bindUniformSlice() {}, bindBuffer() {}, finish: () => ++binding }),
  } as unknown as KernelGraphFrameResources;
  const commands: number[][] = [];
  const encoder = {
    dispatch: (...args: number[]) => commands.push(args),
  } as unknown as KernelGraphComputeEncoder;
  for (const pass of passes.values()) {
    expect(pass.when?.({ ...frame, compositeOnly: true })).toBe(false);
    expect(pass.when?.(frame)).toBe(true);
    pass.prepare?.(frame, res);
  }
  for (const [name, pass] of passes) {
    const first = commands.length;
    pass.encode(encoder, frame, res);
    if (split && !withShadowPlan) {
      const ids = commands.slice(first).map((c) => c[0]);
      expect(ids).toEqual(
        name.endsWith('/cut')
          ? [1, 1, 2, 2, 2, 2]
          : [5, 5, ...(pooled ? [7, 7] : []), ...Array(2 - deferred).fill(6), 4, 4],
      );
      expect(!!pass.prepare).toBe(name.endsWith('/cut'));
    }
  }
  if (split) {
    const [cut, consume] = [...passes.values()];
    expect(cut?.bufferWrites).toEqual(['cluster-lod-decisions', 'cluster-lod-counters']);
    expect(consume?.bufferReads).toEqual(cut?.bufferWrites);
    expect(consume?.bufferWrites).toEqual(['cluster-lod-counters', 'cluster-lod-draw-pair']);
    if (withShadowPlan) {
      const shadowOnlyFrame = {
        clusterLodMainPlan: { ...plan, dispatches: [] },
        clusterLodPlans: [{ ...plan, dispatches: [] }, shadowPlan],
      } as unknown as Frame;
      expect(importedBuffers.get('cluster-lod-decisions')?.(shadowOnlyFrame)).toBe(201);
      expect(importedBuffers.get('cluster-lod-counters')?.(shadowOnlyFrame)).toBe(202);
    }
  }
  expect(depth).toBe(1);
  expect([...passes.keys()]).toEqual(
    profile
      ? ['cut', 'traverse', 'emit', 'finish'].map((name) => `cluster-lod-select/main/${name}`)
      : split
        ? ['cluster-lod-select/main/cut', 'cluster-lod-select/main/traverse-emit-finish']
        : ['cluster-lod-select'],
  );
  return { commands, binding };
}

it.each([
  0, 1, 2,
])('preserves dispatches for %i deferred batches and one reused batch', (deferred) => {
  const baseline = capture(false, deferred);
  expect(baseline.commands.map((c) => c[0])).toEqual([
    1,
    1,
    2,
    2,
    2,
    2,
    5,
    5,
    ...Array(2 - deferred).fill(6),
    4,
    4,
  ]);
  expect(capture(true, deferred)).toEqual(baseline);
  expect(capture(false, deferred, true)).toEqual(baseline);
});

it.each([
  0, 1, 2,
])('groups reservations after independent traversals with %i deferred', (deferred) => {
  const grouped = capture(false, deferred, false, true);
  expect(grouped.commands.slice(6).map((c) => c[0])).toEqual([
    5,
    5,
    7,
    7,
    ...Array(2 - deferred).fill(6),
    4,
    4,
  ]);
  expect(capture(true, deferred, false, true)).toEqual(grouped);
  expect(capture(false, deferred, true, true)).toEqual(grouped);
});

it('preserves dispatches for multi-view main + shadow plans when split-cut is enabled', () => {
  const baseline = capture(false, 0, false, false, true);
  const split = capture(false, 0, true, false, true);
  expect(split).toEqual(baseline);
});

it('keeps split-cut topology stable across shadow-plan churn while keeping profileMain main-only', () => {
  const mainPlan = { active: true, dispatches: [{}], occlusion: {} };
  const build = (profile: boolean, shadow: boolean, split = false) =>
    resolveClusterLodTopologyOverlay(
      undefined,
      {
        topology: {} as Parameters<typeof resolveClusterLodTopologyOverlay>[1]['topology'],
        topoKey: 'base',
      },
      {
        active: true,
        mainPlan,
        allPlans: shadow ? [mainPlan, { ...mainPlan }] : [mainPlan],
      } as unknown as PreparedClusterLodFrameBundle,
      profile,
      split,
    );
  expect(build(true, false).topology.clusterLodProfileMain).toBe(true);
  expect(build(true, false).topoKey).not.toBe(build(false, false).topoKey);
  const dual = build(false, false, true);
  expect(dual.topology.clusterLodSplitCut).toBe(true);
  expect(dual.topology.clusterLodTwoPass).toBe(true);
  expect(
    new Set([dual.topoKey, build(false, false).topoKey, build(true, false).topoKey]).size,
  ).toBe(3);
  // Shadow plans entering/exiting must NOT toggle `:split-cut` off/on in topoKey.
  expect(build(false, true, true)).toEqual(dual);
  expect(build(false, true, true).topoKey).toBe(dual.topoKey);
  // Diagnostic profileMain remains main-only.
  expect(build(true, true)).toEqual(build(false, true));
});
