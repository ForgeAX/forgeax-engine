import { createBoxGeometry } from '@forgeax/engine-geometry';
import { definePackageId } from '@forgeax/engine-pack';
import { AssetGuid } from '@forgeax/engine-pack/source';
import { ok, type WaterBodySource } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import type { WaterZoneAsset } from '../contracts.js';
import { buildWaterPackOutputs } from '../pack-cook.js';
import { buildWaterPhysicsCandidateInput } from '../physics-candidate.js';
import { WaterSystem } from '../system.js';
import { cookWaterAsset, validateWaterAsset, validateWaterRuntimeAsset } from '../validate.js';

const guid = (n: string) => `00000000-0000-7000-8000-00000000000${n}`;
const packageId = definePackageId('019a0000-0000-7000-8000-000000000496');

const zoneAsset: WaterZoneAsset = {
  kind: 'water-zone',
  extentM: { spanXM: 128, spanZM: 128 },
  tileSizeM: 16,
  tessellationFactor: 4,
  lodScale: 1,
  waterInfo: {
    resolution: { widthPx: 128, heightPx: 128 },
    format: 'rgba16f',
    blurRadius: 0,
    localTessellation: false,
  },
};

function riverBody(zoneGuid?: string): WaterBodySource {
  return {
    kind: 'water-body',
    type: 'river',
    surfaceMaterialGuid: guid('1'),
    ...(zoneGuid ? { zoneGuid } : {}),
    spline: {
      closed: false,
      points: [0, 1].map((x) => ({
        inputKey: x,
        positionM: [x * 10, 2, 0] as const,
        arriveTangentM: [10, 0, 0] as const,
        leaveTangentM: [10, 0, 0] as const,
        up: [0, 1, 0] as const,
        rollAngle: 0,
        angleUnit: 'degrees' as const,
        widthM: 10,
        depthM: 2,
        velocityMPerSec: 1,
        audioIntensity: 0,
      })),
    },
    baseHeightM: 0,
    overlapPriority: 0,
    flags: { affectsWaterInfo: true, affectsWaterMesh: true, affectsLandscape: false },
    collision: { type: 'river-prism', enabled: true },
    queryFootprint: [
      [0, -5],
      [10, -5],
      [10, 5],
      [0, 5],
    ],
  };
}

async function cookBody(source: WaterBodySource) {
  const override =
    source.type === 'custom' && source.customMeshOverrideGuid
      ? createBoxGeometry(4, 2, 4).unwrap()
      : undefined;
  const outputs = (
    await buildWaterPackOutputs(
      { 'water/body': source },
      {
        packageId,
        ...(override
          ? {
              readByGuid: async (id) =>
                AssetGuid.format(id) === source.customMeshOverrideGuid
                  ? ok(override)
                  : ok(override),
            }
          : {}),
      },
    )
  ).unwrap();
  return outputs['water/body'];
}

describe('water R0 meters, Pack cooking, and zero-ceremony WaterSystem', () => {
  it('cooks native m/XZ/+Y WaterBody outputs deterministically and enforces Custom WaterMesh/WaterInfo rules', async () => {
    const cooked = await cookBody(riverBody(guid('2')));
    expect(cooked?.kind).toBe('water-body');
    if (cooked?.kind !== 'water-body') return;
    expect(cooked.waterGeometryVersion).toBe(2);
    expect(cooked.riverSegmentMeshGuids).toHaveLength(1);
    expect(cooked.waterInfoMeshGuid).toBeDefined();
    expect(cooked.dilatedWaterInfoMeshGuid).toBeDefined();
    expect(cooked.geometrySnapshot?.collisionDescriptor?.version).toBe(1);
    expect(validateWaterRuntimeAsset(cooked).ok).toBe(true);

    //  WaterBodyCustomComponent.h:24-25: Custom (Transition) bodies never affect WaterMesh or WaterInfo.
    const customMeshOverrideGuid = guid('8');
    const customCooked = await cookBody({
      ...riverBody(),
      type: 'custom',
      customMeshOverrideGuid,
      collision: { type: 'none', enabled: false },
    });
    expect(customCooked?.kind).toBe('water-body');
    if (customCooked?.kind === 'water-body') {
      expect(customCooked.flags.affectsWaterMesh).toBe(false);
      expect(customCooked.flags.affectsWaterInfo).toBe(false);
    }
  });

  it('validates schemas strictly and rejects retired gpuMesh, transitionContinuity, and dispersive slabs', async () => {
    const cooked = await cookBody(riverBody());
    expect(cooked?.kind).toBe('water-body');
    if (cooked?.kind !== 'water-body') return;

    expect(validateWaterAsset(cooked).ok).toBe(true);
    expect(validateWaterAsset({ ...cooked, baseHeightM: Number.NaN }).ok).toBe(false);
    expect(
      validateWaterAsset({
        ...cooked,
        transitionContinuity: { target: 'ocean', endpoint: 'end', reachM: 10, blendWidthM: 2 },
      }).ok,
    ).toBe(false);
    expect(
      validateWaterAsset({
        ...zoneAsset,
        gpuMesh: { supersampling: 1, msaaSamples: 1, occlusion: 'disabled' },
      }).ok,
    ).toBe(false);
    const waveCooked = cookWaterAsset({
      kind: 'water-wave-set',
      waveSource: {
        kind: 'predefined',
        waves: [{ directionXZ: [1, 0], wavelengthM: 12, amplitudeM: 0.25, steepness: 0.2 }],
      },
      maxWaveHeightM: 0.5,
      timeSource: 'scene-clock',
    });
    expect(waveCooked.ok).toBe(true);
    expect(validateWaterAsset({ ...cooked, maxWaveHeightM: 0 }).ok).toBe(false);
    expect(
      cookWaterAsset({
        kind: 'water-wave-set',
        waveSource: {
          kind: 'predefined',
          waves: [{ directionXZ: [1, 0], wavelengthM: 12, amplitudeM: 0.25, steepness: 0.2 }],
        },
        depthMaskM: 2,
        maxWaveHeightM: 0.5,
        timeSource: 'scene-clock',
      }).ok,
    ).toBe(false);
  });

  it('mounts, hot-reloads, updates transforms, and preserves native Float32Array dependency payloads without boxing', async () => {
    const cooked = await cookBody(riverBody(guid('2')));
    if (cooked?.kind !== 'water-body') throw new Error('Expected cooked water-body');
    const rawPositions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 0, 1]);
    const water = new WaterSystem();
    water.upsertZone({ guid: guid('2'), asset: zoneAsset, sourceVersion: 1 });

    const mounted = water.upsertBody({
      guid: 'river-0',
      sourceVersion: '1',
      asset: cooked,
      dependencies: [
        {
          guid: guid('9'),
          kind: 'mesh',
          status: 'valid',
          payload: { kind: 'mesh', attributes: { position: rawPositions } } as never,
        },
      ],
    });
    expect(mounted.binding).toMatchObject({
      kind: 'bound',
      zoneGuid: guid('2'),
      zoneGeneration: 1,
    });
    expect(water.waterZoneIndex(guid('2'))).toBe(0);
    const meshDep = mounted.dependencies[0]?.payload as { attributes: { position: unknown } };
    expect(meshDep.attributes.position).toBe(rawPositions);
    expect(meshDep.attributes.position).toBeInstanceOf(Float32Array);

    const moved = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 4, 0, -2, 1];
    water.upsertBody({
      guid: 'river-0',
      sourceVersion: '1',
      asset: cooked,
      worldMatrixM: moved,
      dependencies: mounted.dependencies,
    });
    expect(water.snapshot('river-0')?.worldMatrixM).toEqual(moved);

    const candidate = buildWaterPhysicsCandidateInput({
      entity: 7,
      sourceKey: 'water:river-0',
      revision: 2,
      body: cooked,
      bodyWorldMatrixM: moved,
      exclusionVolumes: [],
    });
    expect(candidate.ok).toBe(true);
    expect(water.unmountBody('river-0')).toBe(true);
    expect(water.snapshot('river-0')).toBeUndefined();
  });

  it('reports material slot statuses and missing Water ABIs cleanly', async () => {
    const cooked = await cookBody({
      ...riverBody(),
      underwaterPostProcessMaterialGuid: guid('5'),
    });
    if (cooked?.kind !== 'water-body') throw new Error('Expected cooked water-body');
    const water = new WaterSystem({
      materialReferenceResolver: (slot, materialGuid) =>
        materialGuid === guid('1')
          ? {
              slot,
              guid: materialGuid,
              reference: 'valid',
              waterAbi: 'unsupported',
              missingAbi: 'single-layer-water forward+opaque passes',
            }
          : {
              slot,
              guid: materialGuid,
              reference: 'unavailable',
              waterAbi: 'unsupported',
              missingAbi: 'underwater post-process material',
            },
    });
    water.upsertBody({ guid: 'river-mat', sourceVersion: '1', asset: cooked });
    const statuses = water.materialSlotStatuses('river-mat');
    expect(statuses).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          slot: 'surface',
          guid: guid('1'),
          reference: 'valid',
          waterAbi: 'unsupported',
        }),
        expect.objectContaining({
          slot: 'underwater-post-process',
          guid: guid('5'),
          reference: 'unavailable',
          waterAbi: 'unsupported',
        }),
      ]),
    );
  });
});
