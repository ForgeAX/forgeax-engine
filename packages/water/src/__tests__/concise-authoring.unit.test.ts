import { createBoxGeometry } from '@forgeax/engine-geometry';
import { AssetGuid, definePackageId } from '@forgeax/engine-pack/source';
import { type MeshAsset, ok } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { WaterContent } from '../content.js';
import { MAX_WATER_MESH_TREE_NODES } from '../contracts.js';
import { buildWaterPackOutputs } from '../pack-cook.js';
import { WaterSystem } from '../system.js';
import {
  SIMPLE_GERSTNER_WAVE_GENERATOR_DEFAULTS,
  SIMPLE_GERSTNER_WAVE_GENERATOR_ID,
  SIMPLE_GERSTNER_WAVE_GENERATOR_VERSION,
  validateWaterRuntimeAsset,
} from '../validate.js';
import { selectWaterView } from '../view-state.js';
import { buildWaterMeshView } from '../water-mesh.js';
import { waterWaveAmplitudeBound } from '../waves.js';

const packageId = definePackageId('019bd2b6-9d9a-74ec-9432-f7c554beff1d');
const guid = (key: string) => AssetGuid.format(AssetGuid.derive(packageId, key));

function expectZeroUndefinedValues(value: unknown, path = 'root'): void {
  expect(value, path).not.toBeUndefined();
  if (value === null || typeof value !== 'object' || ArrayBuffer.isView(value)) return;
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries())
      expectZeroUndefinedValues(item, `${path}[${index}]`);
    return;
  }
  for (const [key, entry] of Object.entries(value)) {
    expect(entry, `${path}.${key}`).not.toBeUndefined();
    expectZeroUndefinedValues(entry, `${path}.${key}`);
  }
}

function meshPositions(mesh: MeshAsset): Float32Array {
  const pos = mesh.attributes.position;
  if (pos instanceof Float32Array) return pos;
  if (pos instanceof ArrayBuffer) return new Float32Array(pos);
  throw new Error('Expected Float32Array or ArrayBuffer mesh position attribute');
}

function meshAreaXZ(mesh: MeshAsset): number {
  const pos = meshPositions(mesh);
  const idx = mesh.indices;
  if (!idx) throw new Error('Expected indexed mesh');
  let area = 0;
  for (let i = 0; i + 2 < idx.length; i += 3) {
    const ia = Number(idx[i]);
    const ib = Number(idx[i + 1]);
    const ic = Number(idx[i + 2]);
    const ax = Number(pos[ia * 3]);
    const az = Number(pos[ia * 3 + 2]);
    const bx = Number(pos[ib * 3]);
    const bz = Number(pos[ib * 3 + 2]);
    const cx = Number(pos[ic * 3]);
    const cz = Number(pos[ic * 3 + 2]);
    area += 0.5 * Math.abs((bx - ax) * (cz - az) - (bz - az) * (cx - ax));
  }
  return area;
}

function riverRowSpanXZ(segmentMesh: MeshAsset, row: number): number {
  const pos = meshPositions(segmentMesh);
  const left = row * 4;
  const right = row * 4 + 3;
  return Math.hypot(
    Number(pos[right * 3]) - Number(pos[left * 3]),
    Number(pos[right * 3 + 2]) - Number(pos[left * 3 + 2]),
  );
}

describe('concise UE-aligned Water Pack authoring defaults', () => {
  it('cooks a 5-line generated wind wave set with total steepness < 0.75 and auto-computed maxWaveHeightM', async () => {
    const packed = await buildWaterPackOutputs(
      {
        'waves/wind': {
          kind: 'water-wave-set',
          waveSource: { kind: 'generated', seed: 42, generatorConfig: { windAngleDegrees: 25 } },
        },
      },
      { packageId },
    );
    expect(packed.ok).toBe(true);
    if (!packed.ok) return;
    const waveSet = packed.value['waves/wind'];
    expect(waveSet?.kind).toBe('water-wave-set');
    if (waveSet?.kind !== 'water-wave-set') return;
    expect(validateWaterRuntimeAsset(waveSet).ok).toBe(true);
    expectZeroUndefinedValues(waveSet);
    expect(waveSet.generatorId).toBe(SIMPLE_GERSTNER_WAVE_GENERATOR_ID);
    expect(waveSet.generatorVersion).toBe(SIMPLE_GERSTNER_WAVE_GENERATOR_VERSION);
    expect(waveSet.depthMaskM).toBe(1.5);
    expect(waveSet.timeSource).toBe('scene-clock');
    expect(waveSet.waves).toHaveLength(SIMPLE_GERSTNER_WAVE_GENERATOR_DEFAULTS.count);
    const totalSteepness = waveSet.waves.reduce((sum, wave) => sum + wave.steepness, 0);
    expect(totalSteepness).toBeLessThan(0.75);
    expect(waveSet.maxWaveHeightM).toBeGreaterThanOrEqual(waterWaveAmplitudeBound(waveSet.waves));
  });

  it('normalizes concise WaterZone inputs with partial waterInfo overrides and quadtree-safe tileSizeM up to 2048x2048', async () => {
    const packed = await buildWaterPackOutputs(
      {
        'zone/small': {
          kind: 'water-zone',
          extentM: { spanXM: 16, spanZM: 16 },
          waterInfo: { resolution: { widthPx: 64, heightPx: 64 } },
        },
        'zone/large': {
          kind: 'water-zone',
          extentM: { spanXM: 2048, spanZM: 2048 },
          farExtentM: { spanXM: 16384, spanZM: 16384 },
        },
      },
      { packageId },
    );
    expect(packed.ok).toBe(true);
    if (!packed.ok) return;

    const small = packed.value['zone/small'];
    const large = packed.value['zone/large'];
    expect(small?.kind).toBe('water-zone');
    expect(large?.kind).toBe('water-zone');
    if (small?.kind !== 'water-zone' || large?.kind !== 'water-zone') return;

    expectZeroUndefinedValues(small);
    expectZeroUndefinedValues(large);
    expect(validateWaterRuntimeAsset(small).ok).toBe(true);
    expect(validateWaterRuntimeAsset(large).ok).toBe(true);
    expect(small).toMatchObject({
      tileSizeM: 2,
      tessellationFactor: 6,
      lodScale: 1,
      waterInfo: {
        resolution: { widthPx: 64, heightPx: 64 },
        format: 'rgba16f',
        blurRadius: 2,
        localTessellation: false,
      },
    });
    expect(large.tileSizeM).toBe(64);
    expect(large.farMaterialGuid).toBe(WaterContent.materials.far);
    expect(large.waterInfo.resolution).toEqual({ widthPx: 256, heightPx: 256 });

    for (const zone of [small, large]) {
      const requestedTiles = Math.ceil(
        Math.max(zone.extentM.spanXM, zone.extentM.spanZM) / zone.tileSizeM,
      );
      const halfTiles = 2 ** Math.ceil(Math.log2(Math.max(1, requestedTiles / 2)));
      const treeDepth = Math.log2(halfTiles * 2);
      const worstCaseNodes = (4 ** (treeDepth + 1) - 1) / 3;
      expect(worstCaseNodes).toBeLessThanOrEqual(MAX_WATER_MESH_TREE_NODES);
      const meshView = buildWaterMeshView(
        {
          zoneGuid: guid('zone/test'),
          zoneGeneration: 1,
          originXZ: [-zone.extentM.spanXM * 0.5, -zone.extentM.spanZM * 0.5],
          extentM: [zone.extentM.spanXM, zone.extentM.spanZM],
          tileSizeM: zone.tileSizeM,
          tessellationFactor: zone.tessellationFactor,
          lodScale: zone.lodScale,
          bodies: [],
        },
        { viewId: 'main', observerM: [0, 10, 0] },
      );
      expect(meshView.ok).toBe(true);
    }
  });

  it('resolves bodies declared BEFORE zone and waves identically regardless of key order, plus standalone vs zone-bound Ocean', async () => {
    const customMeshGuid = guid('mesh/custom');
    const customMesh = createBoxGeometry(4, 1, 4).unwrap();
    const corners = [
      [-6, -6],
      [6, -6],
      [6, 6],
      [-6, 6],
    ] as const;

    const bodyFirstSources = {
      'body/lake': {
        kind: 'water-body' as const,
        type: 'lake' as const,
        zoneGuid: guid('zone/world'),
        waveSetGuid: guid('waves/shared'),
        spline: { points: corners.map(([x, z]) => ({ positionM: [x, 0, z] as const })) },
      },
      'body/ocean-zone': {
        kind: 'water-body' as const,
        type: 'ocean' as const,
        zoneGuid: guid('zone/world'),
        waveSetGuid: guid('waves/shared'),
      },
      'body/ocean-standalone': {
        kind: 'water-body' as const,
        type: 'ocean' as const,
      },
      'body/custom': {
        kind: 'water-body' as const,
        type: 'custom' as const,
        customMeshOverrideGuid: customMeshGuid,
        flags: { affectsWaterMesh: true },
      },
      'waves/shared': {
        kind: 'water-wave-set' as const,
        waveSource: {
          kind: 'predefined' as const,
          waves: [
            { directionXZ: [1, 0] as const, wavelengthM: 6, amplitudeM: 0.14, steepness: 0.08 },
            { directionXZ: [0, 1] as const, wavelengthM: 4, amplitudeM: 0.06, steepness: 0.04 },
          ],
        },
      },
      'zone/world': {
        kind: 'water-zone' as const,
        extentM: { spanXM: 384, spanZM: 256 },
      },
    };
    expect(Object.keys(bodyFirstSources).slice(0, 2)).toEqual(['body/lake', 'body/ocean-zone']);

    const zoneFirstSources = {
      'zone/world': bodyFirstSources['zone/world'],
      'waves/shared': bodyFirstSources['waves/shared'],
      'body/lake': bodyFirstSources['body/lake'],
      'body/ocean-zone': bodyFirstSources['body/ocean-zone'],
      'body/ocean-standalone': bodyFirstSources['body/ocean-standalone'],
      'body/custom': bodyFirstSources['body/custom'],
    };

    const options = {
      packageId,
      readByGuid: async () => ok(customMesh),
    };
    const packedBodyFirst = await buildWaterPackOutputs(bodyFirstSources, options);
    const packedZoneFirst = await buildWaterPackOutputs(zoneFirstSources, options);
    expect(
      packedBodyFirst.ok,
      packedBodyFirst.ok ? '' : JSON.stringify(packedBodyFirst.error),
    ).toBe(true);
    expect(packedZoneFirst.ok).toBe(true);
    if (!packedBodyFirst.ok || !packedZoneFirst.ok) return;

    for (const [key, outputAsset] of Object.entries(packedBodyFirst.value)) {
      if (outputAsset.kind.startsWith('water-')) {
        expectZeroUndefinedValues(outputAsset, key);
      }
      expect(outputAsset, key).toEqual(packedZoneFirst.value[key]);
    }

    const lake = packedBodyFirst.value['body/lake'];
    const oceanZone = packedBodyFirst.value['body/ocean-zone'];
    const oceanStandalone = packedBodyFirst.value['body/ocean-standalone'];
    const custom = packedBodyFirst.value['body/custom'];
    for (const asset of [lake, oceanZone, oceanStandalone, custom]) {
      expect(asset?.kind).toBe('water-body');
      expect(validateWaterRuntimeAsset(asset).ok).toBe(true);
    }
    if (
      lake?.kind !== 'water-body' ||
      oceanZone?.kind !== 'water-body' ||
      oceanStandalone?.kind !== 'water-body' ||
      custom?.kind !== 'water-body'
    ) {
      return;
    }

    expect(lake.surfaceMaterialGuid).toBe(WaterContent.materials.lake);
    expect(lake.waterInfoMaterialGuid).toBe(WaterContent.materials['water-info']);
    expect(lake.lodMaterialGuid).toBe(WaterContent.materials['lake-lod']);
    expect(lake.underwaterPostProcessMaterialGuid).toBe(WaterContent.materials.underwater);
    expect(lake.maxWaveHeightM).toBeCloseTo(0.2, 6);
    expect(lake.queryFootprint).toEqual(corners);
    expect(lake.spline.closed).toBe(true);
    expect(lake.spline.interpolationVersion).toBe('water-spline/2');

    expect(oceanZone.surfaceMaterialGuid).toBe(WaterContent.materials.ocean);
    expect(oceanZone.oceanExtentM).toEqual([384, 256]);
    expect(oceanZone.centerOnWaterZone).toBe(false);
    expect(oceanZone.oceanCenterM).toEqual([0, 0]);
    expect(oceanZone.maxWaveHeightM).toBeCloseTo(0.2, 6);
    expect(oceanZone.spline.points).toEqual([]);
    expect(oceanZone.geometrySnapshot?.queryFootprint.holes).toEqual([]);
    expect(oceanZone.visibleMeshGuid).toBeDefined();

    expect(oceanStandalone.oceanExtentM).toEqual([512, 512]);
    expect(oceanStandalone.centerOnWaterZone).toBe(false);
    expect(oceanStandalone.maxWaveHeightM).toBe(0);
    expect(oceanStandalone.spline.points).toEqual([]);
    expect(oceanStandalone.geometrySnapshot?.queryFootprint.holes).toEqual([]);
    expect(oceanStandalone.visibleMeshGuid).toBeDefined();

    expect(custom.surfaceMaterialGuid).toBe(WaterContent.materials.custom);
    expect(custom.underwaterPostProcessMaterialGuid).toBe(
      WaterContent.materials['custom-underwater'],
    );
    expect(custom.flags).toEqual({
      affectsWaterInfo: false,
      affectsWaterMesh: true,
      affectsLandscape: false,
    });
  });

  it('cooks concise Lake with interior island holes (cutouts) and excludes hole interior from mesh and runtime queries', async () => {
    const outer = [
      [-20, -20],
      [20, -20],
      [20, 20],
      [-20, 20],
    ] as const;
    const islandHole = [
      [-4, -4],
      [4, -4],
      [4, 4],
      [-4, 4],
    ] as const;
    const packed = await buildWaterPackOutputs(
      {
        'body/lake-island': {
          kind: 'water-body',
          type: 'lake',
          spline: { points: outer.map(([x, z]) => ({ positionM: [x, 0, z] })) },
          holes: [islandHole],
        },
      },
      { packageId },
    );
    expect(packed.ok, packed.ok ? '' : JSON.stringify(packed.error)).toBe(true);
    if (!packed.ok) return;

    const lake = packed.value['body/lake-island'];
    expect(lake?.kind).toBe('water-body');
    if (lake?.kind !== 'water-body') return;
    expectZeroUndefinedValues(lake);
    expect(validateWaterRuntimeAsset(lake).ok).toBe(true);
    expect(lake.geometrySnapshot?.queryFootprint.holes).toHaveLength(1);

    const visibleMesh = packed.value['body/lake-island/visible-mesh'] as MeshAsset;
    const waterInfoMesh = packed.value['body/lake-island/water-info'] as MeshAsset;
    expect(visibleMesh.kind).toBe('mesh');
    expect(waterInfoMesh.kind).toBe('mesh');
    // 40m * 40m (1600 m^2) minus 8m * 8m island cutout (64 m^2) = 1536 m^2
    expect(meshAreaXZ(visibleMesh)).toBeCloseTo(1536, 5);
    expect(meshAreaXZ(waterInfoMesh)).toBeCloseTo(1536, 5);

    const pos = meshPositions(visibleMesh);
    const idx = visibleMesh.indices;
    expect(idx).toBeDefined();
    if (idx) {
      for (let i = 0; i + 2 < idx.length; i += 3) {
        const cx =
          (Number(pos[Number(idx[i]) * 3]) +
            Number(pos[Number(idx[i + 1]) * 3]) +
            Number(pos[Number(idx[i + 2]) * 3])) /
          3;
        const cz =
          (Number(pos[Number(idx[i]) * 3 + 2]) +
            Number(pos[Number(idx[i + 1]) * 3 + 2]) +
            Number(pos[Number(idx[i + 2]) * 3 + 2])) /
          3;
        expect(Math.abs(cx) < 4 && Math.abs(cz) < 4).toBe(false);
      }
    }

    const water = new WaterSystem((depGuid) => {
      for (const [key, out] of Object.entries(packed.value)) {
        if (guid(key) === depGuid) return { kind: out.kind, payload: out };
      }
      if (Object.values(WaterContent.materials).includes(depGuid)) {
        return { kind: 'material', payload: { kind: 'material' } };
      }
      return undefined;
    });
    const bodyId = guid('body/lake-island');
    const snapshot = water.mountBody(bodyId, '1', lake).unwrap();
    const queryBody = (id: string, query: Parameters<WaterSystem['queryBody']>[1]) =>
      water.queryBody(id, query);
    const makeView = (positionM: readonly [number, number, number]) => ({
      viewId: 'camera-main',
      traceGeneration: 1,
      positionM,
      timeSeconds: 0,
      nearPlaneCornerDistanceM: 0.05,
      postProcessEnabled: true,
    });
    const viewInLake = selectWaterView({
      view: makeView([10, -0.5, 10]),
      sceneGeneration: snapshot.sceneGeneration,
      bodies: [snapshot],
      queryBody,
    }).unwrap();
    expect(viewInLake.audioUnderwater).toBe(true);
    expect(viewInLake.visualPpActive).toBe(true);

    const viewInIslandHole = selectWaterView({
      view: makeView([0, -0.5, 0]),
      sceneGeneration: snapshot.sceneGeneration,
      bodies: [snapshot],
      queryBody,
    }).unwrap();
    expect(viewInIslandHole.audioUnderwater).toBe(false);
    expect(viewInIslandHole.visualPpActive).toBe(false);
    expect(viewInIslandHole.intersection).toBe('none');

    // Reject holes on non-lake bodies and out-of-bounds holes
    const riverWithHoles = await buildWaterPackOutputs(
      {
        'body/bad-river': {
          kind: 'water-body',
          type: 'river',
          spline: { points: [{ positionM: [0, 0, 0] }, { positionM: [10, 0, 0] }] },
          holes: [islandHole],
        },
      },
      { packageId },
    );
    expect(riverWithHoles.ok).toBe(false);

    const outsideHole = await buildWaterPackOutputs(
      {
        'body/bad-lake': {
          kind: 'water-body',
          type: 'lake',
          spline: { points: outer.map(([x, z]) => ({ positionM: [x, 0, z] })) },
          holes: [
            [
              [50, 50],
              [60, 50],
              [60, 60],
              [50, 60],
            ],
          ],
        },
      },
      { packageId },
    );
    expect(outsideHole.ok).toBe(false);
  });

  it('preserves full 20.48 m river bank width at start, middle bends, and end across S-curve, 90-degree L-bend, and UE hook rivers', async () => {
    const packed = await buildWaterPackOutputs(
      {
        'river/s-curve': {
          kind: 'water-body',
          type: 'river',
          spline: {
            points: [
              { positionM: [0, 4, 0] },
              { positionM: [30, 3, 15] },
              { positionM: [60, 1.5, -15] },
              { positionM: [90, 0, 0] },
            ],
          },
        },
        'river/l-bend': {
          kind: 'water-body',
          type: 'river',
          spline: {
            points: [
              { positionM: [0, 2, 0] },
              { positionM: [40, 1, 0] },
              { positionM: [40, 0, 40] },
            ],
          },
        },
        'river/ue-hook': {
          kind: 'water-body',
          type: 'river',
          spline: {
            points: [
              { positionM: [0, 0, 0] },
              { positionM: [70, 0, -30] },
              { positionM: [65, 0, 65] },
            ],
          },
        },
      },
      { packageId },
    );
    expect(packed.ok, packed.ok ? '' : JSON.stringify(packed.error)).toBe(true);
    if (!packed.ok) return;

    for (const [riverKey, expectedSegments] of [
      ['river/s-curve', 3],
      ['river/l-bend', 2],
      ['river/ue-hook', 2],
    ] as const) {
      const river = packed.value[riverKey];
      expect(river?.kind, riverKey).toBe('water-body');
      if (river?.kind !== 'water-body') continue;
      expect(river.spline.points.every((pt) => pt.interpolationMode === 'curve')).toBe(true);
      expect(river.riverSegmentMeshGuids).toHaveLength(expectedSegments);

      for (let seg = 0; seg < expectedSegments; seg++) {
        const segMesh = packed.value[`${riverKey}/river-segment/${seg}`] as MeshAsset;
        expect(segMesh?.kind, `${riverKey} seg ${seg}`).toBe('mesh');
        // Check start cap (row 0), middle (row 5), and end cap (row 10) of every segment
        for (const row of [0, 5, 10] as const) {
          expect(riverRowSpanXZ(segMesh, row), `${riverKey} seg=${seg} row=${row}`).toBeCloseTo(
            20.48,
            3,
          );
        }
      }

      // Also verify WaterInfo ribbon mesh start, middle, and end vertex pairs have full 20.48 m width
      const infoMesh = packed.value[`${riverKey}/water-info`] as MeshAsset;
      const infoPos = meshPositions(infoMesh);
      const pairCount = infoPos.length / 6;
      expect(pairCount).toBeGreaterThanOrEqual(3);
      for (const pairIdx of [0, Math.floor(pairCount / 2), pairCount - 1]) {
        const left = pairIdx * 2;
        const right = pairIdx * 2 + 1;
        const span = Math.hypot(
          Number(infoPos[right * 3]) - Number(infoPos[left * 3]),
          Number(infoPos[right * 3 + 2]) - Number(infoPos[left * 3 + 2]),
        );
        expect(span, `${riverKey} water-info pair=${pairIdx}`).toBeCloseTo(20.48, 3);
      }
    }
  });

  it('delegates closed-schema validation solely to validate.ts: strips optional undefined, rejects unknown defined keys and required undefined', async () => {
    const cleanWithOptionalUndefined = await buildWaterPackOutputs(
      {
        'zone/ok': {
          kind: 'water-zone',
          extentM: { spanXM: 32, spanZM: 32 },
          priority: undefined,
          waterInfo: { localExtentM: undefined },
        },
        'body/ok': {
          kind: 'water-body',
          type: 'ocean',
          zoneGuid: undefined,
          waveSetGuid: undefined,
        },
      },
      { packageId },
    );
    expect(cleanWithOptionalUndefined.ok).toBe(true);
    if (cleanWithOptionalUndefined.ok) {
      expectZeroUndefinedValues(cleanWithOptionalUndefined.value['zone/ok']);
      expectZeroUndefinedValues(cleanWithOptionalUndefined.value['body/ok']);
    }

    const invalidPayloads: readonly Record<string, unknown>[] = [
      { kind: 'water-zone', extentM: undefined },
      { kind: 'water-zone', extentM: { spanXM: 32, spanZM: 32 }, unknownZoneField: 1 },
      {
        kind: 'water-zone',
        extentM: { spanXM: 32, spanZM: 32 },
        waterInfo: { unknownInfoField: true },
      },
      { kind: 'water-wave-set', waveSource: undefined },
      {
        kind: 'water-wave-set',
        waveSource: { kind: 'generated', extraWaveSourceKey: 1 },
      },
      {
        kind: 'water-wave-set',
        waveSource: { kind: 'generated', generatorConfig: { extraGeneratorKey: 1 } },
      },
      { kind: 'water-body', type: undefined },
      { kind: 'water-body', type: 'ocean', extraBodyKey: 123 },
      {
        kind: 'water-body',
        type: 'river',
        spline: { points: [{ positionM: undefined }, { positionM: [10, 0, 0] }] },
      },
      {
        kind: 'water-body',
        type: 'river',
        spline: { points: [{ positionM: [0, 0, 0], extraPointKey: 1 }, { positionM: [10, 0, 0] }] },
      },
      {
        kind: 'water-body',
        type: 'ocean',
        flags: { extraFlagKey: true },
      },
      {
        kind: 'water-body',
        type: 'ocean',
        collision: { extraCollisionKey: 1 },
      },
    ];

    for (const [idx, bad] of invalidPayloads.entries()) {
      const res = await buildWaterPackOutputs({ [`bad/${idx}`]: bad }, { packageId });
      expect(res.ok, `expected payload #${idx} (${JSON.stringify(bad)}) to fail closed`).toBe(
        false,
      );
    }
  });
});
