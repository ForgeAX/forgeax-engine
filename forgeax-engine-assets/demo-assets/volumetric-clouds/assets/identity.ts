import { AssetGuid } from '@forgeax/engine/pack/guid';
import { definePackageId } from '@forgeax/engine/pack/source';

export const cloudPackageId = definePackageId('019a50a5-0000-7000-8000-000000000004');
export const cloudGuid = (key: string) => AssetGuid.format(AssetGuid.derive(cloudPackageId, key));
export const referenceCloudRef = { $asset: cloudGuid('material/reference-layout') } as const;
export const analyticUniformCloudRef = { $asset: cloudGuid('material/analytic-uniform') } as const;
export const bandCloudRef = { $asset: cloudGuid('material/cloud-band') } as const;
export const bandWideInstanceRef = { $asset: cloudGuid('instance/cloud-band-wide') } as const;

// The renderer compiles self-shadowing and the scattering loop count into the material.
export const proceduralCloudVariants = ([0, 1, 2] as const).flatMap(octaves =>
  [true, false].map(raymarchShadow => {
    const key = octaves === 2 && raymarchShadow ? 'material/reference-layout'
      : `material/reference-layout-${raymarchShadow ? 'ray' : 'map'}-${octaves}`;
    return { key, ref: { $asset: cloudGuid(key) }, octaves, raymarchShadow };
  }),
);

export const referenceParameters = {
  layoutScaleMeters: { kind: 'scalar', default: 256_000, unit: 'm', range: [1, 1_000_000] },
  coverageBias: { kind: 'scalar', default: -0.20000000298023224, unit: 'unitless', range: [-1, 1] },
  extinctionPerMeter: { kind: 'scalar', default: 0.008, unit: 'm^-1', range: [0, 1] },
  albedo: { kind: 'vector', default: [0.9800000190734863, 0.9800000190734863, 0.9800000190734863, 0.5] },
  layoutWeight: { kind: 'scalar', default: 1, unit: 'unitless', range: [0, 1] },
  maskWeight: { kind: 'scalar', default: 1, unit: 'unitless', range: [0, 1] },
  profileWeight: { kind: 'scalar', default: 1, unit: 'unitless', range: [0, 1] },
  bodyWeight: { kind: 'scalar', default: 1, unit: 'unitless', range: [0, 1] },
  erosionWeight: { kind: 'scalar', default: 1, unit: 'unitless', range: [0, 1] },
  phase: { kind: 'vector', default: [0, 0, 0] },
  scattering: { kind: 'vector', default: [1, 1, 1] },
  wind: { kind: 'vector', default: [0, 0, 0] },
  originMeters: { kind: 'vector', default: [0, 0, 0] },
  skipEmpty: { kind: 'scalar', default: 1, unit: 'unitless', range: [0, 1] },
  useDetail: { kind: 'static', default: false },
  layoutPattern: { kind: 'texture', default: cloudGuid('texture/layout-pattern'), dimension: '2d', colorSpace: 'linear', mipLevels: 1 },
  layoutMask: { kind: 'texture', default: cloudGuid('texture/layout-mask'), dimension: '2d', colorSpace: 'linear', mipLevels: 1 },
  heightProfile: { kind: 'texture', default: cloudGuid('texture/height-profile'), dimension: '2d', colorSpace: 'linear', mipLevels: 1 },
  bodyNoise: { kind: 'texture', default: cloudGuid('texture/body-noise'), dimension: '3d', colorSpace: 'linear', mipLevels: 1 },
} as const;

export const textureParameters = [
    { name: 'seed', type: 'u32', default: 0x4e554245, minimum: 0, maximum: 4294967295 },
    { name: 'resolution', type: 'enum', default: 'standard', values: ['standard', 'preview'] },
    { name: 'patternFrequency', type: 'u32', default: 8, minimum: 2, maximum: 32 },
    { name: 'patternCoverage', type: 'f32', default: 0.5, minimum: 0, maximum: 1 },
    { name: 'maskFrequency', type: 'u32', default: 4, minimum: 2, maximum: 32 },
    { name: 'maskContrast', type: 'f32', default: 1, minimum: 0.1, maximum: 4 },
    { name: 'profileBaseOffset', type: 'f32', default: 0, minimum: -0.25, maximum: 0.25 },
    { name: 'profileThickness', type: 'f32', default: 1, minimum: 0.25, maximum: 2 },
    { name: 'profileSoftness', type: 'f32', default: 0.15, minimum: 0.01, maximum: 0.4 },
    { name: 'bodyFrequency', type: 'u32', default: 4, minimum: 2, maximum: 32 },
    { name: 'bodyWorleyMix', type: 'f32', default: 0.5, minimum: 0, maximum: 1 },
    { name: 'bodyDetail', type: 'f32', default: 0.35, minimum: 0, maximum: 1 },
  ] as const;
