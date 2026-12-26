import { definePack } from '@forgeax/engine/pack/source';
import { ok, type MaterialAsset } from '@forgeax/engine/types';
import { buildWaterPackOutputs, type WaterBodySourceInput, type WaterZoneSourceInput } from '@forgeax/engine/water';
import { GameConfig } from '../shared/game-config.ts';
import { nativeOceanWaveSource, oceanGuidText } from '../shared/native-ocean.ts';
import { PACKAGE_IDS } from '../shared/package-ids.ts';

export async function buildNativeOceanAssets() {
    const settings = GameConfig.nativeOcean;
    const z = settings.zone;
    const zone: WaterZoneSourceInput = {
      kind: 'water-zone',
      extentM: { spanXM: z.extent_m[0]!, spanZM: z.extent_m[1]! },
      tileSizeM: z.tile_size_m,
      tessellationFactor: z.tessellation_factor,
      lodScale: z.lod_scale,
      farExtentM: { spanXM: z.far_extent_m[0]!, spanZM: z.far_extent_m[1]! },
      farMaterialGuid: oceanGuidText('material/water/far-mesh'),
      waterInfo: {
        resolution: { widthPx: z.water_info_resolution, heightPx: z.water_info_resolution },
        format: 'rgba16f', blurRadius: 1, localTessellation: true,
        localExtentM: z.local_extent_m as [number, number, number],
      },
    };
    const ocean: WaterBodySourceInput = {
      kind: 'water-body', type: 'ocean',
      zoneGuid: oceanGuidText('zone/ocean'),
      waveSetGuid: oceanGuidText('waves/ocean'),
      surfaceMaterialGuid: oceanGuidText('material/water/ocean'),
      baseHeightM: z.base_height_m,
      fixedWaterDepthM: z.fixed_depth_m,
      targetWaveMaskDepthM: z.wave_mask_depth_m,
      shapeDilationM: z.shape_dilation_m,
      oceanExtentM: z.ocean_extent_m as [number, number],
      centerOnWaterZone: false,
      flags: { affectsWaterMesh: true, affectsWaterInfo: true, affectsLandscape: false },
      collision: { type: 'box', enabled: false },
      underwaterSettings: { enabled: false },
    };
    const cooked = await buildWaterPackOutputs({
      'zone/ocean': zone,
      'body/ocean': ocean,
      'waves/ocean': nativeOceanWaveSource(GameConfig.weather[GameConfig.session.default_weather_id as keyof typeof GameConfig.weather].wave_scale),
    }, {
      packageId: PACKAGE_IDS.water, includeMaterialClosure: true,
      normalResolution: settings.normal_resolution, noiseResolution: settings.noise_resolution,
    });
    if (!cooked.ok) return cooked;
    const outputs = cooked.value;
    const surface = outputs['material/water/ocean'] as MaterialAsset;
    const far = outputs['material/water/far-mesh'] as MaterialAsset;
    outputs['material/water/ocean'] = {
      ...surface,
      values: { ...surface.values, ...settings.optics },
    };
    outputs['material/water/far-mesh'] = { ...far, values: { ...far.values, ...settings.optics } };
    return ok(outputs);
}

export default definePack({
  schemaVersion: '2.0.0',
  packageId: PACKAGE_IDS.water,
  name: 'Sea Finishing / Native ocean',
  build: buildNativeOceanAssets,
});
