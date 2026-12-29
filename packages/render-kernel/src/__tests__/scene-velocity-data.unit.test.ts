import { describe, expect, it } from 'vitest';
import {
  buildVelocityDrawsFromGlobalSlabs,
  DEFAULT_VELOCITY_IDLE_RECLAIM_FRAMES,
  resolveVelocityPassPlan,
  SceneVelocityData,
  shouldForceFullDepthPrepass,
  VelocityAlwaysActiveFlags,
  VelocityOutputPass,
} from '../index.js';

const IDENTITY = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

function translated(tx: number, ty = 0, tz = 0): Float32Array {
  const m = IDENTITY.slice();
  m[12] = tx;
  m[13] = ty;
  m[14] = tz;
  return m;
}

describe('UE 5.9 velocity pass gating (ShouldForceFullDepthPass & EVelocityOutputPass)', () => {
  it('separates full depth prepass necessity from velocity output pass timing', () => {
    // Clean Deferred with no pre-BasePass depth consumers activates AfterBasePass read-only
    // velocity regardless of renderScale (not hardcoded to "Deferred 1x").
    const cleanDeferred = resolveVelocityPassPlan({
      deferredGbufferEnabled: true,
      forwardPath: false,
      sampleCount: 1,
    });
    expect(cleanDeferred).toEqual({
      requiresFullDepthPrepass: false,
      outputPass: VelocityOutputPass.AfterBasePass,
      useAfterBasePassReadOnly: true,
      movingOnlyCollection: true,
    });

    // Independent Decision (b): requesting DepthPass keeps requiresFullDepthPrepass=false
    // while routing velocity into DepthPass instead of AfterBasePass.
    const explicitDepthPass = resolveVelocityPassPlan({
      deferredGbufferEnabled: true,
      forwardPath: false,
      requestedVelocityOutputPass: VelocityOutputPass.DepthPass,
    });
    expect(explicitDepthPass).toEqual({
      requiresFullDepthPrepass: false,
      outputPass: VelocityOutputPass.DepthPass,
      useAfterBasePassReadOnly: false,
      movingOnlyCollection: false,
    });

    // Independent Decision (b): BasePass MRT velocity never double-draws in AfterBasePass.
    const basePassVel = resolveVelocityPassPlan({
      deferredGbufferEnabled: true,
      forwardPath: false,
      basePassOutputsVelocity: true,
      requestedVelocityOutputPass: VelocityOutputPass.AfterBasePass,
    });
    expect(basePassVel).toEqual({
      requiresFullDepthPrepass: false,
      outputPass: VelocityOutputPass.BasePass,
      useAfterBasePassReadOnly: false,
      movingOnlyCollection: false,
    });
  });

  it('keeps full depth prepass active for every real pre-BasePass depth consumer', () => {
    const consumers: Array<readonly [string, Parameters<typeof shouldForceFullDepthPrepass>[0]]> = [
      ['computeAoBeforeBasePass', { computeAoBeforeBasePass: true }],
      ['earlyMaskingOrCoverage', { earlyMaskingOrCoverage: true }],
      ['clusterLodTwoPass', { clusterLodTwoPass: true }],
      ['selectiveBasePassOutputs', { selectiveBasePassOutputs: true }],
      ['dbufferDecals', { dbufferDecals: true }],
      ['virtualTexturing', { virtualTexturing: true }],
      ['stencilLodDither', { stencilLodDither: true }],
      ['prepassCenterDepth', { prepassCenterDepth: true }],
      ['prepassDisabled', { prepassDisabled: true }],
      ['hasExternalDepthTarget', { hasExternalDepthTarget: true }],
      ['visibilityBuffer', { visibilityBuffer: true }],
      ['msaa4x', { sampleCount: 4 }],
      ['forwardPath', { forwardPath: true }],
      ['gpuDrivenVelocity', { gpuDrivenVelocity: true }],
      ['hasPreBasePassDepthConsumer', { hasPreBasePassDepthConsumer: true }],
      ['forceFullDepthPrepass', { forceFullDepthPrepass: true }],
    ];

    expect(shouldForceFullDepthPrepass({})).toBe(false);
    for (const [label, input] of consumers) {
      expect(shouldForceFullDepthPrepass(input), label).toBe(true);
      const plan = resolveVelocityPassPlan({
        deferredGbufferEnabled: true,
        requestedVelocityOutputPass: VelocityOutputPass.AfterBasePass,
        ...input,
      });
      expect(plan.requiresFullDepthPrepass, label).toBe(true);
      expect(plan.useAfterBasePassReadOnly, label).toBe(false);
      expect(plan.outputPass, label).toBe(VelocityOutputPass.DepthPass);
      expect(plan.movingOnlyCollection, label).toBe(false);
    }
  });
});

describe('SceneVelocityData (UE 5.9 FSceneVelocityData single source of truth)', () => {
  it('emits velocity while moving, emits exactly 1 settle frame of zero motion on stop, then exits active set', () => {
    const data = new SceneVelocityData();

    // Frame 1 (spawn at x=0): seeded without motion, exits active set after commit.
    data.markDirty(1);
    data.beginCollection(true);
    const f1 = data.stepEntity(1, translated(0));
    expect(f1.moved).toBe(false);
    expect(f1.settling).toBe(false);
    expect(f1.emitVelocity).toBe(false);
    expect(f1.prevModel[12]).toBe(0);
    expect(f1.currModel[12]).toBe(0);
    data.recordEvaluatedEntity(1, {
      moved: false,
      alwaysActiveFlags: VelocityAlwaysActiveFlags.None,
    });
    data.commitFrame(true);
    expect(data.isActive(1)).toBe(false);
    expect(data.isSettling(1)).toBe(false);

    // Frame 2 (move 0 -> 5): emits velocity; rejected submit preserves history on retry.
    data.markDirty(1);
    data.beginCollection(false);
    const f2Rejected = data.stepEntity(1, translated(5));
    expect(f2Rejected.moved).toBe(true);
    expect(f2Rejected.settling).toBe(false);
    expect(f2Rejected.emitVelocity).toBe(true);
    expect(f2Rejected.prevModel[12]).toBe(0);
    expect(f2Rejected.currModel[12]).toBe(5);
    data.recordEvaluatedEntity(1, {
      moved: true,
      alwaysActiveFlags: VelocityAlwaysActiveFlags.None,
    });
    data.commitFrame(false);
    expect(data.isActive(1)).toBe(true);

    data.beginCollection(false);
    const f2Retry = data.stepEntity(1, translated(5));
    expect(f2Retry.moved).toBe(true);
    expect(f2Retry.prevModel[12]).toBe(0);
    expect(f2Retry.currModel[12]).toBe(5);
    data.recordEvaluatedEntity(1, {
      moved: true,
      alwaysActiveFlags: VelocityAlwaysActiveFlags.None,
    });
    data.commitFrame(true);
    expect(data.isActive(1)).toBe(true);
    expect(data.isSettling(1)).toBe(true);

    // Frame 3 (stops at x=5): emits exactly 1 settle frame of zero motion; rejected submit retains settle.
    data.beginCollection(false);
    const f3Rejected = data.stepEntity(1, translated(5));
    expect(f3Rejected.moved).toBe(false);
    expect(f3Rejected.settling).toBe(true);
    expect(f3Rejected.emitVelocity).toBe(true);
    expect(f3Rejected.prevModel[12]).toBe(5);
    expect(f3Rejected.currModel[12]).toBe(5);
    data.recordEvaluatedEntity(1, {
      moved: false,
      alwaysActiveFlags: VelocityAlwaysActiveFlags.None,
    });
    data.commitFrame(false);
    expect(data.isSettling(1)).toBe(true);

    data.beginCollection(false);
    const f3Settle = data.stepEntity(1, translated(5));
    expect(f3Settle.moved).toBe(false);
    expect(f3Settle.settling).toBe(true);
    expect(f3Settle.emitVelocity).toBe(true);
    expect(f3Settle.prevModel[12]).toBe(5);
    expect(f3Settle.currModel[12]).toBe(5);
    data.recordEvaluatedEntity(1, {
      moved: false,
      alwaysActiveFlags: VelocityAlwaysActiveFlags.None,
    });
    data.commitFrame(true);

    // Frame 4 (still stationary): exited active set completely (O(0) work).
    expect(data.isSettling(1)).toBe(false);
    expect(data.isActive(1)).toBe(false);
    const active = data.collectActiveEntries(new Map([[1, { meshHandle: 10 }]]));
    expect(active).toEqual([]);
  });

  it('clears stale velocityPrev when shouldSkipEntity skips a moving entity so re-entry has no velocity spike', () => {
    const data = new SceneVelocityData();
    const entries = new Map<number, { readonly meshHandle: number }>([
      [1, { meshHandle: 10 }],
      [2, { meshHandle: 20 }],
    ]);
    const mats = new Map<number, Float32Array>([
      [1, translated(0)],
      [2, translated(0)],
    ]);
    const skipped = new Set<number>();
    let matrixReads = 0;

    const collect = (movingOnly: boolean, submitted = true) => {
      matrixReads = 0;
      const fullScan = !movingOnly || data.needsFullScan;
      const target = fullScan ? entries : data.collectActiveEntries(entries);
      const draws = buildVelocityDrawsFromGlobalSlabs(
        target,
        () => true,
        (eNum) => {
          matrixReads += 1;
          return mats.get(eNum);
        },
        () => undefined,
        (k) => k,
        (k) => ({ meshId: Number(k), vertexCount: 3, indexCount: 3, isUint32Index: false }),
        data,
        undefined,
        undefined,
        undefined,
        undefined,
        {
          shouldSkipEntity: (eNum) => skipped.has(eNum),
        },
        undefined,
        undefined,
        { movingOnly, fullScan },
      );
      data.commitFrame(submitted);
      return draws;
    };

    // Frame 1: seed both entities at x=0.
    expect(collect(true)).toEqual([]);

    // Frame 2: move entity 1 from 0 -> 5 while entity 2 stays idle (O(M) reads only entity 1).
    mats.set(1, translated(5));
    data.markDirty(1);
    const f2 = collect(true);
    expect(matrixReads).toBe(1);
    expect(f2).toHaveLength(1);
    expect(f2[0]?.prevModel[12]).toBe(0);
    expect(f2[0]?.currModel[12]).toBe(5);
    expect(f2[0]?.writeVelocity).toBe(true);

    // Frame 3: entity 1 becomes skipped (e.g. transparent/hidden) and moves to x=30.
    // First test rejected submit: history must NOT be wiped until submitted.
    skipped.add(1);
    mats.set(1, translated(30));
    data.markDirty(1);
    expect(collect(true, false)).toEqual([]);
    expect(data.hasEntry(1)).toBe(true);

    // Submitted skip clears stale velocityPrev=5 and removes entity 1 from active/settling sets.
    expect(collect(true, true)).toEqual([]);
    expect(data.hasEntry(1)).toBe(false);
    expect(data.isActive(1)).toBe(false);

    // Frame 4: entity 1 moves further while skipped, then returns opaque at x=50.
    skipped.delete(1);
    mats.set(1, translated(50));
    data.markDirty(1);
    const f4Moving = collect(true);
    expect(f4Moving).toEqual([]);
    expect(data.getPreviousTransform(1)?.[12]).toBe(50);

    // Frame 5: normal move 50 -> 53 emits exact [50 -> 53], never stale [5 -> 50].
    mats.set(1, translated(53));
    data.markDirty(1);
    const f5 = collect(true);
    expect(f5).toHaveLength(1);
    expect(f5[0]?.prevModel[12]).toBe(50);
    expect(f5[0]?.currModel[12]).toBe(53);

    // Frame 6: stop emits exact 1 settle frame of zero motion [53 -> 53, writeVelocity=true].
    const f6Settle = collect(true);
    expect(f6Settle).toHaveLength(1);
    expect(f6Settle[0]?.prevModel[12]).toBe(53);
    expect(f6Settle[0]?.currModel[12]).toBe(53);
    expect(f6Settle[0]?.writeVelocity).toBe(true);

    // Frame 7: exited active set -> 0 matrix reads, 0 draws.
    const f7Idle = collect(true);
    expect(f7Idle).toEqual([]);
    expect(matrixReads).toBe(0);
  });

  it('resets history on teleport (including mid-motion and across rejected submits)', () => {
    const data = new SceneVelocityData();

    // Seed at x=2, move to x=6 (leaves entity in settling state).
    data.markDirty(7);
    data.beginCollection(true);
    data.stepEntity(7, translated(2));
    data.recordEvaluatedEntity(7, {
      moved: false,
      alwaysActiveFlags: VelocityAlwaysActiveFlags.None,
    });
    data.commitFrame(true);

    data.markDirty(7);
    data.beginCollection(false);
    expect(data.stepEntity(7, translated(6)).moved).toBe(true);
    data.recordEvaluatedEntity(7, {
      moved: true,
      alwaysActiveFlags: VelocityAlwaysActiveFlags.None,
    });
    data.commitFrame(true);
    expect(data.isSettling(7)).toBe(true);

    // Teleport from x=6 to x=250: must suppress spike on both rejected and accepted submits.
    data.markTeleport(7);
    data.beginCollection(false);
    const rejectedTp = data.stepEntity(7, translated(250));
    expect(rejectedTp.moved).toBe(false);
    expect(rejectedTp.emitVelocity).toBe(false);
    expect(rejectedTp.prevModel[12]).toBe(250);
    expect(rejectedTp.currModel[12]).toBe(250);
    data.recordEvaluatedEntity(7, {
      moved: false,
      alwaysActiveFlags: VelocityAlwaysActiveFlags.None,
    });
    data.commitFrame(false);

    data.beginCollection(false);
    const acceptedTp = data.stepEntity(7, translated(250));
    expect(acceptedTp.moved).toBe(false);
    expect(acceptedTp.emitVelocity).toBe(false);
    expect(acceptedTp.prevModel[12]).toBe(250);
    data.recordEvaluatedEntity(7, {
      moved: false,
      alwaysActiveFlags: VelocityAlwaysActiveFlags.None,
    });
    data.commitFrame(true);
    expect(data.isActive(7)).toBe(false);

    // Subsequent ordinary move 250 -> 254 emits exact velocity [250 -> 254].
    data.markDirty(7);
    data.beginCollection(false);
    const afterTp = data.stepEntity(7, translated(254));
    expect(afterTp.moved).toBe(true);
    expect(afterTp.prevModel[12]).toBe(250);
    expect(afterTp.currModel[12]).toBe(254);
    data.recordEvaluatedEntity(7, {
      moved: true,
      alwaysActiveFlags: VelocityAlwaysActiveFlags.None,
    });
    data.commitFrame(true);
  });

  it('reclaims stationary idle entries after ~100 frames while preserving alwaysActive entries and wake-up seeding', () => {
    expect(DEFAULT_VELOCITY_IDLE_RECLAIM_FRAMES).toBe(100);
    const data = new SceneVelocityData();

    // Seed idle entity 1 and alwaysActive skinned entity 2.
    data.beginCollection(true);
    data.stepEntity(1, translated(10));
    data.recordEvaluatedEntity(1, {
      moved: false,
      alwaysActiveFlags: VelocityAlwaysActiveFlags.None,
    });
    data.stepEntity(2, translated(20));
    data.recordEvaluatedEntity(2, {
      moved: false,
      alwaysActiveFlags: VelocityAlwaysActiveFlags.Skinned,
    });
    data.commitFrame(true);
    expect(data.trackedCount).toBe(2);

    // Advance 99 quiet frames: entity 1 is not reclaimed yet (frameCount=100, lastFrameUsed=1 => delta 99).
    for (let f = 0; f < 99; f++) {
      data.beginCollection(false);
      data.commitFrame(true);
    }
    expect(data.hasEntry(1)).toBe(true);
    expect(data.hasEntry(2)).toBe(true);

    // Next 100-frame sweep (frameCount reaches 200): idle entity 1 is reclaimed, skinned entity 2 remains.
    for (let f = 0; f < 100; f++) {
      data.beginCollection(false);
      data.commitFrame(true);
    }
    expect(data.hasEntry(1)).toBe(false);
    expect(data.hasEntry(2)).toBe(true);

    // Waking idle-reclaimed entity 1 via seedPreviousMatrix + markDirty preserves exact first-frame motion.
    data.seedPreviousMatrix(1, translated(10));
    data.markDirty(1);
    data.beginCollection(false);
    const wake = data.stepEntity(1, translated(14));
    expect(wake.moved).toBe(true);
    expect(wake.prevModel[12]).toBe(10);
    expect(wake.currModel[12]).toBe(14);
    data.recordEvaluatedEntity(1, {
      moved: true,
      alwaysActiveFlags: VelocityAlwaysActiveFlags.None,
    });
    data.commitFrame(true);
  });
});
