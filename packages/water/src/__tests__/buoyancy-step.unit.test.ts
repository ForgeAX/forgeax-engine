import { definePackageId } from '@forgeax/engine-pack/source';
import type { WaterBodySource } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import {
  createSphericalPontoon,
  sphericalCapVolumeM3,
  stepWaterBuoyancy,
  WATER_BUOYANCY_DEFAULTS,
  WaterBuoyancyCoefficientCache,
  type WaterBuoyancyRigidBodyState,
  type WaterBuoyancySettings,
  type WaterPontoon,
} from '../buoyancy.js';
import type { Vec3, WaterBodyAsset, WaterExclusionVolumeSnapshot } from '../contracts.js';
import { buildWaterPackOutputs } from '../pack-cook.js';
import {
  createSolverSafeWaterBodyCandidate,
  type SolverSafeWaterBodyCandidate,
} from '../physics-candidate.js';

const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] as const;

const makeSource = (
  heightM = 0,
  type: 'lake' | 'river' = 'lake',
  overlapPriority = 0,
): WaterBodySource => ({
  kind: 'water-body',
  type,
  baseHeightM: heightM,
  overlapPriority,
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

const makePontoon = (
  centerM: Vec3 = [0, 0, 0],
  index = 0,
  overrides: Partial<Parameters<typeof createSphericalPontoon>[0]> = {},
): WaterPontoon =>
  createSphericalPontoon({
    id: `p${index}`,
    index,
    useCenterSocket: true,
    socketLocalLocationM: centerM,
    socketWorldLocationM: centerM,
    radiusM: 1,
    enabled: true,
    fxEnabled: true,
    ...overrides,
  });

const baseBodyState: WaterBuoyancyRigidBodyState = {
  rootEntity: 1,
  physicsStep: 41,
  massKg: 10,
  positionM: [0, 0, 0],
  rotation: [0, 0, 0, 1],
  worldCenterOfMassM: [0, 0, 0],
  localCenterOfMassM: [0, 0, 0],
  linearVelocityMps: [0, 0, 0],
  angularVelocityRadps: [0, 0, 0],
  principalInertiaKgM2: [2, 3, 4],
  principalInertiaLocalRotation: [0, 0, 0, 1],
};

async function cookCandidate(
  guid: string,
  waterBodyIndex: number,
  source: WaterBodySource,
  exclusionVolumes: readonly WaterExclusionVolumeSnapshot[] = [],
): Promise<SolverSafeWaterBodyCandidate> {
  const cooked = (
    await buildWaterPackOutputs(
      { body: source },
      { packageId: definePackageId('019a0000-0000-7000-8000-000000000399') },
    )
  ).unwrap().body as WaterBodyAsset;

  return createSolverSafeWaterBodyCandidate({
    waterBodyIndex,
    snapshot: {
      guid,
      sceneGeneration: 1,
      worldMatrixM: IDENTITY,
      asset: cooked,
      registered: true,
      exclusionVolumes,
      dependencies: [],
    },
  });
}

describe(' stepWaterBuoyancy pure synchronous solver', () => {
  it('captures the water-plane intersection circle, point-relative velocity, and enter/exit splash events', async () => {
    const lake = await cookCandidate('body/low', 1, makeSource(0, 'lake'));
    const centerM: [number, number, number] = [2, 0.6, 0];

    const entered = stepWaterBuoyancy({
      deltaSeconds: 1 / 60,
      waveReferenceTimeSeconds: 3.25,
      body: {
        ...baseBodyState,
        linearVelocityMps: [3, 0, 0],
        angularVelocityRadps: [1, 2, 3],
      },
      pontoons: [makePontoon(centerM, 0, { previouslyInWater: false })],
      candidates: [lake],
    }).unwrap();

    expect(entered.inWaterBody).toBe(true);
    expect(entered.splashWakeEvents).toMatchObject([
      {
        rootEntity: 1,
        pontoonId: 'p0',
        phase: 'entered',
        sourcePhysicsStep: 41,
        waterBodyGuid: 'body/low',
        contact: {
          kind: 'water-plane-intersection',
          positionM: [2, 0, 0],
          radiusM: 0.8,
          relativeVelocityMps: [3, 6, -8],
        },
      },
    ]);
    centerM[0] = 99;
    expect(entered.pontoons[0]?.centerLocationM).toEqual([2, 0.6, 0]);
    expect(Object.isFrozen(entered.splashWakeEvents[0])).toBe(true);

    // Steady wet frame produces no transition splash event; moving dry produces 'exited'.
    const steadyWet = stepWaterBuoyancy({
      deltaSeconds: 1 / 60,
      waveReferenceTimeSeconds: 3.25,
      body: baseBodyState,
      pontoons: [makePontoon([0, 0, 0], 0, { previouslyInWater: true })],
      candidates: [lake],
    }).unwrap();
    expect(steadyWet.splashWakeEvents).toEqual([]);

    const exited = stepWaterBuoyancy({
      deltaSeconds: 1 / 60,
      waveReferenceTimeSeconds: 3.25,
      body: baseBodyState,
      pontoons: [makePontoon([0, 3, 0], 0, { previouslyInWater: true })],
      candidates: [lake],
    }).unwrap();
    expect(exited.splashWakeEvents).toMatchObject([{ phase: 'exited', pontoonId: 'p0' }]);
  });

  it('captures river water-relative flow and samples sloped rivers at the pontoon center key', async () => {
    const slopedSource = makeSource(0, 'river');
    const slopedRiver = await cookCandidate('river/sloped', 2, {
      ...slopedSource,
      spline: {
        ...slopedSource.spline,
        points: slopedSource.spline.points.map((p, i) => ({
          ...p,
          interpolationMode: 'linear' as const,
          positionM: i === 0 ? ([0, 0, 0] as const) : ([10, 5, 0] as const),
          arriveTangentM: [10, 5, 0] as const,
          leaveTangentM: [10, 5, 0] as const,
        })),
      },
    });

    const step = stepWaterBuoyancy({
      deltaSeconds: 1 / 60,
      waveReferenceTimeSeconds: 1.0,
      body: baseBodyState,
      settings: { applyRiverForces: false },
      pontoons: [makePontoon([5, 2.5, 0])],
      candidates: [slopedRiver],
    }).unwrap();

    const trace = step.pontoons[0];
    expect(trace?.splineInputKey).toBeCloseTo(0.5, 5);
    expect(trace?.waterHeightM).toBeCloseTo(2.5, 5);
    expect(Math.hypot(...(trace?.waterVelocityMps ?? [0, 0, 0]))).toBeCloseTo(4, 3);
  });

  it.each([
    0,
    -1,
    Number.NaN,
    Number.POSITIVE_INFINITY,
  ])('rejects invalid mass %s and non-finite kinematics before force evaluation', async (massKg) => {
    const lake = await cookCandidate('body/low', 1, makeSource(0, 'lake'));
    expect(
      stepWaterBuoyancy({
        deltaSeconds: 1 / 60,
        waveReferenceTimeSeconds: 1.0,
        body: { ...baseBodyState, massKg },
        pontoons: [makePontoon()],
        candidates: [lake],
      }),
    ).toMatchObject({
      ok: false,
      error: { code: 'buoyancy-invalid-input' },
    });
  });

  it.each([
    -1 / 60,
    Number.NaN,
    Number.POSITIVE_INFINITY,
  ])('rejects negative or non-finite deltaSeconds %s', async (dt) => {
    const lake = await cookCandidate('body/low', 1, makeSource(0, 'lake'));
    expect(
      stepWaterBuoyancy({
        deltaSeconds: dt,
        waveReferenceTimeSeconds: 1.0,
        body: baseBodyState,
        pontoons: [makePontoon()],
        candidates: [lake],
      }).ok,
    ).toBe(false);
  });

  it.each([
    4, 8, 16, 32,
  ])('preserves flat-water hull support capacity across %i calibrated weighted pontoons', async (count) => {
    const lake = await cookCandidate('body/low', 1, makeSource(0, 'lake'));
    const supports = Array.from({ length: count }, (_, index) =>
      makePontoon(
        [-6 + (Math.floor(index / 2) * 12) / (count / 2 - 1), -0.9, index % 2 === 0 ? -1.6 : 1.6],
        index,
        { radiusM: 1.5 },
      ),
    );
    const step = stepWaterBuoyancy({
      deltaSeconds: 1 / 60,
      waveReferenceTimeSeconds: 1.0,
      body: { ...baseBodyState, massKg: 13066.65 },
      settings: {
        applyRiverForces: false,
        buoyancyCoefficientNPerM3: 9810,
        maxBuoyantForceN: 300000,
      },
      pontoons: supports,
      candidates: [lake],
    }).unwrap();

    expect(step.coefficients.valid).toBe(true);
    expect(step.pontoons.reduce((sum, t) => sum + t.coefficient, 0)).toBeCloseTo(1, 6);
    const totalForceY = step.pontoons.reduce((sum, t) => sum + t.localForceN[1], 0);
    expect(totalForceY).toBeCloseTo(sphericalCapVolumeM3(1.5, 2.4) * 9810, 3);
  });

  it('caps damped ramp buoyant force before multiplying the sprung fraction and honors priority & exclusions', async () => {
    const lowLake = await cookCandidate('body/low', 1, makeSource(0, 'lake', 0));
    const highLake = await cookCandidate('body/high', 2, makeSource(1, 'lake', 5));

    const points: Vec3[] = [
      [-1, 0, -1],
      [1, 0, -1],
      [-1, 0, 1],
      [1, 0, 1],
    ];
    // Forward direction is -Z, so linearVelocityMps: [0, 3, -10] has forwardSpeed = +10 m/s
    const cappedStep = stepWaterBuoyancy({
      deltaSeconds: 1 / 60,
      waveReferenceTimeSeconds: 1.0,
      body: { ...baseBodyState, linearVelocityMps: [0, 3, -10] },
      settings: {
        applyRiverForces: false,
        rampMinSpeedMps: 0,
        rampMaxSpeedMps: 20,
        rampMax: 3,
        dampingNPerMps: 10,
        dampingNPerMpsSquared: 2,
        maxBuoyantForceN: 400,
      },
      pontoons: points.map((pt, idx) => makePontoon(pt, idx)),
      candidates: [lowLake],
    }).unwrap();

    for (const trace of cappedStep.pontoons) {
      // Capped at 400 N * 0.25 coefficient = 100 N per pontoon
      expect(trace.localForceN).toEqual([0, 100, 0]);
    }
    expect(sphericalCapVolumeM3(1, -2)).toBe(0);
    expect(sphericalCapVolumeM3(1, 8)).toBeCloseTo((4 * Math.PI) / 3, 12);

    // Higher priority & deeper immersion candidate wins
    const multiStep = stepWaterBuoyancy({
      deltaSeconds: 1 / 60,
      waveReferenceTimeSeconds: 1.0,
      body: baseBodyState,
      pontoons: [makePontoon([0, 0, 0], 0), makePontoon([0, 0, 0], 1, { enabled: false })],
      candidates: [lowLake, highLake],
      coefficientCache: new WaterBuoyancyCoefficientCache(),
    }).unwrap();
    expect(multiStep.pontoons[0]?.waterBodyGuid).toBe('body/high');
    expect(multiStep.pontoons[1]?.inWater).toBe(false);
    expect(multiStep.pontoons[1]?.localForceN).toEqual([0, 0, 0]);

    // Exclusion volume suppresses buoyancy on excluded body
    const excludedLake = await cookCandidate('body/excluded', 3, makeSource(0, 'lake'), [
      {
        entity: 9,
        centerM: [0, 0, 0],
        halfExtentsM: [4, 4, 4],
        worldMatrixM: IDENTITY,
      },
    ]);
    const excludedStep = stepWaterBuoyancy({
      deltaSeconds: 1 / 60,
      waveReferenceTimeSeconds: 1.0,
      body: baseBodyState,
      pontoons: [makePontoon([0, 0, 0])],
      candidates: [excludedLake],
    }).unwrap();
    expect(excludedStep.pontoons[0]?.inWater).toBe(false);
    expect(excludedStep.pontoons[0]?.localForceN).toEqual([0, 0, 0]);
  });

  it('applies horizontal drag, angular drag, river push, and defaults downstreamAxisOfRotation to [0, 0, 0]', async () => {
    expect(WATER_BUOYANCY_DEFAULTS.downstreamAxisOfRotation).toEqual([0, 0, 0]);
    const river = await cookCandidate('river/main', 1, makeSource(0, 'river'));

    const zeroAxis = stepWaterBuoyancy({
      deltaSeconds: 1 / 60,
      waveReferenceTimeSeconds: 1.0,
      body: baseBodyState,
      settings: {
        applyRiverForces: true,
        applyDownstreamAngularRotation: true,
      },
      pontoons: [makePontoon([0, 0, 0])],
      candidates: [river],
    }).unwrap();
    expect(zeroAxis.riverPontoonIndex).toBe(0);
    expect(zeroAxis.riverForceN[0]).toBeGreaterThan(0);
    expect(zeroAxis.downstreamTorqueNm).toEqual([0, 0, 0]);

    const configuredAxis = stepWaterBuoyancy({
      deltaSeconds: 1 / 60,
      waveReferenceTimeSeconds: 1.0,
      body: baseBodyState,
      settings: {
        applyRiverForces: true,
        applyDownstreamAngularRotation: true,
        downstreamAxisOfRotation: [0, 1, 0],
      },
      pontoons: [makePontoon([0, 0, 0])],
      candidates: [river],
    }).unwrap();
    expect(Math.hypot(...configuredAxis.downstreamTorqueNm)).toBeGreaterThan(0);

    // Drag decays horizontal & rotational kinetic energy monotonically without vertical linear drag
    const lake = await cookCandidate('body/drag', 2, makeSource(0, 'lake'));
    const dragSettings: Partial<WaterBuoyancySettings> = {
      applyRiverForces: false,
      applyDrag: true,
      linearDragCoefficient: 20,
      quadraticDragCoefficient: 0.5,
      maxDragSpeedMps: 50,
      angularDragPerSecond: 2,
    };
    const dragStep = stepWaterBuoyancy({
      deltaSeconds: 0.02,
      waveReferenceTimeSeconds: 1.0,
      body: {
        ...baseBodyState,
        linearVelocityMps: [6, 3, -4],
        angularVelocityRadps: [2, -3, 1],
      },
      settings: dragSettings,
      pontoons: [makePontoon([0, 0, 0])],
      candidates: [lake],
    }).unwrap();
    expect(dragStep.linearDragForceN[0]).toBeLessThan(0);
    expect(dragStep.linearDragForceN[1]).toBe(0);
    expect(dragStep.linearDragForceN[2]).toBeGreaterThan(0);
    expect(dragStep.angularDragTorqueNm[0]).toBeLessThan(0);
    expect(dragStep.angularDragTorqueNm[1]).toBeGreaterThan(0);
    expect(dragStep.angularDragTorqueNm[2]).toBeLessThan(0);
  });
});
