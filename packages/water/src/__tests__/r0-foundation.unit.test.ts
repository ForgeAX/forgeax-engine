import { createBoxGeometry } from '@forgeax/engine-geometry';
import { definePackageId } from '@forgeax/engine-pack';
import { AssetGuid } from '@forgeax/engine-pack/source';
import { ok } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import type { WaterBodySourceAsset } from '../contracts.js';
import { buildWaterPackOutputs } from '../pack-cook.js';
import { buildWaterPhysicsCandidateInput } from '../physics-candidate.js';
import { WaterSystem } from '../system.js';
import { cookWaterAsset, validateWaterAsset, validateWaterRuntimeAsset } from '../validate.js';

const guid = (n: string) => `00000000-0000-7000-8000-00000000000${n}`;
const packageId = definePackageId('019a0000-0000-7000-8000-000000000496');

function riverBody(zoneGuid?: string): WaterBodySourceAsset {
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
    maxWaveHeightM: 0,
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

async function cookBody(source: WaterBodySourceAsset) {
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
  it('cooks native m/XZ/+Y WaterBody outputs deterministically without clipper2 boolean projection', async () => {
    const cooked = await cookBody(riverBody(guid('2')));
    expect(cooked?.kind).toBe('water-body');
    if (cooked?.kind !== 'water-body') return;
    expect(cooked.waterGeometryVersion).toBe(2);
    expect(cooked.riverSegmentMeshGuids).toHaveLength(1);
    expect(cooked.waterInfoMeshGuid).toBeDefined();
    expect(cooked.dilatedWaterInfoMeshGuid).toBeDefined();
    expect(cooked.geometrySnapshot?.collisionDescriptor?.version).toBe(2);
    expect(validateWaterRuntimeAsset(cooked).ok).toBe(true);

    const customMeshOverrideGuid = guid('8');
    const customCooked = await cookBody({
      ...riverBody(),
      type: 'custom',
      customMeshOverrideGuid,
      collision: { type: 'none', enabled: false },
    });
    expect(customCooked?.kind).toBe('water-body');
    if (customCooked?.kind === 'water-body') {
      expect(customCooked.geometrySnapshot?.waterMeshFootprint?.rings).toHaveLength(1);
    }
  });

  it('validates schemas strictly and rejects retired gpuMesh, transitionContinuity, and dispersive slabs', () => {
    expect(validateWaterAsset(riverBody()).ok).toBe(true);
    expect(validateWaterAsset({ ...riverBody(), baseHeightM: Number.NaN }).ok).toBe(false);
    expect(
      validateWaterAsset({
        ...riverBody(),
        transitionContinuity: { target: 'ocean', endpoint: 'end', reachM: 10, blendWidthM: 2 },
      }).ok,
    ).toBe(false);
    expect(
      validateWaterAsset({
        kind: 'water-zone',
        extentM: { spanXM: 128, spanZM: 128 },
        tileSizeM: 16,
        tessellationFactor: 4,
        lodScale: 1,
        gpuMesh: { supersampling: 1, msaaSamples: 1, occlusion: 'disabled' },
        waterInfo: {
          resolution: { widthPx: 128, heightPx: 128 },
          format: 'rgba16f',
          blurRadius: 0,
          localTessellation: false,
        },
      }).ok,
    ).toBe(false);
    const waveCooked = cookWaterAsset({
      kind: 'water-wave-set',
      waveSource: {
        kind: 'predefined',
        waves: [{ directionXZ: [1, 0], wavelengthM: 12, amplitudeM: 0.25, steepness: 0.2 }],
      },
      depthMaskM: 2,
      maxWaveHeightM: 0.5,
      timeSource: 'scene-clock',
    });
    expect(waveCooked.ok).toBe(true);
  });

  it('mounts, hot-reloads, updates transforms, and preserves native Float32Array dependency payloads without boxing', async () => {
    const cooked = await cookBody(riverBody(guid('2')));
    if (cooked?.kind !== 'water-body') throw new Error('Expected cooked water-body');
    let zoneGen = 1;
    const rawPositions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 0, 1]);
    const water = new WaterSystem(
      (z) => (z === guid('2') ? { generation: zoneGen } : undefined),
      () => [
        {
          guid: guid('9'),
          kind: 'mesh',
          status: 'valid',
          payload: { kind: 'mesh', attributes: { position: rawPositions } },
        },
      ],
    );

    const mounted = water.mountBody('river-0', '1', cooked).unwrap();
    expect(mounted.sceneGeneration).toBe(1);
    expect(mounted.binding).toMatchObject({
      kind: 'bound',
      zoneGuid: guid('2'),
      zoneGeneration: 1,
    });
    const meshDep = mounted.dependencies[0]?.payload as { attributes: { position: unknown } };
    expect(meshDep.attributes.position).toBe(rawPositions);
    expect(meshDep.attributes.position).toBeInstanceOf(Float32Array);

    water.bindZoneIndex('river-0', guid('2'), 1, 0).unwrap();
    expect(water.zoneIndex('river-0', guid('2'), 1)).toBe(0);
    zoneGen = 2;
    expect(water.zoneIndex('river-0', guid('2'), 1)).toBeUndefined();

    const moved = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 4, 0, -2, 1];
    water.updateInstanceTransform('river-0', moved).unwrap();
    expect(water.snapshot('river-0')?.worldMatrixM).toEqual(moved);

    const candidate = buildWaterPhysicsCandidateInput({
      entity: 7,
      sourceKey: 'water:river-0',
      revision: 2,
      body: cooked,
      bodyWorldMatrixM: moved,
    });
    expect(candidate.ok).toBe(true);
    water.unmountBody('river-0').unwrap();
    expect(water.snapshot('river-0')).toBeUndefined();
  });

  it('reports material slot statuses and missing Water ABIs cleanly', async () => {
    const cooked = await cookBody({
      ...riverBody(),
      underwaterPostProcessMaterialGuid: guid('5'),
    });
    const water = new WaterSystem(() => undefined);
    water.mountBody('river-mat', '1', cooked).unwrap();
    const statuses = water.materialStatuses('river-mat', (id) =>
      id === guid('1')
        ? {
            kind: 'valid',
            asset: { surface: { model: 'single-layer-water' }, passes: [{ name: 'forward' }] },
            publishedPasses: [],
          }
        : { kind: 'unavailable' },
    );
    expect(statuses).toEqual([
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
    ]);
  });
});
