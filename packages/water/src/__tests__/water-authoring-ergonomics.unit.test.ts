import { AssetGuid, definePackageId } from '@forgeax/engine-pack/source';
import { describe, expect, it } from 'vitest';
import { WaterContent } from '../content.js';
import {
  buildWaterMaterialFamily,
  buildWaterPackOutputs,
  type WaterBodyInput,
  type WaterWaveSetInput,
  type WaterZoneInput,
  waterMaterialFamilySlots,
} from '../index.js';

describe('Water UE-aligned authoring ergonomics & built-in content', () => {
  const pkgId = definePackageId('019fc0e7-2000-7000-8000-000000000001');

  it('supports root staticSwitches, per-branch branchStaticSwitches, and branchValues without manual patching', () => {
    const family = buildWaterMaterialFamily(
      pkgId,
      'material/water',
      { roughness: 0.03 },
      {
        stockTextures: true,
        staticSwitches: { waterSsr: false },
        branchStaticSwitches: {
          ocean: { waterSsr: true, waterRefraction: true },
          far: { waterSsr: false, waterRefraction: false },
        },
        branchValues: {
          far: { roughness: 0.09, distantNormalStrength: 0.22 },
        },
      },
    );

    expect(family.outputs['material/water/root']?.staticSwitches?.waterSsr).toBe(false);
    expect(family.outputs['material/water/ocean']?.staticSwitches?.waterSsr).toBe(true);
    expect(family.outputs['material/water/ocean']?.staticSwitches?.waterRefraction).toBe(true);
    expect(family.outputs['material/water/far']?.staticSwitches?.waterSsr).toBe(false);
    expect(family.outputs['material/water/far']?.staticSwitches?.waterRefraction).toBe(false);
    expect(family.outputs['material/water/far']?.values?.roughness).toBe(0.09);
    expect(family.outputs['material/water/far']?.values?.distantNormalStrength).toBe(0.22);
    expect(family.outputs['material/water/ocean']?.values?.roughness).toBe(0.03);
    expect(family.outputs['material/water/ocean']?.values?.waterNormalTexture).toBeDefined();

    expect(() =>
      buildWaterMaterialFamily(
        pkgId,
        'material/water',
        {},
        {
          branchStaticSwitches: { ['nonexistent' as 'ocean']: { waterSsr: false } },
        },
      ),
    ).toThrow(/branchStaticSwitches/);
    expect(() =>
      buildWaterMaterialFamily(
        pkgId,
        'material/water',
        {},
        {
          branchValues: { ['nonexistent' as 'ocean']: { roughness: 0.1 } },
        },
      ),
    ).toThrow(/branchValues/);
  });

  it('accepts WaterContent.materials directly in waterMaterialFamilySlots', () => {
    const slots = waterMaterialFamilySlots(WaterContent.materials, 'ocean');
    expect(slots).toEqual({
      surfaceMaterialGuid: WaterContent.materials.ocean,
      waterInfoMaterialGuid: WaterContent.materials['water-info'],
      lodMaterialGuid: WaterContent.materials['ocean-lod'],
      underwaterPostProcessMaterialGuid: WaterContent.materials.underwater,
    });
  });

  it('cooks minimal UE-aligned WaterZoneInput, WaterWaveSetInput, and WaterBodyInput with automatic defaults', async () => {
    const guid = (k: string) => AssetGuid.format(AssetGuid.derive(pkgId, k));
    const zone: WaterZoneInput = {
      kind: 'water-zone',
      extentM: { spanXM: 640, spanZM: 640 },
      farExtentM: { spanXM: 3200, spanZM: 3200 },
      farOwnerBodyGuid: guid('body/ocean'),
    };
    const waves: WaterWaveSetInput = {
      kind: 'water-wave-set',
      waveSource: {
        kind: 'generated',
        seed: 42,
        generatorConfig: { count: 8, amplitudeMaxM: 0.12 },
      },
    };
    const ocean: WaterBodyInput = {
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
      lodMaterialGuid: WaterContent.materials['ocean-lod'],
      underwaterPostProcessMaterialGuid: WaterContent.materials.underwater,
      oceanExtentM: [640, 640],
    });
  });
});
