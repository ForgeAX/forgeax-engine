import { definePackageId } from '@forgeax/engine-pack/source';
import type {
  PhysicsBodyDynamics,
  PhysicsSensorOverlap,
  PhysicsSensorOverlaps,
  PhysicsWorld,
} from '@forgeax/engine-physics';
import { err, ok } from '@forgeax/engine-types';
import { describe, expect, it, vi } from 'vitest';
import {
  sphericalCapVolumeM3,
  stepWaterBuoyancy,
  WATER_BUOYANCY_DEFAULTS,
  WaterBuoyancyCoefficientCache,
  type WaterBuoyancyFailure,
  type WaterBuoyancySettings,
  type WaterPontoon,
} from '../buoyancy.js';
import type { Vec3, WaterBodySourceAsset } from '../contracts.js';
import { buildWaterPackOutputs } from '../pack-cook.js';
import { WaterSystem } from '../system.js';

const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] as const;
const source = (heightM = 0, type: 'lake' | 'river' = 'lake'): WaterBodySourceAsset => ({
  kind: 'water-body',
  type,
  baseHeightM: heightM,
  maxWaveHeightM: 0,
  overlapPriority: 0,
  shapeDilationM: 0,
  surfaceMaterialGuid: '00000000-0000-7000-8000-000000000001',
  flags: { affectsWaterInfo: false, affectsWaterMesh: false, affectsLandscape: false },
  collision: {
    type: type === 'river' ? 'river-prism' : 'polygon',
    enabled: true,
    ...(type === 'lake' ? { channelDepthM: 20 } : {}),
  },
  spline: {
    closed: type === 'lake',
    points: (type === 'river'
      ? [
          [-20, 0],
          [20, 0],
        ]
      : [
          [-20, -20],
          [20, -20],
          [20, 20],
          [-20, 20],
        ]
    ).map(([x, z]: readonly number[], inputKey) => ({
      inputKey,
      positionM: [x as number, heightM, z as number] as const,
      arriveTangentM: [type === 'river' ? 40 : 0, 0, 0] as const,
      leaveTangentM: [type === 'river' ? 40 : 0, 0, 0] as const,
      up: [0, 1, 0] as const,
      rollAngle: 0,
      angleUnit: 'degrees' as const,
      widthM: 20,
      depthM: 20,
      velocityMPerSec: 4,
      audioIntensity: 0,
    })),
  },
  queryFootprint: [
    [-20, -20],
    [20, -20],
    [20, 20],
    [-20, 20],
  ],
});
const pontoon = (centerM: Vec3 = [0, 0, 0], index = 0): WaterPontoon => ({
  id: `p${index}`,
  centerM,
  coefficientPositionM: centerM,
  anchor: 'socket',
  radiusM: 1,
  enabled: true,
});
const overlap = (entity: number): PhysicsSensorOverlap => ({
  entity,
  colliderId: `collider:${entity}`,
  generation: entity,
  bodyGeneration: entity,
  collisionGroups: 0xffff_ffff,
});
const dynamics: PhysicsBodyDynamics = {
  entity: 1,
  generation: 7,
  completedStep: 40,
  nextFixedStep: 41,
  massKg: 10,
  positionM: [0, 0, 0],
  rotation: [0, 0, 0, 1],
  localCenterOfMassM: [0, 0, 0],
  centerOfMassM: [0, 0, 0],
  linearVelocityMps: [0, 0, 0],
  angularVelocityRadps: [0, 0, 0],
  principalInertiaKgM2: [2, 3, 4],
  principalInertiaLocalRotation: [0, 0, 0, 1],
};
async function fixture(
  type: 'lake' | 'river' = 'lake',
  configureSource: (asset: WaterBodySourceAsset) => WaterBodySourceAsset = (asset) => asset,
) {
  const water = new WaterSystem(() => undefined);
  let mountVersion = 0;
  const mount = async (guid: string, heightM = 0) => {
    const output = (
      await buildWaterPackOutputs(
        { body: configureSource(source(heightM, type)) },
        {
          packageId: definePackageId('019a0000-0000-7000-8000-000000000399'),
        },
      )
    ).unwrap().body;
    if (output?.kind !== 'water-body') throw new Error('Missing cooked Water Body fixture');
    return water.mountBody(guid, String(++mountVersion), output).unwrap();
  };
  await mount('body/low');
  const snapshot = (guid: string) => {
    const value = water.snapshot(guid);
    if (!value) throw new Error(`Missing cooked Water snapshot ${guid}`);
    return value;
  };
  const applyBodyForceAtPoint = vi.fn<NonNullable<PhysicsWorld['applyBodyForceAtPoint']>>(() =>
    ok(undefined),
  );
  const applyBodyTorque = vi.fn<NonNullable<PhysicsWorld['applyBodyTorque']>>(() => ok(undefined));
  const wakeBody = vi.fn<NonNullable<PhysicsWorld['wakeBody']>>(() => ok(undefined));
  const physics: PhysicsWorld = { dispose() {}, applyBodyForceAtPoint, applyBodyTorque, wakeBody };
  const overlaps: PhysicsSensorOverlaps = {
    rootEntity: 1,
    rootGeneration: 7,
    completedStep: 40,
    current: [overlap(2)],
    entered: [],
    exited: [],
    stale: [],
  };
  const settings: WaterBuoyancySettings = { ...WATER_BUOYANCY_DEFAULTS, applyRiverForces: false };
  const input: Parameters<typeof stepWaterBuoyancy>[0] = {
    physics,
    water,
    dynamics,
    overlaps,
    coefficientCache: new WaterBuoyancyCoefficientCache(),
    settings,
    pontoons: [pontoon()],
    fixedDeltaSeconds: 1 / 60,
    fixedTimeSeconds: 3.25,
    resolveBody: (candidate) =>
      candidate.entity === 2
        ? ok(snapshot('body/low'))
        : candidate.entity === 3
          ? ok(snapshot('body/high'))
          : err<WaterBuoyancyFailure>({
              code: 'buoyancy-candidate-rejected',
              expected: 'a Water collider',
              hint: 'use current Water collision',
              detail: { kind: 'candidate', reason: 'water-publication', overlap: candidate },
            }),
  };
  return {
    water,
    mount,
    snapshot,
    input,
    applyBodyForceAtPoint,
    applyBodyTorque,
    wakeBody,
    step: (change: Partial<typeof input> = {}) =>
      stepWaterBuoyancy({ ...input, ...change }).unwrap(),
  };
}

describe('synchronous buoyancy owner', () => {
  it('captures the water-plane circle and point-relative velocity before integration', async () => {
    const f = await fixture();
    const centerM: [number, number, number] = [2, 0.6, 0];
    const step = f.step({
      dynamics: {
        ...dynamics,
        linearVelocityMps: [3, 0, 0],
        angularVelocityRadps: [1, 2, 3],
      },
      pontoons: [pontoon(centerM)],
    });
    expect(step.splashWakeEvents).toMatchObject([
      {
        rootEntity: 1,
        rootGeneration: 7,
        sourcePhysicsStep: 41,
        queryTimeSeconds: 3.25,
        fixedDeltaSeconds: 1 / 60,
        positionM: [2, 0.6, 0],
        contact: {
          kind: 'water-plane-intersection',
          positionM: [2, 0, 0],
          radiusM: 0.8,
          relativeVelocityMps: [3, 6, -8],
        },
      },
    ]);
    centerM[0] = 99;
    expect(step.splashWakeEvents[0]?.positionM).toEqual([2, 0.6, 0]);
    expect(Object.isFrozen(step.splashWakeEvents[0])).toBe(true);
  });

  it.each([
    { centerY: 1, reason: 'tangent' },
    { centerY: -1, reason: 'tangent' },
    { centerY: -2, reason: 'submerged' },
    { centerY: 3, reason: 'exited' },
  ])('does not publish a foam contact for $reason at center Y $centerY', async ({
    centerY,
    reason,
  }) => {
    const f = await fixture();
    const previousWaterState = {
      inWater: true,
      bodyGuid: 'body/low',
      bodyGeneration: f.snapshot('body/low').sceneGeneration,
    };
    const step = f.step({
      dynamics: { ...dynamics, linearVelocityMps: [0.2, 0, 0] },
      pontoons: [{ ...pontoon([0, centerY, 0]), previousWaterState }],
    });
    expect(step.splashWakeEvents).toMatchObject([{ contact: { kind: 'none', reason } }]);
  });

  it('captures water-relative flow and keeps a dry pontoon without a prior wet sample silent', async () => {
    const f = await fixture('river');
    expect(f.step().splashWakeEvents).toMatchObject([
      { contact: { kind: 'water-plane-intersection', relativeVelocityMps: [-4, 0, 0] } },
    ]);
    expect(f.step({ pontoons: [pontoon([0, 3, 0])] }).splashWakeEvents).toEqual([]);
  });

  it('freezes wet edges from each input prior state, including reused input and exits', async () => {
    const f = await fixture();
    const dryInput = { ...pontoon(), previousWaterState: { inWater: false } };
    const first = f.step({ pontoons: [dryInput] });
    expect(first.splashWakeEvents).toMatchObject([
      { phase: 'entered', sourcePhysicsStep: 41, bodyGuid: 'body/low', positionM: [0, 0, 0] },
    ]);
    expect(f.step({ pontoons: [dryInput] }).splashWakeEvents).toEqual(first.splashWakeEvents);
    const previousWaterState = {
      inWater: true,
      bodyGuid: 'body/low',
      bodyGeneration: f.snapshot('body/low').sceneGeneration,
    };
    expect(
      f.step({ pontoons: [{ ...pontoon(), previousWaterState }] }).splashWakeEvents,
    ).toMatchObject([{ phase: 'wake' }]);
    expect(
      f.step({ pontoons: [{ ...pontoon([0, 3, 0]), previousWaterState }] }).splashWakeEvents,
    ).toMatchObject([{ phase: 'exited', bodyGuid: 'body/low', positionM: [0, 3, 0] }]);
    expect(
      f.step({ pontoons: [{ ...pontoon([0, 3, 0]), enabled: false, previousWaterState }] })
        .splashWakeEvents,
    ).toEqual([]);
  });

  it('caches coefficient solve by enabled-mask without recomputing animated sockets', async () => {
    const f = await fixture();
    const coefficientCache = new WaterBuoyancyCoefficientCache();
    const original = [pontoon([-1, 0, 0], 0), pontoon([1, 0, 0], 1)];
    const solved = coefficientCache.resolve(original, [0, 0, 0], false);
    const animated = original.map((value, index) => ({
      ...value,
      centerM: [index + 5, 0, 0] as Vec3,
      coefficientPositionM: [index + 5, 0, 0] as Vec3,
    }));
    const result = f.step({ pontoons: animated, coefficientCache });
    expect(result.coefficientCache).toEqual({ enabledMask: 3, hit: true });
    expect(result.coefficientSolve).toEqual(solved.result.unwrap());
    expect(result.pontoons.map((value) => value.coefficient)).toEqual([0.5, 0.5]);
  });

  it('keeps all-disabled participants inactive without queries or native requests', async () => {
    const f = await fixture('river');
    const query = vi.spyOn(f.water, 'queryBody');
    const step = f.step({
      pontoons: [{ ...pontoon(), enabled: false }],
      settings: { ...f.input.settings, applyRiverForces: true, applyDrag: true },
    });
    expect(step.coefficientSolve).toMatchObject({
      sourceSuccess: false,
      sourceStatus: 'not-invoked',
      branch: 'inactive',
    });
    expect(step.coefficientCache).toEqual({ enabledMask: 0, hit: false });
    expect(query).not.toHaveBeenCalled();
    expect(f.applyBodyForceAtPoint).not.toHaveBeenCalled();
    expect(f.applyBodyTorque).not.toHaveBeenCalled();
  });
  it('reuses each enabled-mask solve after native COM changes and toggling away and back', async () => {
    const f = await fixture();
    const pontoons = [pontoon([-2, 0, 0]), pontoon([4, 0, 0], 1)];
    const first = f.step({ pontoons });
    const moved = { ...dynamics, localCenterOfMassM: [1, 0, 0] as Vec3 };
    const second = f.step({ pontoons, dynamics: moved });
    expect(second.pontoons.map((p) => p.coefficient)).toEqual(
      first.pontoons.map((p) => p.coefficient),
    );
    expect(
      f
        .step({
          pontoons: [
            pontoons[0] as WaterPontoon,
            { ...(pontoons[1] as WaterPontoon), enabled: false },
          ],
          dynamics: moved,
        })
        .pontoons.map((p) => p.coefficient),
    ).toEqual([1, 0]);
    const restored = f.step({ pontoons, dynamics: moved });
    expect(restored.pontoons.map((p) => p.coefficient)).toEqual(
      first.pontoons.map((p) => p.coefficient),
    );
    expect(restored.coefficientSolve.centerOfMassM).toEqual([0, 0, 0]);
  });

  it('queries a sloped River with the key sampled at the pontoon center', async () => {
    const f = await fixture('river', (asset) => ({
      ...asset,
      spline: {
        ...asset.spline,
        points: asset.spline.points.map((p, i) => ({
          ...p,
          interpolationMode: 'linear',
          positionM: i === 0 ? [0, 0, 0] : [10, 5, 0],
        })),
      },
    }));
    const trace = f.step({ pontoons: [pontoon([5, 2.5, 0])] }).pontoons[0];
    expect(trace?.candidateRoster[0]).toMatchObject({
      result: { ok: true, value: { splineKey: 0.5 } },
    });
    expect(trace?.waterYM).toBeCloseTo(2.5, 8);
  });
  it.each([
    0,
    -1,
    Number.NaN,
    Number.POSITIVE_INFINITY,
  ])('rejects native mass %s before queries or force admission', async (massKg) => {
    const f = await fixture();
    expect(stepWaterBuoyancy({ ...f.input, dynamics: { ...dynamics, massKg } })).toMatchObject({
      ok: false,
      error: { code: 'buoyancy-config-invalid', detail: { reason: 'invalid-root-mass', massKg } },
    });
    expect(f.applyBodyForceAtPoint).not.toHaveBeenCalled();
    expect(f.applyBodyTorque).not.toHaveBeenCalled();
  });

  it.each([
    39, 41,
  ])('rejects a roster from completed step %i against dynamics step 40', async (completedStep) => {
    const f = await fixture();
    expect(
      stepWaterBuoyancy({ ...f.input, overlaps: { ...f.input.overlaps, completedStep } }),
    ).toMatchObject({
      ok: false,
      error: {
        code: 'buoyancy-config-invalid',
        detail: {
          reason: 'overlap-step-mismatch',
          dynamicsCompletedStep: 40,
          overlapCompletedStep: completedStep,
        },
      },
    });
    expect(f.applyBodyForceAtPoint).not.toHaveBeenCalled();
    expect(f.applyBodyTorque).not.toHaveBeenCalled();
  });

  it.each([
    4, 8, 16, 32,
  ])('preserves flat-water hull support capacity for %i calibrated weighted points', async (count) => {
    const f = await fixture();
    const supports = Array.from({ length: count }, (_, index) => ({
      ...pontoon(
        [-6 + (Math.floor(index / 2) * 12) / (count / 2 - 1), -0.9, index % 2 === 0 ? -1.6 : 1.6],
        index,
      ),
      radiusM: 1.5,
    }));
    const result = f.step({
      pontoons: supports,
      dynamics: { ...dynamics, massKg: 13066.65 },
      settings: { ...f.input.settings, buoyancyCoefficientNPerM3: 9810, maxBuoyantForceN: 300000 },
    });
    expect(result.coefficientSolve.diagnostics).toEqual([]);
    expect(result.pontoons.reduce((sum, trace) => sum + trace.coefficient, 0)).toBeCloseTo(1, 10);
    const force = result.pontoons.reduce((sum, trace) => sum + trace.buoyancyForceN[1], 0);
    expect(force).toBeCloseTo(sphericalCapVolumeM3(1.5, 2.4) * 9810, 6);
    expect(force / (13066.65 * 9.81)).toBeGreaterThan(0.9);
    expect(force / (13066.65 * 9.81)).toBeLessThan(1.1);
  });

  it.each([
    1, 4, 16,
  ])('computes complete numerical traces and native requests for %i supports', async (count) => {
    const f = await fixture();
    const positions: Vec3[] =
      count === 1
        ? [[0, 0, 0]]
        : (count === 4 ? [-1, 1] : [-3, -1, 1, 3]).flatMap((x) =>
            (count === 4 ? [-1, 1] : [-3, -1, 1, 3]).map((z) => [x, 0, z] as Vec3),
          );
    const step = f.step({ pontoons: positions.map(pontoon) });
    expect(step.pontoons).toHaveLength(count);
    expect(step.coefficientSolve.diagnostics).toEqual([]);
    for (const trace of step.pontoons) {
      expect(trace).toMatchObject({
        physicsStep: 41,
        completedOverlapStep: 40,
        fixedTimeSeconds: 3.25,
        selectedBodyGuid: 'body/low',
        waterYM: 0,
        immersionM: 1,
        coefficient: 1 / count,
        sprungMassKg: 10 / count,
        rampCoefficientNPerM3: 1000,
        inWater: true,
        result: { ok: true },
      });
      expect(trace.queryPointM).toEqual([trace.centerM[0], -2, trace.centerM[2]]);
      expect(trace.volumeM3).toBeCloseTo((2 * Math.PI) / 3, 12);
      expect(trace.buoyancyForceN[1]).toBeCloseTo((2000 * Math.PI) / 3 / count, 10);
      expect(trace.applicationPointM).toEqual(trace.centerM);
    }
    expect(step.forceEvents).toHaveLength(count);
    expect(f.applyBodyForceAtPoint).toHaveBeenCalledTimes(count);
    expect(step.pontoons.reduce((sum, p) => sum + p.buoyancyForceN[1], 0)).toBeCloseTo(
      (2000 * Math.PI) / 3,
      10,
    );
  });

  it('caps each damped ramp force before multiplying the sprung fraction and applies at the sphere center', async () => {
    const f = await fixture();
    const points: Vec3[] = [
      [-1, 0, -1],
      [1, 0, -1],
      [-1, 0, 1],
      [1, 0, 1],
    ];
    const settings = {
      ...f.input.settings,
      rampMinSpeedMps: 0,
      rampMaxSpeedMps: 20,
      rampMax: 3,
      dampingNPerMps: 10,
      dampingNPerMpsSquared: 2,
      maxBuoyantForceN: 400,
    };
    const step = f.step({
      settings,
      pontoons: points.map(pontoon),
      dynamics: { ...dynamics, linearVelocityMps: [10, 3, 0] },
    });
    for (const trace of step.pontoons) {
      expect(trace.rampCoefficientNPerM3).toBe(2000);
      expect(trace.dampingN).toBe(-48);
      expect(trace.preCapForceN).toBeCloseTo((4000 * Math.PI) / 3 - 48, 9);
      expect(trace.postCapForceN).toBe(400);
      expect(trace.buoyancyForceN).toEqual([0, 100, 0]);
      [-trace.centerM[2] * 100, 0, trace.centerM[0] * 100].forEach((value, axis) => {
        expect(trace.torqueNm[axis]).toBeCloseTo(value, 10);
      });
    }
    const down = f.step({ settings, dynamics: { ...dynamics, linearVelocityMps: [0, -3, 0] } })
      .pontoons[0];
    expect(down?.dampingN).toBeCloseTo(0, 10);
    expect(down?.postCapForceN).toBe(400);
    const up = f.step({ settings, dynamics: { ...dynamics, linearVelocityMps: [0, 100, 0] } })
      .pontoons[0];
    expect(up?.postCapForceN).toBe(0);
    expect(sphericalCapVolumeM3(1, -2)).toBe(0);
    expect(sphericalCapVolumeM3(1, 8)).toBeCloseTo((4 * Math.PI) / 3, 12);
  });

  it('selects maximum query immersion in roster order, retaining rejected and stale candidates', async () => {
    const f = await fixture();
    await f.mount('body/high', 1);
    const high = overlap(3),
      nonWater = overlap(4),
      stale = overlap(5);
    const overlaps = { ...f.input.overlaps, current: [nonWater, overlap(2), high], stale: [stale] };
    const trace = f.step({ overlaps }).pontoons[0];
    expect(trace?.selectedBodyGuid).toBe('body/high');
    expect(trace?.candidateRoster.map((c) => c.isInWater)).toEqual([false, true, true, false]);
    expect(trace?.candidateRoster[3]).toMatchObject({
      result: { ok: false, error: { code: 'buoyancy-candidate-rejected' } },
    });
    await f.mount('body/high', 0);
    expect(
      f.step({ overlaps: { ...overlaps, current: [high, overlap(2)] } }).pontoons[0]
        ?.selectedBodyGuid,
    ).toBe('body/high');
    expect(f.step({ overlaps: { ...overlaps, current: [], stale: [] } }).pontoons[0]).toMatchObject(
      { inWater: false, buoyancyForceN: [0, 0, 0] },
    );
  });

  it('honors query exclusion and disabled pontoons without substituting nearest Water', async () => {
    const f = await fixture();
    f.water
      .setExclusionVolumes('body/low', [
        { entity: 9, centerM: [0, -1, 0], halfExtentsM: [2, 4, 2], worldMatrixM: identity },
      ])
      .unwrap();
    const excluded = f.step().pontoons[0];
    expect(excluded?.candidateRoster[0]).toMatchObject({
      isInWater: false,
      result: { ok: true, value: { excluded: true } },
    });
    expect(excluded?.buoyancyForceN).toEqual([0, 0, 0]);
    const enabled = pontoon([1, 0, 0]),
      disabled = { ...pontoon([-1, 0, 0], 1), enabled: false };
    const step = f.step({
      pontoons: [enabled, disabled],
      coefficientCache: new WaterBuoyancyCoefficientCache(),
    });
    expect(step.pontoons[1]).toMatchObject({
      coefficient: 0,
      inWater: false,
      buoyancyForceN: [0, 0, 0],
    });
  });

  it('uses only the velocity pontoon for River acceleration and actual mass/inertia for drag', async () => {
    const f = await fixture('river');
    const settings = {
      ...f.input.settings,
      applyRiverForces: true,
      riverShoreFactor: 0,
      riverVelocityStrength: 0.5,
      maxRiverAccelerationMps2: 3,
      applyDrag: true,
      linearDragCoefficient: 20,
      quadraticDragCoefficient: 0.01,
      angularDragPerSecond: 2,
    };
    const step = f.step({
      settings,
      dynamics: { ...dynamics, linearVelocityMps: [2, 5, 0], angularVelocityRadps: [1, 2, 3] },
    });
    expect(step.riverAccelerationMps2).toEqual([3, 0, 0]);
    expect(step.dragAccelerationMps2[0]).toBeCloseTo(-1.445184, 9);
    expect(step.dragAccelerationMps2[1]).toBeCloseTo(0, 10);
    expect(step.angularAccelerationRadps2).toEqual([-2, -4, -6]);
    expect(step.angularDragTorqueNm).toEqual([-4, -12, -24]);
    expect(f.applyBodyForceAtPoint.mock.calls.at(-1)?.[0]).toMatchObject({
      forceN: [expect.closeTo(15.54816, 7), 0, 0],
      pointM: dynamics.centerOfMassM,
    });
    const stopped = f.step({ settings, dynamics: { ...dynamics, linearVelocityMps: [5, 0, 0] } });
    expect(stopped.riverAccelerationMps2).toEqual([0, 0, 0]);
    for (const velocityPontoonIndex of [9, 0.5]) {
      expect(
        stepWaterBuoyancy({ ...f.input, settings: { ...settings, velocityPontoonIndex } }),
      ).toMatchObject({
        ok: false,
        error: {
          code: 'buoyancy-config-invalid',
          detail: { kind: 'settings', reason: 'velocity-pontoon-index', velocityPontoonIndex },
        },
      });
    }
  });

  it('retains successful singular-axis diagnostics in the completed numerical trace', async () => {
    const f = await fixture();
    const step = f.step({
      pontoons: Array.from({ length: 3 }, (_, i) => ({
        ...pontoon([i, 0, 0], i),
        coefficientPositionM: [0.0001, 0, 0],
      })),
    });
    expect(step.coefficientSolve.diagnostics).toEqual([
      { code: 'sprung-axis-singular', axis: 'x', determinantM2: 0, thresholdM2: 1e-14 },
    ]);
    expect(step.pontoons.map((p) => p.coefficient)).toEqual(
      Array(3).fill(Math.fround(1 / 3 - 0.0001)),
    );
  });

  it('does not select a zero-immersion River candidate or apply River acceleration', async () => {
    const f = await fixture('river');
    const step = f.step({
      pontoons: [pontoon([0, 2, 0])],
      settings: { ...f.input.settings, applyRiverForces: true },
    });
    expect(step.pontoons[0]).toMatchObject({
      candidateRoster: [{ isInWater: false, result: { ok: true, value: { immersionM: 0 } } }],
      inWater: false,
      buoyancyForceN: [0, 0, 0],
    });
    expect(step.pontoons[0]?.selectedBodyGuid).toBeUndefined();
    expect(step.riverAccelerationMps2).toEqual([0, 0, 0]);
  });

  it('clamps large-dt linear, vertical, and angular drag below momentum ceiling without velocity sign reversal', async () => {
    const f = await fixture();
    const dt = 0.1;
    const massKg = 5;
    const inertia: Vec3 = [1.5, 2.0, 2.5];
    const strongDragSettings: WaterBuoyancySettings = {
      ...f.input.settings,
      applyRiverForces: false,
      applyDrag: true,
      linearDragCoefficient: 800,
      quadraticDragCoefficient: 60,
      maxDragSpeedMps: 50,
      angularDragPerSecond: 120,
      dampingNPerMps: 3000,
      dampingNPerMpsSquared: 500,
      buoyancyCoefficientNPerM3: 9810,
      maxBuoyantForceN: 50000,
    };

    // Slightly non-unit f32-drifted quaternion must still preserve orthogonal inertia torque without angular overshoot.
    let linearVel: Vec3 = [12, 3.5, -8];
    let angularVel: Vec3 = [6, -4.5, 5];
    let prevHorizontalAndRotKE =
      0.5 * massKg * (linearVel[0] ** 2 + linearVel[2] ** 2) +
      0.5 *
        (inertia[0] * angularVel[0] ** 2 +
          inertia[1] * angularVel[1] ** 2 +
          inertia[2] * angularVel[2] ** 2);

    for (let stepIdx = 0; stepIdx < 12; stepIdx++) {
      const completedStep = 40 + stepIdx;
      const step = f.step({
        fixedDeltaSeconds: dt,
        settings: strongDragSettings,
        overlaps: { ...f.input.overlaps, completedStep },
        dynamics: {
          ...dynamics,
          completedStep,
          nextFixedStep: completedStep + 1,
          massKg,
          rotation: [0, 0, 0, 1.0002],
          principalInertiaKgM2: inertia,
          linearVelocityMps: linearVel,
          angularVelocityRadps: angularVel,
        },
      });

      const trace = step.pontoons[0];
      expect(trace).toBeDefined();
      if (linearVel[1] > 0) {
        expect(Math.abs((trace?.dampingN ?? 0) * dt)).toBeLessThanOrEqual(massKg * linearVel[1]);
      }

      const nextVx = linearVel[0] + step.dragAccelerationMps2[0] * dt;
      const nextVz = linearVel[2] + step.dragAccelerationMps2[2] * dt;
      // Also verify float32-quantized Rapier WASM integration never flips sign.
      const f32DragForceX = Math.fround(step.dragAccelerationMps2[0] * massKg);
      const f32NextVx = Math.fround(
        Math.fround(linearVel[0]) +
          Math.fround(Math.fround(f32DragForceX * Math.fround(1 / massKg)) * Math.fround(dt)),
      );
      expect(Math.sign(nextVx === 0 ? 0 : nextVx)).not.toBe(-Math.sign(linearVel[0]));
      expect(Math.sign(nextVz === 0 ? 0 : nextVz)).not.toBe(-Math.sign(linearVel[2]));
      expect(Math.sign(f32NextVx === 0 ? 0 : f32NextVx)).not.toBe(-Math.sign(linearVel[0]));

      const nextWx = angularVel[0] + (step.angularDragTorqueNm[0] / inertia[0]) * dt;
      const nextWy = angularVel[1] + (step.angularDragTorqueNm[1] / inertia[1]) * dt;
      const nextWz = angularVel[2] + (step.angularDragTorqueNm[2] / inertia[2]) * dt;
      expect(Math.sign(nextWx === 0 ? 0 : nextWx)).not.toBe(-Math.sign(angularVel[0]));
      expect(Math.sign(nextWy === 0 ? 0 : nextWy)).not.toBe(-Math.sign(angularVel[1]));
      expect(Math.sign(nextWz === 0 ? 0 : nextWz)).not.toBe(-Math.sign(angularVel[2]));

      const nextKE =
        0.5 * massKg * (nextVx ** 2 + nextVz ** 2) +
        0.5 * (inertia[0] * nextWx ** 2 + inertia[1] * nextWy ** 2 + inertia[2] * nextWz ** 2);
      expect(nextKE).toBeLessThanOrEqual(prevHorizontalAndRotKE);
      prevHorizontalAndRotKE = nextKE;
      linearVel = [
        nextVx,
        Math.max(0, linearVel[1] + ((trace?.dampingN ?? 0) / massKg) * dt),
        nextVz,
      ];
      angularVel = [nextWx, nextWy, nextWz];
    }
    expect(prevHorizontalAndRotKE).toBeLessThan(1e-6);
  });

  it('rejects non-finite kinematics, infinite pontoon radius, and non-positive dt before applying forces', async () => {
    const f = await fixture();
    for (const badInput of [
      { fixedDeltaSeconds: 0 },
      { fixedDeltaSeconds: -1 / 60 },
      { fixedDeltaSeconds: Number.NaN },
      { dynamics: { ...dynamics, linearVelocityMps: [Number.NaN, 0, 0] as const } },
      {
        dynamics: { ...dynamics, angularVelocityRadps: [0, Number.POSITIVE_INFINITY, 0] as const },
      },
      { dynamics: { ...dynamics, principalInertiaKgM2: [-1, 2, 3] as const } },
      { dynamics: { ...dynamics, rotation: [0, 0, 0, 0] as const } },
      { pontoons: [{ ...pontoon(), radiusM: Number.POSITIVE_INFINITY }] },
    ]) {
      const result = stepWaterBuoyancy({ ...f.input, ...badInput });
      expect(result.ok).toBe(false);
    }
    expect(f.applyBodyForceAtPoint).not.toHaveBeenCalled();
    expect(f.applyBodyTorque).not.toHaveBeenCalled();
  });

  it('keeps sleeping calm-water bodies asleep with zero force calls and wakes on surface or flow excitation', async () => {
    const f = await fixture('lake', (asset) => ({
      ...asset,
      spline: {
        ...asset.spline,
        points: asset.spline.points.map((point) => ({ ...point, velocityMPerSec: 0 })),
      },
    }));
    const calmPrior = {
      inWater: true,
      bodyGuid: 'body/low',
      bodyGeneration: f.snapshot('body/low').sceneGeneration,
      waterYM: 0,
      waterVelocityMps: [0, 0, 0] as const,
    };
    const calmSleeping = f.step({
      isSleeping: true,
      pontoons: [{ ...pontoon([0, 0, 0]), previousWaterState: calmPrior }],
    });
    expect(calmSleeping.sleeping).toBe(true);
    expect(calmSleeping.forceEvents).toEqual([]);
    expect(f.applyBodyForceAtPoint).not.toHaveBeenCalled();
    expect(f.applyBodyTorque).not.toHaveBeenCalled();
    expect(f.wakeBody).not.toHaveBeenCalled();

    // Carving out water beneath a sleeping floating pontoon (0 N buoyant force) explicitly calls wakeBody.
    f.water
      .setExclusionVolumes('body/low', [
        {
          entity: 99,
          centerM: [0, 0, 0],
          halfExtentsM: [5, 5, 5],
          worldMatrixM: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
        },
      ])
      .unwrap();
    const drained = f.step({
      isSleeping: true,
      pontoons: [
        {
          ...pontoon([0, 0, 0]),
          previousWaterState: {
            ...calmPrior,
            bodyGeneration: f.snapshot('body/low').sceneGeneration,
          },
        },
      ],
    });
    expect(drained.sleeping).toBe(false);
    expect(drained.forceEvents).toEqual([]);
    expect(f.applyBodyForceAtPoint).not.toHaveBeenCalled();
    expect(f.wakeBody).toHaveBeenCalledWith(dynamics.entity);
    f.water.setExclusionVolumes('body/low', []).unwrap();

    // Raising the water surface by 0.05 m (> 2 mm deadband) immediately wakes and applies buoyant force.
    await f.mount('body/low', 0.05);
    const shiftedPrior = {
      ...calmPrior,
      bodyGeneration: f.snapshot('body/low').sceneGeneration,
      waterYM: 0,
    };
    const woken = f.step({
      isSleeping: true,
      pontoons: [{ ...pontoon([0, 0, 0]), previousWaterState: shiftedPrior }],
    });
    expect(woken.sleeping).toBe(false);
    expect(woken.forceEvents).toHaveLength(1);
    expect(f.applyBodyForceAtPoint).toHaveBeenCalledWith(expect.objectContaining({ wakeUp: true }));

    // Introducing river flow speed (> 0.02 m/s deadband) at unchanged waterYM=0 also immediately wakes.
    const river = await fixture('river');
    const flowWoken = river.step({
      isSleeping: true,
      pontoons: [
        {
          ...pontoon([0, 0, 0]),
          previousWaterState: {
            inWater: true,
            bodyGuid: 'body/low',
            bodyGeneration: river.snapshot('body/low').sceneGeneration,
            waterYM: 0,
            waterVelocityMps: [0, 0, 0] as const,
          },
        },
      ],
    });
    expect(flowWoken.sleeping).toBe(false);
    expect(river.applyBodyForceAtPoint).toHaveBeenCalledWith(
      expect.objectContaining({ wakeUp: true }),
    );
  });
});
