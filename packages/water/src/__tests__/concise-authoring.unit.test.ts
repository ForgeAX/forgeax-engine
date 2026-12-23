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
import { GERSTNER_WAVES_OCEAN_GENERATOR_DEFAULTS, waterWaveAmplitudeBound } from '../waves.js';
import { createWaterZoneViewWindow } from '../zone-view-window.js';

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
  const left = row * 2;
  const right = row * 2 + 1;
  return Math.hypot(
    Number(pos[right * 3]) - Number(pos[left * 3]),
    Number(pos[right * 3 + 2]) - Number(pos[left * 3 + 2]),
  );
}

describe('concise Water Pack authoring defaults', () => {
  it('cooks a 5-line generated wind wave set with Simple Gerstner defaults and auto-computed maxWaveHeightM', async () => {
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
    expect('depthMaskM' in waveSet).toBe(false);
    expect(waveSet.generatorId).toBe(SIMPLE_GERSTNER_WAVE_GENERATOR_ID);
    expect(waveSet.generatorVersion).toBe(SIMPLE_GERSTNER_WAVE_GENERATOR_VERSION);
    expect(waveSet.timeSource).toBe('scene-clock');
    expect(waveSet.waves).toHaveLength(SIMPLE_GERSTNER_WAVE_GENERATOR_DEFAULTS.count);
    expect(waveSet.waves[0]?.amplitudeM).toBeCloseTo(0.8, 5);
    expect(waveSet.waves[0]?.steepness).toBeCloseTo(0.2, 5);
    expect(waveSet.waves.every((w) => w.steepness >= 0.2 - 1e-6 && w.steepness <= 0.4 + 1e-6)).toBe(
      true,
    );
    expect(waveSet.maxWaveHeightM).toBeGreaterThanOrEqual(waterWaveAmplitudeBound(waveSet.waves));
  });

  it('normalizes concise WaterZone inputs with defaults (512x512, 24m tile, blurRadius 1) and scales effectiveTileSizeM at MaxDimensionInTiles=256', async () => {
    const packed = await buildWaterPackOutputs(
      {
        'zone/default': {
          kind: 'water-zone',
        },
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

    const defZone = packed.value['zone/default'];
    const small = packed.value['zone/small'];
    const large = packed.value['zone/large'];
    expect(defZone?.kind).toBe('water-zone');
    expect(small?.kind).toBe('water-zone');
    expect(large?.kind).toBe('water-zone');
    if (
      defZone?.kind !== 'water-zone' ||
      small?.kind !== 'water-zone' ||
      large?.kind !== 'water-zone'
    ) {
      return;
    }

    expectZeroUndefinedValues(defZone);
    expectZeroUndefinedValues(small);
    expectZeroUndefinedValues(large);
    expect(validateWaterRuntimeAsset(defZone).ok).toBe(true);
    expect(validateWaterRuntimeAsset(small).ok).toBe(true);
    expect(validateWaterRuntimeAsset(large).ok).toBe(true);
    expect(defZone.extentM).toEqual({ spanXM: 512, spanZM: 512 });
    expect(small).toMatchObject({
      tileSizeM: 24,
      tessellationFactor: 6,
      lodScale: 1,
      waterInfo: {
        resolution: { widthPx: 64, heightPx: 64 },
        format: 'rgba16f',
        blurRadius: 1,
        localTessellation: false,
      },
    });
    expect(large.tileSizeM).toBe(24);
    expect(large.farMaterialGuid).toBe(WaterContent.materials['far-mesh']);
    expect(large.waterInfo.resolution).toEqual({ widthPx: 512, heightPx: 512 });
    expect(large.waterInfo.blurRadius).toBe(1);

    const scaledWindow = createWaterZoneViewWindow(
      {
        guid: guid('zone/scaled'),
        generation: 1,
        worldMatrixM: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
        asset: { ...large, extentM: { spanXM: 16384, spanZM: 16384 } },
      },
      'main',
      [0, 10, 0],
      1,
    );
    expect(scaledWindow.effectiveTileSizeM).toBe(48);

    for (const zone of [defZone, small, large]) {
      const maxSpanM = Math.max(zone.extentM.spanXM, zone.extentM.spanZM);
      const rawHalfTiles =
        2 ** Math.ceil(Math.log2(Math.max(1, Math.floor(maxSpanM / 2 / zone.tileSizeM))));
      const bias = Math.max(0, Math.ceil(Math.log2(rawHalfTiles / 256)));
      const effectiveTileSizeM = zone.tileSizeM * 2 ** bias;
      const halfTiles = Math.max(1, Math.ceil(rawHalfTiles * 2 ** -bias));
      expect(halfTiles).toBeLessThanOrEqual(256);

      const water = new WaterSystem();
      water.upsertZone({ guid: guid('zone/test'), asset: zone });
      const pub = water.buildZoneMeshView(guid('zone/test'), 'main', [0, 10, 0]);
      expect(pub).toBeDefined();
      expect(pub?.window.effectiveTileSizeM).toBe(effectiveTileSizeM);
      expect(pub?.quadTree.nodeCount ?? 0).toBeLessThanOrEqual(MAX_WATER_MESH_TREE_NODES);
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
    expect(lake.underwaterPostProcessMaterialGuid).toBe(WaterContent.materials.underwater);
    expect('maxWaveHeightM' in lake).toBe(false);
    expect(lake.geometrySnapshot?.queryVolume.maximumYM).toBeCloseTo(0.2, 6);
    expect(lake.queryFootprint).toEqual(expect.arrayContaining(corners));
    expect(lake.spline.closed).toBe(true);
    expect(lake.spline.interpolationVersion).toBe('water-spline/2');

    expect(oceanZone.surfaceMaterialGuid).toBe(WaterContent.materials.ocean);
    expect(oceanZone.oceanExtentM).toEqual([384, 256]);
    expect(oceanZone.centerOnWaterZone).toBe(true);
    expect(oceanZone.oceanCenterM).toEqual([0, 0]);
    expect('maxWaveHeightM' in oceanZone).toBe(false);
    expect(oceanZone.spline.points).toEqual([]);
    expect(oceanZone.geometrySnapshot?.queryFootprint.holes).toEqual([]);
    expect(oceanZone.visibleMeshGuid).toBeDefined();

    expect(oceanStandalone.oceanExtentM).toEqual([384, 256]);
    expect(oceanStandalone.centerOnWaterZone).toBe(true);
    expect('maxWaveHeightM' in oceanStandalone).toBe(false);
    expect(oceanStandalone.spline.points).toEqual([]);
    expect(oceanStandalone.geometrySnapshot?.queryFootprint.holes).toEqual([]);
    expect(oceanStandalone.visibleMeshGuid).toBeDefined();

    expect(custom.surfaceMaterialGuid).toBe(WaterContent.materials.custom);
    expect(custom.underwaterPostProcessMaterialGuid).toBe(WaterContent.materials.underwater);
    expect(custom.flags).toEqual({
      affectsWaterInfo: false,
      affectsWaterMesh: false,
      affectsLandscape: false,
    });
  });

  it('cooks concise Ocean with central island hole (cutout) and excludes hole interior from mesh and runtime queries', async () => {
    const islandHole = [
      [-4, -4],
      [4, -4],
      [4, 4],
      [-4, 4],
    ] as const;
    const packed = await buildWaterPackOutputs(
      {
        'body/ocean-island': {
          kind: 'water-body',
          type: 'ocean',
          oceanExtentM: [40, 40],
          centerOnWaterZone: false,
          shapeDilationM: 0,
          spline: {
            closed: true,
            points: islandHole.map(([x, z]) => ({
              positionM: [x, 0, z],
              interpolationMode: 'linear' as const,
            })),
          },
        },
      },
      { packageId },
    );
    expect(packed.ok, packed.ok ? '' : JSON.stringify(packed.error)).toBe(true);
    if (!packed.ok) return;

    const lake = packed.value['body/ocean-island'];
    expect(lake?.kind).toBe('water-body');
    if (lake?.kind !== 'water-body') return;
    expectZeroUndefinedValues(lake);
    expect(validateWaterRuntimeAsset(lake).ok).toBe(true);
    expect(lake.geometrySnapshot?.queryFootprint.holes).toHaveLength(1);

    const visibleMesh = packed.value['body/ocean-island/visible-mesh'] as MeshAsset;
    const waterInfoMesh = packed.value['body/ocean-island/water-info'] as MeshAsset;
    expect(visibleMesh.kind).toBe('mesh');
    expect(waterInfoMesh.kind).toBe('mesh');
    // 40m * 40m (1600 m^2) minus 8m * 8m island cutout (64 m^2) = 1536 m^2
    expect(meshAreaXZ(visibleMesh)).toBeCloseTo(1536, 3);
    expect(meshAreaXZ(waterInfoMesh)).toBeCloseTo(1536, 3);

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

    const water = new WaterSystem();
    const bodyId = guid('body/ocean-island');
    const snapshot = water.upsertBody({ guid: bodyId, sourceVersion: '1', asset: lake });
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
    expect(viewInIslandHole.intersection).toBe('above-water');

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

    const oceanWithHolesField = await buildWaterPackOutputs(
      {
        'body/bad-ocean-holes': {
          kind: 'water-body',
          type: 'ocean',
          holes: [islandHole],
        } as never,
      },
      { packageId },
    );
    expect(oceanWithHolesField.ok).toBe(false);
  });

  it('preserves full 20.48 m river bank width at start, middle bends, and end across S-curve, 90-degree L-bend, and hook-shaped rivers', async () => {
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
        'river/hook': {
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
      ['river/hook', 2],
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
        for (const row of [0, 8, 16] as const) {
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
      { kind: 'water-zone', extentM: { spanXM: -1, spanZM: 32 } },
      { kind: 'water-zone', extentM: { spanXM: 32, spanZM: 32 }, unknownZoneField: 1 },
      {
        kind: 'water-zone',
        extentM: { spanXM: 32, spanZM: 32 },
        waterInfo: { unknownInfoField: true },
      },
      { kind: 'water-wave-set', unknownWaveSetKey: 1 },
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
        spline: { points: [{ positionM: [Number.NaN, 0, 0] }, { positionM: [10, 0, 0] }] },
      },
      {
        kind: 'water-body',
        type: 'river',
        spline: {
          extraSplineKey: 1,
          points: [{ positionM: [0, 0, 0] }, { positionM: [10, 0, 0] }],
        },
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

  it('applies default channelDepthM (Ocean 20m / Lake 5m / River 2.56m) and Ocean wave smallWaveSteepness = 0.1', async () => {
    const packed = await buildWaterPackOutputs(
      {
        'zone/main': { kind: 'water-zone', extentM: { spanXM: 256, spanZM: 256 } },
        'waves/ocean': { kind: 'water-wave-set', waveSource: { kind: 'generated', seed: 7 } },
        'waves/lake': { kind: 'water-wave-set', waveSource: { kind: 'generated', seed: 7 } },
        'body/ocean': {
          kind: 'water-body',
          type: 'ocean',
          zoneGuid: guid('zone/main'),
          waveSetGuid: guid('waves/ocean'),
        },
        'body/lake': {
          kind: 'water-body',
          type: 'lake',
          zoneGuid: guid('zone/main'),
          waveSetGuid: guid('waves/lake'),
          spline: {
            points: [
              { positionM: [-10, 0, -10] },
              { positionM: [10, 0, -10] },
              { positionM: [10, 0, 10] },
              { positionM: [-10, 0, 10] },
            ],
          },
        },
        'body/river': {
          kind: 'water-body',
          type: 'river',
          zoneGuid: guid('zone/main'),
          spline: {
            points: [{ positionM: [0, 4, -20] }, { positionM: [0, 0, 20] }],
          },
        },
      },
      { packageId },
    );
    expect(packed.ok).toBe(true);
    if (!packed.ok) return;
    const ocean = packed.value['body/ocean'];
    const lake = packed.value['body/lake'];
    const river = packed.value['body/river'];
    const oceanWaves = packed.value['waves/ocean'];
    const lakeWaves = packed.value['waves/lake'];
    expect(ocean?.kind === 'water-body' ? ocean.channelDepthM : undefined).toBe(20.0);
    expect(lake?.kind === 'water-body' ? lake.channelDepthM : undefined).toBe(5.0);
    expect(river?.kind === 'water-body' ? river.channelDepthM : undefined).toBe(2.56);
    expect(GERSTNER_WAVES_OCEAN_GENERATOR_DEFAULTS.smallWaveSteepness).toBe(0.1);
    expect(GERSTNER_WAVES_OCEAN_GENERATOR_DEFAULTS.largeWaveSteepness).toBe(0.2);
    if (oceanWaves?.kind === 'water-wave-set' && lakeWaves?.kind === 'water-wave-set') {
      const lastOceanWave = oceanWaves.waves[oceanWaves.waves.length - 1];
      const lastLakeWave = lakeWaves.waves[lakeWaves.waves.length - 1];
      expect(lastOceanWave?.steepness).toBeCloseTo(0.2 + (0.1 - 0.2) * (15 / 16), 5);
      expect(lastLakeWave?.steepness).toBeCloseTo(0.2 + (0.4 - 0.2) * (15 / 16), 5);
    }
  });
});
