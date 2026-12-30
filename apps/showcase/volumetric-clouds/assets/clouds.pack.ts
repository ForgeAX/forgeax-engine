import { EngineContent, VOLUMETRIC_CLOUD_PARAMETERS } from '@forgeax/engine/content';
import { definePack } from '@forgeax/engine/pack/source';
import { Materials } from '@forgeax/engine/render';
import type { CloudParameterValue } from '@forgeax/engine/render/authoring';
import { ok } from '@forgeax/engine/types';
import {
  CLOUD_GUIDS,
  cloudPresetInputs,
  getSkyPreset,
  PACKAGE_IDS,
  type SkyPresetId,
} from './shared/presets.ts';

function cloudInstance(id: SkyPresetId, overrides: Record<string, CloudParameterValue>) {
  return Materials.volume.cloudInstance({
    material: EngineContent.clouds.material,
    parameters: VOLUMETRIC_CLOUD_PARAMETERS,
    overrides: { ...cloudPresetInputs(getSkyPreset(id)).parameters, ...overrides },
  });
}

export default definePack({
  schemaVersion: '2.0.0',
  name: 'hero-volumetric-clouds',
  packageId: PACKAGE_IDS.clouds,
  build: () =>
    ok({
      // Beer-shadow comparison variant sharing the built-in four-texture parameter contract.
      'material/hero-clouds-beer': Materials.volume.cloud({
        source: 'beer-shadow-cloud.wgsl',
        parameters: VOLUMETRIC_CLOUD_PARAMETERS,
        settings: {
          advanced: true,
          conservative: true,
          overrideAO: true,
          octaves: 2,
          raymarchShadow: false,
        },
      }),
      'instance/golden-cumulus': cloudInstance('golden-cumulus', {
        layoutScaleMeters: 78_000,
        extinctionPerMeter: 0.026,
        albedo: [0.99, 0.975, 0.955, 0.44],
        maskWeight: 0.65,
        bodyWeight: 1.0,
        erosionWeight: 0.52,
        useDetail: true,
      }),
      'instance/golden-cumulus-base': cloudInstance('golden-cumulus', {
        layoutScaleMeters: 78_000,
        extinctionPerMeter: 0.026,
        albedo: [0.99, 0.975, 0.955, 0.44],
        maskWeight: 0.65,
        bodyWeight: 1.0,
        erosionWeight: 0.85,
        useDetail: false,
      }),
      'instance/alpine-midday': cloudInstance('alpine-midday', {
        layoutScaleMeters: 72_000,
        extinctionPerMeter: 0.032,
        albedo: [0.995, 0.995, 1.0, 0.46],
        maskWeight: 0.45,
        bodyWeight: 1.0,
        erosionWeight: 0.5,
        useDetail: true,
      }),
      // Built-in GPU-generated cirrus texture override via cloud-material-instance.
      'instance/sunrise-cirrus': cloudInstance('sunrise-cirrus', {
        layoutPattern: CLOUD_GUIDS.layoutCirrus,
        heightProfile: CLOUD_GUIDS.profileCirrus,
        layoutScaleMeters: 145_000,
        extinctionPerMeter: 0.0095,
        albedo: [1.0, 0.96, 0.92, 0.72],
        maskWeight: 0.0,
        bodyWeight: 0.85,
        erosionWeight: 0.82,
        useDetail: false,
      }),
      'instance/storm-break': cloudInstance('storm-break', {
        layoutScaleMeters: 84_000,
        extinctionPerMeter: 0.038,
        albedo: [0.9, 0.91, 0.95, 0.34],
        maskWeight: 0.95,
        bodyWeight: 1.0,
        erosionWeight: 0.48,
        useDetail: true,
      }),
    }),
});
