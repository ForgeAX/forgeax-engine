import type { EntityHandle } from '@forgeax/engine/ecs';
import { describe, expect, it } from 'vitest';
import type { HurtboxCapsuleData } from '../contracts/combat-contract.ts';
import {
  ACTION_FRAME_DATA,
  DEFAULT_BLADE_RADIUS_M,
  BladeHitboxSweeper,
  type ActionCombatState,
  createSegmentClosestScratch,
  createSweepCapsuleHitScratch,
  segmentToSegmentClosest,
  sweepSegmentVsCapsule,
} from '../core/index.ts';
import { evaluateSkeletonWorldPoses } from '../rig/anim-blender.ts';
import { sampleActionClip } from '../rig/anim-clips.ts';
import { vec3Lerp, vec3Normalize, vec3Sub } from '../rig/two-bone-ik.ts';

function makeHurtbox(
  targetId: string,
  ownerId: number,
  x: number,
  z: number,
  radius = 0.4,
  active = true,
): HurtboxCapsuleData {
  return {
    targetId,
    owner: ownerId as unknown as EntityHandle,
    worldBottom: [x, 0.3, z],
    worldTop: [x, 1.7, z],
    radius,
    active,
  };
}

describe('segmentToSegmentClosest', () => {
  it('computes exact distance for intersecting, skewed, parallel, and degenerate segments', () => {
    const scratch = createSegmentClosestScratch();

    // Crossing segments at (0, 1, 0)
    expect(segmentToSegmentClosest(-1, 1, 0, 1, 1, 0, 0, 0, 0, 0, 2, 0, scratch)).toBeCloseTo(
      0,
      8,
    );
    expect(scratch.pX).toBeCloseTo(0, 6);
    expect(scratch.pY).toBeCloseTo(1, 6);

    // Skewed perpendicular segments separated by 0.5m along Z
    const skewDistSq = segmentToSegmentClosest(-1, 1, 0, 1, 1, 0, 0, 0, 0.5, 0, 2, 0.5, scratch);
    expect(Math.sqrt(skewDistSq)).toBeCloseTo(0.5, 6);

    // Parallel segments separated by 0.75m along X
    const parDistSq = segmentToSegmentClosest(0, 0, 0, 0, 2, 0, 0.75, 0.5, 0, 0.75, 2.5, 0, scratch);
    expect(Math.sqrt(parDistSq)).toBeCloseTo(0.75, 6);

    // Degenerate point-to-point distance = 5.0
    const degDistSq = segmentToSegmentClosest(0, 0, 0, 0, 0, 0, 3, 4, 0, 3, 4, 0, scratch);
    expect(Math.sqrt(degDistSq)).toBeCloseTo(5.0, 6);
  });
});

describe('BladeHitboxSweeper (4-substep swept segment-capsule)', () => {
  it('catches fast swings tunneling across a narrow hurtbox between prev and curr frames', () => {
    const segScratch = createSegmentClosestScratch();
    const hitScratch = createSweepCapsuleHitScratch();

    // Blade swings rapidly from x = -1.6 to x = +1.6 at height y = 1.0, z = -1.0
    // Static prev-only (dist=1.6) and curr-only (dist=1.6) both miss a r=0.25 capsule at x=0!
    const prevBase = [-1.6, 1.0, -0.3] as const;
    const prevTip = [-1.6, 1.0, -1.6] as const;
    const currBase = [1.6, 1.0, -0.3] as const;
    const currTip = [1.6, 1.0, -1.6] as const;

    const capsuleBottom = [0, 0.3, -1.0] as const;
    const capsuleTop = [0, 1.7, -1.0] as const;
    const narrowRadius = 0.25;

    // Single-step endpoint check would miss if only checking prev/curr (substeps=1 tests 0 and 1)
    const endpointsOnly = sweepSegmentVsCapsule(
      prevBase,
      prevTip,
      currBase,
      currTip,
      capsuleBottom,
      capsuleTop,
      narrowRadius,
      segScratch,
      hitScratch,
      1,
    );
    expect(endpointsOnly).toBe(false);

    // 4-substep swept check hits cleanly at alpha = 0.5
    const sweptHit = sweepSegmentVsCapsule(
      prevBase,
      prevTip,
      currBase,
      currTip,
      capsuleBottom,
      capsuleTop,
      narrowRadius,
      segScratch,
      hitScratch,
      4,
    );
    expect(sweptHit).toBe(true);
    expect(hitScratch.substepAlpha).toBeCloseTo(0.5, 6);
    expect(hitScratch.distanceM).toBeCloseTo(0, 6);
    expect(hitScratch.hitX).toBeCloseTo(0, 6);
    expect(hitScratch.hitY).toBeCloseTo(1.0, 6);
  });

  it('respects exact capsule radius boundary and optional bladeRadiusM', () => {
    const segScratch = createSegmentClosestScratch();
    const hitScratch = createSweepCapsuleHitScratch();

    const base = [0.4001, 1.0, 0] as const;
    const tip = [0.4001, 1.0, -1.3] as const;
    const bottom = [0, 0.3, -0.5] as const;
    const top = [0, 1.7, -0.5] as const;

    // Just outside r = 0.40 -> miss
    expect(
      sweepSegmentVsCapsule(base, tip, base, tip, bottom, top, 0.4, segScratch, hitScratch, 4, 0),
    ).toBe(false);

    // With bladeRadiusM = 0.05 (effective 0.45) -> hit
    expect(
      sweepSegmentVsCapsule(base, tip, base, tip, bottom, top, 0.4, segScratch, hitScratch, 4, 0.05),
    ).toBe(true);
  });

  it('adds an 8 cm radius by default and accepts a zero-radius override', () => {
    expect(DEFAULT_BLADE_RADIUS_M).toBe(0.08);
    const dummy = makeHurtbox('dummy', 10, 0, 1.5);
    const base = [0.47, 1.0, 0.8] as const;
    const tip = [0.47, 1.0, 2.1] as const;

    expect(new BladeHitboxSweeper().sweep(1, base, tip, [dummy])).toHaveLength(1);
    expect(new BladeHitboxSweeper({ bladeRadiusM: 0 }).sweep(1, base, tip, [dummy])).toHaveLength(0);
    const beyondDefault = makeHurtbox('beyond-default', 11, -0.02, 1.5);
    expect(new BladeHitboxSweeper().sweep(1, base, tip, [beyondDefault])).toHaveLength(0);
  });

  it('deduplicates hits per swing via hitTargetIds, resets on new swingId, ignores inactive targets, and reuses result slots', () => {
    const sweeper = new BladeHitboxSweeper();
    const dummyA = makeHurtbox('dummy_a', 10, 0, -1.0, 0.4, true);
    const dummyB = makeHurtbox('dummy_b', 11, 0.8, -1.0, 0.4, true);
    const inactiveC = makeHurtbox('dummy_c', 12, 0, -1.0, 0.4, false);
    const hurtboxes = [dummyA, dummyB, inactiveC];

    // Swing 1, Frame 1: prime at left side (-1.6)
    const hits1 = sweeper.sweep(1, [-1.6, 1.0, -0.3], [-1.6, 1.0, -1.6], hurtboxes);
    expect(hits1.length).toBe(0);

    // Swing 1, Frame 2: sweep across dummyA (x=0) and dummyB (x=0.8) to x=+1.6
    const hits2 = sweeper.sweep(1, [1.6, 1.0, -0.3], [1.6, 1.0, -1.6], hurtboxes);
    expect(hits2).toBe(hits1); // Exact same preallocated array instance (zero allocation)
    expect(hits2.length).toBe(2);
    expect(hits2[0].targetId).toBe('dummy_a');
    expect(hits2[1].targetId).toBe('dummy_b');
    expect(sweeper.hasHit('dummy_a')).toBe(true);
    expect(sweeper.hasHit('dummy_b')).toBe(true);
    expect(sweeper.hasHit('dummy_c')).toBe(false);

    // Capture slot object reference to verify reuse on next swing
    const firstSlotRef = hits2[0];

    // Swing 1, Frame 3: sweeping back over the exact same targets must NOT re-hit during swing 1
    const hits3 = sweeper.sweep(1, [-1.6, 1.0, -0.3], [-1.6, 1.0, -1.6], hurtboxes);
    expect(hits3.length).toBe(0);

    // Swing 2: new swingId clears hitTargetIds and hits dummyA again using the same pooled slot object
    const hits4 = sweeper.sweep(2, [0, 1.0, -0.3], [0, 1.0, -1.6], hurtboxes);
    expect(hits4.length).toBe(1);
    expect(hits4[0]).toBe(firstSlotRef);
    expect(hits4[0].targetId).toBe('dummy_a');
  });
});

function sampleActiveBlade(state: ActionCombatState) {
  const { activeWindow, totalFrames } = ACTION_FRAME_DATA[state];
  if (activeWindow === null) throw new Error(`${state} has no active blade window`);
  const dummy = makeHurtbox('forward-dummy', 10, 0, 1.5, 0.25);
  const sweeper = new BladeHitboxSweeper();
  const frames = [];
  let hitCount = 0;
  for (let frame = activeWindow.start; frame <= activeWindow.end; frame++) {
    const { bladeBase, bladeTip } = evaluateSkeletonWorldPoses(sampleActionClip(state, frame / totalFrames), {
      rootPos: [0, 0, 0],
      rootYawRad: 0,
    });
    hitCount += sweeper.sweep(1, bladeBase, bladeTip, [dummy]).length;
    frames.push({
      frame,
      tip: bladeTip,
      mid: vec3Lerp(bladeBase, bladeTip, 0.5),
      direction: vec3Normalize(vec3Sub(bladeTip, bladeBase)),
    });
  }
  return { frames, hitCount };
}

describe('greatsword attack kinematics', () => {
  it.each([['r1_1', 1], ['r1_2', -1]] as const)(
    '%s crosses the chest in its intended direction and strikes a forward dummy',
    (state, sweepSign) => {
      const { frames, hitCount } = sampleActiveBlade(state);
      const first = frames[0]!;
      const last = frames.at(-1)!;
      expect(first.mid[0] * sweepSign).toBeLessThan(-0.6);
      expect(last.mid[0] * sweepSign).toBeGreaterThan(0.6);
      for (const [index, { mid, frame }] of frames.entries()) {
        expect(mid[1], `${state} F${frame} height`).toBeGreaterThanOrEqual(0.75);
        expect(mid[1], `${state} F${frame} height`).toBeLessThanOrEqual(1.55);
        expect(mid[2], `${state} F${frame} forward reach`).toBeGreaterThan(0);
        if (index > 0) expect(mid[0] * sweepSign).toBeGreaterThan(frames[index - 1]!.mid[0] * sweepSign);
      }
      expect(hitCount).toBe(1);
    },
  );

  it('cleaves diagonally from high-right to low-left with R1-3', () => {
    const { frames, hitCount } = sampleActiveBlade('r1_3');
    const first = frames[0]!.mid;
    const last = frames.at(-1)!.mid;
    expect(first[0]).toBeLessThan(-0.5);
    expect(last[0]).toBeGreaterThan(0.5);
    expect(first[1] - last[1]).toBeGreaterThan(0.8);
    expect(hitCount).toBe(1);
  });

  it('draws back along the centerline during the R2 charge', () => {
    for (let i = 0; i <= 20; i++) {
      const { bladeBase, bladeTip } = evaluateSkeletonWorldPoses(sampleActionClip('r2_charge', i / 20));
      expect(Math.abs(bladeBase[0])).toBeLessThan(0.1);
      const direction = vec3Normalize(vec3Sub(bladeTip, bladeBase));
      expect(direction[2]).toBeGreaterThan(0.99);
    }
  });

  it.each(['r2_1_tap', 'r2_1_full'] as const)('%s thrusts straight down center and hits a forward dummy', (state) => {
    const { frames, hitCount } = sampleActiveBlade(state);
    for (const { frame, direction, mid } of frames) {
      expect(Math.abs(direction[0]), `${state} F${frame} lateral direction`).toBeLessThan(0.15);
      expect(Math.abs(direction[1]), `${state} F${frame} vertical direction`).toBeLessThan(0.15);
      expect(direction[2], `${state} F${frame} forward direction`).toBeGreaterThan(0.96);
      expect(Math.abs(mid[0])).toBeLessThan(0.1);
      expect(mid[1]).toBeGreaterThan(0.9);
      expect(mid[1]).toBeLessThan(1.4);
    }
    expect(hitCount).toBe(1);
  });

  it('raises the blade from below the waist to overhead with R2-2', () => {
    const { frames, hitCount } = sampleActiveBlade('r2_2');
    expect(frames[0]!.tip[1]).toBeLessThan(0.8);
    expect(frames.at(-1)!.tip[1]).toBeGreaterThan(2.5);
    for (let index = 1; index < frames.length; index++) {
      expect(frames[index]!.tip[1]).toBeGreaterThan(frames[index - 1]!.tip[1]);
    }
    expect(hitCount).toBe(1);
  });

  it('drops the blade from overhead to ground level with R2-3', () => {
    const { frames, hitCount } = sampleActiveBlade('r2_3');
    expect(frames[0]!.tip[1]).toBeGreaterThan(2.5);
    expect(frames.at(-1)!.tip[1]).toBeCloseTo(0, 1);
    for (let index = 1; index < frames.length; index++) {
      expect(frames[index]!.tip[1]).toBeLessThan(frames[index - 1]!.tip[1]);
    }
    expect(hitCount).toBe(1);
  });

  it.each(['r1_1', 'r1_2', 'r1_3', 'r2_charge', 'r2_1_tap', 'r2_1_full', 'r2_2', 'r2_3'] as const)(
    '%s keeps the off-hand on the hilt at all 21 phases',
    (state) => {
      for (let i = 0; i <= 20; i++) {
        const phase = i / 20;
        const { leftHandIkClamped, leftHandIkErrorM } = evaluateSkeletonWorldPoses(sampleActionClip(state, phase), {
          rootPos: [1.5, 0, -3.2],
          rootYawRad: 0.75,
          applyLeftHandIk: true,
        });
        expect(leftHandIkClamped, `${state} @ ${phase}`).toBe(false);
        expect(leftHandIkErrorM, `${state} @ ${phase}`).toBeLessThan(0.002);
      }
    },
  );
});
