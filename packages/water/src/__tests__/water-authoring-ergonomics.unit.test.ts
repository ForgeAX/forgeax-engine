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
});
