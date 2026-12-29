import { AssetGuid, definePackageId } from '@forgeax/engine-pack/source';
import type { MaterialAsset } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import {
  WATER_CONTENT_TEXTURE_BINDINGS,
  WaterContent,
  waterContentMaterialSlots,
} from '../content.js';
import {
  buildWaterPackOutputs,
  createWaterMaterialAsset,
  createWaterMaterialFamilyClosure,
  WATER_MATERIAL_SOURCE_KEYS,
  type WaterBodySourceInput,
  type WaterWaveSetSourceInput,
  type WaterZoneSourceInput,
} from '../index.js';

describe('Water authoring ergonomics & built-in content', () => {
  const pkgId = definePackageId('019fc0e7-2000-7000-8000-000000000001');

  it('supports closure staticSwitches and per-kind createWaterMaterialAsset overrides cleanly', () => {
    const closure = createWaterMaterialFamilyClosure(pkgId, {
      staticSwitches: {
        waterBakedSimulation: false,
        waterFluidSimulation: true,
        waterOceanPatch: true,
      },
    });
    const ocean = closure.assetsBySourceKey[WATER_MATERIAL_SOURCE_KEYS.ocean] as MaterialAsset;
    const far = closure.assetsBySourceKey[WATER_MATERIAL_SOURCE_KEYS.farMesh] as MaterialAsset;
    expect(ocean.staticSwitches).toEqual({
      waterBakedSimulation: false,
      waterFluidSimulation: true,
      waterOceanPatch: true,
    });
    expect(far.staticSwitches).toEqual({
      waterBakedSimulation: false,
      waterFluidSimulation: false,
      waterOceanPatch: false,
    });

    const customFar = createWaterMaterialAsset({
      kind: 'far-mesh',
      textures: WATER_CONTENT_TEXTURE_BINDINGS,
      overrides: { waterRoughness: 0.09, distantNormalStrength: 0.22 },
    });
    expect(customFar.values?.waterRoughness).toBe(0.09);
    expect(customFar.values?.distantNormalStrength).toBe(0.22);
    expect(ocean.values?.waterNormalTexture).toBeDefined();
  });

  it('maps stock WaterContent material slots cleanly without retired lodMaterialGuid', () => {
    const slots = waterContentMaterialSlots('ocean');
    expect(slots).toEqual({
      surfaceMaterialGuid: WaterContent.materials.ocean,
      waterInfoMaterialGuid: WaterContent.materials['water-info'],
      underwaterPostProcessMaterialGuid: WaterContent.materials.underwater,
    });
  });

  it('cooks minimal WaterZoneSourceInput, WaterWaveSetSourceInput, and WaterBodySourceInput with automatic defaults', async () => {
    const guid = (k: string) => AssetGuid.format(AssetGuid.derive(pkgId, k));
    const zone: WaterZoneSourceInput = {
      kind: 'water-zone',
      extentM: { spanXM: 640, spanZM: 640 },
      farExtentM: { spanXM: 3200, spanZM: 3200 },
      farWaterLevelM: 0,
      farOwnerBodyGuid: guid('body/ocean'),
    };
    const waves: WaterWaveSetSourceInput = {
      kind: 'water-wave-set',
      waveSource: {
        kind: 'generated',
        seed: 42,
        generatorConfig: { count: 8, amplitudeMaxM: 0.12 },
      },
    };
    const ocean: WaterBodySourceInput = {
      kind: 'water-body',
      type: 'ocean',
      zoneGuid: guid('zone/ocean'),
      waveSetGuid: guid('waves/ocean'),
      fixedWaterDepthM: 6,
      spline: {
        closed: true,
        points: [
          { positionM: [-8, 0, -8] },
          { positionM: [8, 0, -8] },
          { positionM: [8, 0, 8] },
          { positionM: [-8, 0, 8] },
        ],
      },
    };

    const cooked = await buildWaterPackOutputs(
      { 'zone/ocean': zone, 'waves/ocean': waves, 'body/ocean': ocean },
      { packageId: pkgId },
    );
    expect(cooked.ok, cooked.ok ? '' : JSON.stringify(cooked.error)).toBe(true);
    if (!cooked.ok) return;
    const body = cooked.value['body/ocean'];
    expect(body).toMatchObject({
      kind: 'water-body',
      type: 'ocean',
      surfaceMaterialGuid: WaterContent.materials.ocean,
      waterInfoMaterialGuid: WaterContent.materials['water-info'],
      underwaterPostProcessMaterialGuid: WaterContent.materials.underwater,
      oceanExtentM: [640, 640],
    });
  });

  it('produces standalone custom SLW material assets with zero required texture inputs', () => {
    const standalone = createWaterMaterialAsset({
      kind: 'custom',
      overrides: {
        absorptionDistanceM: [0.35, 1.4, 2.8],
        absorptionScale: 2.5,
        scatteringColor: [0.02, 0.14, 0.22],
        scatteringScalePerM: 0.06,
        waterRoughness: 0.03,
      },
    });
    expect(standalone.surface?.model).toBe('single-layer-water');
    expect(standalone.values?.absorptionDistanceM).toEqual([0.35, 1.4, 2.8]);
    expect(standalone.values?.absorptionScale).toBe(2.5);
    expect(standalone.values?.scatteringColor).toEqual([0.02, 0.14, 0.22]);
    expect(standalone.values?.scatteringScalePerM).toBe(0.06);
    expect(standalone.values?.waterRoughness).toBe(0.03);
    expect(standalone.values?.waterNormalTexture).toBeUndefined();
  });

  it('reports field-level diagnostics for invalid WaterZone fields instead of opaque schema errors', async () => {
    const guid = (k: string) => AssetGuid.format(AssetGuid.derive(pkgId, k));
    const invalidZone = {
      kind: 'water-zone',
      extentM: { spanXM: 640, spanZM: 640 },
      waterInfo: {
        resolution: { widthPx: 256, heightPx: 256 },
        blurRadius: 1.5,
      },
      farOwnerBodyGuid: guid('body/ocean'),
    } as unknown as WaterZoneSourceInput;
    const waves: WaterWaveSetSourceInput = {
      kind: 'water-wave-set',
      waveSource: { kind: 'generated', seed: 1, generatorConfig: { count: 4 } },
    };
    const ocean: WaterBodySourceInput = {
      kind: 'water-body',
      type: 'ocean',
      zoneGuid: guid('zone/ocean'),
      waveSetGuid: guid('waves/ocean'),
      spline: {
        closed: true,
        points: [
          { positionM: [-8, 0, -8] },
          { positionM: [8, 0, -8] },
          { positionM: [8, 0, 8] },
          { positionM: [-8, 0, 8] },
        ],
      },
    };

    const cooked = await buildWaterPackOutputs(
      { 'zone/ocean': invalidZone, 'waves/ocean': waves, 'body/ocean': ocean },
      { packageId: pkgId },
    );
    expect(cooked.ok).toBe(false);
    if (cooked.ok) return;
    expect(JSON.stringify(cooked.error)).toContain('waterInfo.blurRadius');
  });
});
