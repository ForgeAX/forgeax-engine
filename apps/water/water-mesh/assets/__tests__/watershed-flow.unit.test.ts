import { AssetGuid } from '@forgeax/engine/pack/source';
import { err, type WaterBodyAsset, type WaterWaveSetAsset } from '@forgeax/engine/types';
import {
  buildWaterWaveUploadPlan,
  cookGerstnerWaveSet,
  isWaterBodyWaveSupported,
  validateWaterRuntimeAsset,
  WaterQueryFlags,
  WaterSystem,
} from '@forgeax/engine/water';
import { beforeAll, describe, expect, it } from 'vitest';
import { LAKE_CENTER, RIVER_PATH } from '../../src/watershed';
import pack from '../water-mesh.pack';

const IDENTITY_MATRIX = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] as const;
const guid = (key: string) => AssetGuid.format(AssetGuid.derive(pack.packageId, key));
let system: WaterSystem;
const bodies = new Map<string, WaterBodyAsset>();
const waveSets = new Map<string, WaterWaveSetAsset>();

beforeAll(async () => {
  const outputs = (
    await pack.build({
      packageId: pack.packageId,
      readByGuid: async () => err(new Error('All Water dependencies belong to this Pack')),
    })
  ).unwrap();
  const zone = validateWaterRuntimeAsset(outputs['zone/main']).unwrap();
  if (zone.kind !== 'water-zone') throw new Error('Missing cooked Zone');
  const assets = new Map(Object.entries(outputs).map(([key, asset]) => [guid(key), asset]));
  system = new WaterSystem({
    dependencyResolver: (requestedGuid, expectedKind, field) => {
      const raw = assets.get(requestedGuid);
      if (raw === undefined) {
        return {
          guid: requestedGuid,
          kind: expectedKind as 'water-wave-set',
          ...(field !== undefined ? { field } : {}),
          status: 'missing',
        };
      }
      if (expectedKind === 'mesh' || raw.kind === 'mesh' || raw.kind === 'material') {
        return {
          guid: requestedGuid,
          kind: raw.kind as 'mesh',
          ...(field !== undefined ? { field } : {}),
          status: 'valid',
          payload: raw,
        };
      }
      const validated = validateWaterRuntimeAsset(raw).unwrap();
      if (validated.kind === 'water-wave-set') {
        waveSets.set(requestedGuid, validated);
      }
      return {
        guid: requestedGuid,
        kind: validated.kind,
        ...(field !== undefined ? { field } : {}),
        status: 'valid',
        payload: validated,
      };
    },
  });
  system.upsertZone({
    guid: guid('zone/main'),
    worldMatrixM: IDENTITY_MATRIX,
    asset: zone,
  });
  for (const type of ['ocean', 'lake', 'river']) {
    const body = validateWaterRuntimeAsset(outputs[`body/${type}`]).unwrap();
    if (body.kind !== 'water-body') throw new Error(`Missing cooked ${type}`);
    bodies.set(type, body);
    system.upsertBody({
      guid: guid(`body/${type}`),
      sourceAssetGuid: guid(`body/${type}`),
      worldMatrixM: IDENTITY_MATRIX,
      sourceVersion: '1',
      asset: body,
    });
  }
});

describe('cooked watershed source flow', () => {
  it.each([
    {
      type: 'ocean',
      positions: [
        [500, 0, 500],
        [-600, 0, 150],
        [800, 0, -300],
      ] as const,
    },
    { type: 'lake', positions: [LAKE_CENTER, [-210, 30, -80], [-175, 30, -65]] as const },
  ])('keeps $type still without disabling its authored waves', ({ type, positions }) => {
    for (const positionM of positions) {
      for (const timeSeconds of [0, 1.75]) {
        const result = system.queryBody(guid(`body/${type}`), {
          positionM,
          flags:
            WaterQueryFlags.ComputeLocation |
            WaterQueryFlags.ComputeDepth |
            WaterQueryFlags.ComputeVelocity |
            WaterQueryFlags.IncludeWaves,
          timeSeconds,
        });
        if (!result.ok) throw new Error(JSON.stringify(result.error));
        const query = result.value;
        expect(query.valid.has('velocity')).toBe(true);
        expect(query.excluded).toBe(false);
        if (!query.velocityMPerSec) throw new Error('Missing queried flow');
        expect(Math.hypot(...query.velocityMPerSec)).toBe(0);
        expect(query.waveInfo?.maxHeightM).toBeGreaterThan(0);
      }
    }
  });

  it('retains the descending River flow through real spline queries', () => {
    for (const [index, point] of RIVER_PATH.entries()) {
      const result = system.queryBody(guid('body/river'), {
        positionM: [point[0], point[1], point[2]],
        splineKey: index,
        flags: WaterQueryFlags.ComputeLocation | WaterQueryFlags.ComputeVelocity,
        timeSeconds: 0,
      });
      if (!result.ok) throw new Error(JSON.stringify(result.error));
      const query = result.value;
      expect(query.valid.has('velocity')).toBe(true);
      expect(query.source).toBe('spline');
      expect(query.excluded).toBe(false);
      if (!query.velocityMPerSec) throw new Error('Missing queried River flow');
      expect(Math.hypot(...query.velocityMPerSec)).toBeCloseTo(2.8);
      expect(query.velocityMPerSec[0]).toBeGreaterThan(0);
      expect(query.velocityMPerSec[1]).toBeLessThan(0);
    }
  });

  it('derives each material wave-mask flow input from its own cooked Body', () => {
    for (const [type, body] of bodies) {
      const snapshot = system.snapshot(guid(`body/${type}`));
      if (!snapshot) throw new Error(`Missing admitted ${type}`);
      const firstPoint = body.spline.points[0];
      const tangentLen = firstPoint ? Math.hypot(...firstPoint.leaveTangentM) : 0;
      const fixedVelocityMPerSec: readonly [number, number, number] =
        firstPoint && firstPoint.velocityMPerSec !== 0 && tangentLen > 1e-8
          ? [
              (firstPoint.leaveTangentM[0] / tangentLen) * firstPoint.velocityMPerSec,
              (firstPoint.leaveTangentM[1] / tangentLen) * firstPoint.velocityMPerSec,
              (firstPoint.leaveTangentM[2] / tangentLen) * firstPoint.velocityMPerSec,
            ]
          : [0, 0, 0];
      const waveAsset = body.waveSetGuid ? waveSets.get(body.waveSetGuid) : undefined;
      const cookedWaveSet =
        waveAsset === undefined
          ? undefined
          : cookGerstnerWaveSet({
              inputDigest: waveAsset.inputDigest,
              maxWaveHeightM: waveAsset.maxWaveHeightM,
              timeSource: waveAsset.timeSource,
              waves: waveAsset.waves,
            });
      for (const waterZoneIndex of [-1, 0]) {
        const plan = buildWaterWaveUploadPlan([
          {
            bodyKey: snapshot.guid,
            bodyType: body.type,
            waterZoneIndex,
            bodyFlags: waterZoneIndex >= 0 ? 1 : 6,
            targetWaveMaskDepthM: body.targetWaveMaskDepthM ?? 20.48,
            fixedZHeightM: body.baseHeightM,
            fixedWaterDepthM: firstPoint?.depthM ?? 3,
            fixedVelocityMPerSec,
            timeSeconds: 1.75,
            prevTimeSeconds: 1.5,
            ...(cookedWaveSet !== undefined ? { waveSet: cookedWaveSet } : {}),
          },
        ]).unwrap();
        const placement = plan.placementsByKey.get(snapshot.guid);
        const speed = Math.hypot(fixedVelocityMPerSec[0], fixedVelocityMPerSec[2]);
        if (type === 'river') {
          expect(speed).toBeGreaterThan(2.5);
          expect(isWaterBodyWaveSupported(body.type)).toBe(false);
          expect(placement?.numWaves).toBe(0);
        } else {
          expect(speed).toBe(0);
          expect(isWaterBodyWaveSupported(body.type)).toBe(true);
          expect(placement?.numWaves).toBeGreaterThan(0);
        }
      }
    }
  });
});
