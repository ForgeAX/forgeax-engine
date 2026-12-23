import { definePackageId } from '@forgeax/engine/pack/source';
import {
  buildWaterPackOutputs,
  createSolverSafeWaterBodyCandidate,
  stepWaterBuoyancy,
  WATER_BUOYANCY_DEFAULTS,
  WaterBuoyancyCoefficientCache,
  type WaterBuoyancySettings,
  WaterQueryFlags,
  WaterSystem,
} from '@forgeax/engine/water';
import { describe, expect, it } from 'vitest';
import {
  snapshotWaterBuoyancyStepForTrace,
  snapshotWaterQueryResultForTrace,
} from '../physics-trace';

describe('R8 completed physics trace', () => {
  it('projects the WaterQueryResult field facade and candidate trace in the physics trace', async () => {
    const packed = (
      await buildWaterPackOutputs(
        {
          body: {
            kind: 'water-body',
            type: 'river',
            surfaceMaterialGuid: '00000000-0000-7000-8000-000000000001',
            baseHeightM: 2,
            overlapPriority: 0,
            flags: { affectsWaterInfo: false, affectsWaterMesh: false, affectsLandscape: false },
            collision: { type: 'river-prism', enabled: true },
            spline: {
              closed: false,
              points: [
                {
                  inputKey: 0,
                  positionM: [0, 0, 0],
                  arriveTangentM: [8, 0, 0],
                  leaveTangentM: [8, 0, 0],
                  up: [0, 1, 0],
                  widthM: 4,
                  depthM: 3,
                  velocityMPerSec: 0,
                  audioIntensity: 0,
                },
                {
                  inputKey: 1,
                  positionM: [8, 0, 0],
                  arriveTangentM: [8, 0, 0],
                  leaveTangentM: [8, 0, 0],
                  up: [0, 1, 0],
                  widthM: 4,
                  depthM: 3,
                  velocityMPerSec: 0,
                  audioIntensity: 0,
                },
              ],
            },
            queryFootprint: [
              [-2, -2],
              [10, -2],
              [10, 2],
              [-2, 2],
            ],
          },
        },
        { packageId: definePackageId('019a0000-0000-7000-8000-000000000399') },
      )
    ).unwrap();
    if (packed.body?.kind !== 'water-body') throw new Error('River fixture must cook');
    const bodyGuid = '00000000-0000-7000-8000-000000000002';
    const water = new WaterSystem();
    const snapshot = water.upsertBody({
      guid: bodyGuid,
      sourceAssetGuid: bodyGuid,
      worldMatrixM: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
      sourceVersion: 'v1',
      asset: packed.body,
    });

    const queryResult = water
      .queryBody(bodyGuid, {
        positionM: [0, 0, 0],
        timeSeconds: 0,
        flags: WaterQueryFlags.ComputeLocation | WaterQueryFlags.ComputeImmersionDepth,
      })
      .unwrap();
    const detachedQuery = structuredClone(snapshotWaterQueryResultForTrace(queryResult));
    expect(detachedQuery.valid).toEqual(expect.arrayContaining(['location', 'immersion']));

    const settings: WaterBuoyancySettings = {
      ...WATER_BUOYANCY_DEFAULTS,
      applyRiverForces: false,
    };
    const candidates = [
      createSolverSafeWaterBodyCandidate({
        snapshot,
        waterBodyIndex: 1,
        waveReferenceTimeSeconds: 3.25,
      }),
    ];
    const step = stepWaterBuoyancy({
      deltaSeconds: 1 / 60,
      waveReferenceTimeSeconds: 3.25,
      body: {
        rootEntity: 1,
        physicsStep: 41,
        massKg: 10,
        positionM: [0, 0, 0],
        rotation: [0, 0, 0, 1],
        localCenterOfMassM: [0, 0, 0],
        worldCenterOfMassM: [0, 0, 0],
        linearVelocityMps: [0, 0, 0],
        angularVelocityRadps: [0, 0, 0],
        principalInertiaKgM2: [2, 3, 4],
      },
      coefficientCache: new WaterBuoyancyCoefficientCache(),
      settings,
      pontoons: [
        {
          id: 'p0',
          index: 0,
          useCenterSocket: false,
          relativeLocationM: [0, 0, 0],
          offsetM: [0, 0, 0],
          radiusM: 1,
          enabled: true,
          fxEnabled: true,
        },
      ],
      candidates,
    }).unwrap();

    const safeTrace = structuredClone({
      step: 1,
      delta: 1 / 60,
      steps: [
        {
          entity: 1,
          result: { ok: true as const, value: snapshotWaterBuoyancyStepForTrace(step) },
        },
      ],
    });
    const traceStep = safeTrace.steps[0];
    if (!traceStep) throw new Error('The fixed trace row must remain present');
    const pontoon = traceStep.result.value.pontoons[0];
    if (!pontoon) throw new Error('The pontoon trace must remain present');
    const [accepted] = pontoon.candidates;
    if (!accepted) throw new Error('The accepted water candidate must remain present');
    expect(accepted).toMatchObject({
      bodyGuid,
      bodyType: 'river',
      inWater: true,
    });
    expect(pontoon).toMatchObject({
      centerLocationM: [0, 0, 0],
      radiusM: 1,
    });
  });
});
