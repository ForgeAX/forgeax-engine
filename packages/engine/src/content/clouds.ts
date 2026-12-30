import { AssetGuid } from '@forgeax/engine-pack/guid';
import { CONTENT_PACKAGE_IDS, CONTENT_SOURCE_KEYS, contentGuid } from './ids.js';

/** Procedural volumetric cloud presets instantiated from `EngineContent.clouds.material`. */
export const CONTENT_CLOUD_PRESET_NAMES = [
  'cumulus',
  'stratocumulus',
  'overcast',
  'wispy',
] as const;
export type ContentCloudPresetName = (typeof CONTENT_CLOUD_PRESET_NAMES)[number];

function cloudGuid(sourceKey: string): string {
  return AssetGuid.format(contentGuid(CONTENT_PACKAGE_IDS.clouds, sourceKey));
}

const DEFAULT_LAYOUT_PATTERN_GUID = cloudGuid(CONTENT_SOURCE_KEYS.cloudTexture('layout-pattern'));
const DEFAULT_LAYOUT_MASK_GUID = cloudGuid(CONTENT_SOURCE_KEYS.cloudTexture('layout-mask'));
const DEFAULT_HEIGHT_PROFILE_GUID = cloudGuid(CONTENT_SOURCE_KEYS.cloudTexture('height-profile'));
const DEFAULT_BODY_NOISE_GUID = cloudGuid(CONTENT_SOURCE_KEYS.cloudTexture('body-noise'));
const CIRRUS_LAYOUT_PATTERN_GUID = cloudGuid(
  CONTENT_SOURCE_KEYS.cloudCirrusTexture('layout-cirrus'),
);
const CIRRUS_HEIGHT_PROFILE_GUID = cloudGuid(
  CONTENT_SOURCE_KEYS.cloudCirrusTexture('profile-cirrus'),
);

/** Public parameter contract of the built-in four-texture `EngineContent.clouds.material`. */
export const VOLUMETRIC_CLOUD_PARAMETERS = Object.freeze({
  layoutScaleMeters: Object.freeze({
    kind: 'scalar' as const,
    unit: 'm' as const,
    default: 90_000,
    range: Object.freeze([1_000, 1_000_000] as const),
    slider: Object.freeze([20_000, 250_000] as const),
    label: 'Layout Scale',
    group: 'Shape',
  }),
  coverageBias: Object.freeze({
    kind: 'scalar' as const,
    unit: 'unitless' as const,
    default: -0.1,
    range: Object.freeze([-1, 1] as const),
    slider: Object.freeze([-0.6, 0.5] as const),
    label: 'Coverage Bias',
    group: 'Shape',
  }),
  extinctionPerMeter: Object.freeze({
    kind: 'scalar' as const,
    unit: 'm^-1' as const,
    default: 0.026,
    range: Object.freeze([0, 1] as const),
    slider: Object.freeze([0.001, 0.08] as const),
    label: 'Extinction',
    group: 'Medium',
  }),
  albedo: Object.freeze({
    kind: 'vector' as const,
    default: Object.freeze([0.99, 0.985, 0.975, 0.46] as const),
    channels: Object.freeze(['R', 'G', 'B', 'AO'] as const),
    label: 'Albedo & AO',
    group: 'Lighting',
  }),
  maskWeight: Object.freeze({
    kind: 'scalar' as const,
    unit: 'unitless' as const,
    default: 0.65,
    range: Object.freeze([0, 1] as const),
    slider: Object.freeze([0, 1] as const),
    label: 'Regional Mask Weight',
    group: 'Shape',
  }),
  bodyWeight: Object.freeze({
    kind: 'scalar' as const,
    unit: 'unitless' as const,
    default: 1.0,
    range: Object.freeze([0, 2] as const),
    slider: Object.freeze([0, 1.5] as const),
    label: 'Body Noise Weight',
    group: 'Shape',
  }),
  erosionWeight: Object.freeze({
    kind: 'scalar' as const,
    unit: 'unitless' as const,
    default: 0.52,
    range: Object.freeze([0, 2] as const),
    slider: Object.freeze([0, 1.2] as const),
    label: 'Detail Erosion Weight',
    group: 'Detail',
    enabledBy: 'useDetail',
  }),
  bodyFrequency: Object.freeze({
    kind: 'vector' as const,
    default: Object.freeze([4.167, 4.444, 9.091] as const),
    channels: Object.freeze(['X', 'Y', 'Z'] as const),
    label: 'Body Noise Frequency',
    group: 'Shape',
  }),
  wind: Object.freeze({
    kind: 'vector' as const,
    default: Object.freeze([0, 0, 0] as const),
    channels: Object.freeze(['X', 'Y', 'Z'] as const),
    label: 'Wind Velocity (m/s)',
    group: 'Motion',
  }),
  phase: Object.freeze({
    kind: 'vector' as const,
    default: Object.freeze([0.72, -0.24, 0.32] as const),
    channels: Object.freeze(['Forward G', 'Back G', 'Blend'] as const),
    label: 'Dual-Lobe Phase',
    group: 'Lighting',
  }),
  scattering: Object.freeze({
    kind: 'vector' as const,
    default: Object.freeze([0.46, 0.44, 0.52] as const),
    channels: Object.freeze(['Contribution', 'Occlusion', 'Eccentricity'] as const),
    label: 'Multi-Scattering',
    group: 'Lighting',
  }),
  useDetail: Object.freeze({
    kind: 'static' as const,
    default: true,
    label: 'Enable 3D Detail Erosion',
    group: 'Detail',
  }),
  layoutPattern: Object.freeze({
    kind: 'texture' as const,
    default: DEFAULT_LAYOUT_PATTERN_GUID,
    dimension: '2d' as const,
    colorSpace: 'linear' as const,
    mipLevels: 1,
    label: 'Layout Pattern',
    group: 'Textures',
  }),
  layoutMask: Object.freeze({
    kind: 'texture' as const,
    default: DEFAULT_LAYOUT_MASK_GUID,
    dimension: '2d' as const,
    colorSpace: 'linear' as const,
    mipLevels: 1,
    label: 'Regional Mask',
    group: 'Textures',
  }),
  heightProfile: Object.freeze({
    kind: 'texture' as const,
    default: DEFAULT_HEIGHT_PROFILE_GUID,
    dimension: '2d' as const,
    colorSpace: 'linear' as const,
    mipLevels: 1,
    label: 'Height Profile',
    group: 'Textures',
  }),
  bodyNoise: Object.freeze({
    kind: 'texture' as const,
    default: DEFAULT_BODY_NOISE_GUID,
    dimension: '3d' as const,
    colorSpace: 'linear' as const,
    mipLevels: 1,
    label: '3D Body Noise',
    group: 'Textures',
  }),
});

export type VolumetricCloudParameterOverrides = Readonly<
  Partial<{
    layoutScaleMeters: number;
    coverageBias: number;
    extinctionPerMeter: number;
    albedo: readonly [number, number, number, number];
    maskWeight: number;
    bodyWeight: number;
    erosionWeight: number;
    bodyFrequency: readonly [number, number, number];
    wind: readonly [number, number, number];
    phase: readonly [number, number, number];
    scattering: readonly [number, number, number];
    useDetail: boolean;
    layoutPattern: string;
    layoutMask: string;
    heightProfile: string;
    bodyNoise: string;
  }>
>;

export const VOLUMETRIC_CLOUD_PRESETS: Readonly<
  Record<ContentCloudPresetName, VolumetricCloudParameterOverrides>
> = Object.freeze({
  cumulus: Object.freeze({
    layoutScaleMeters: 74_000,
    coverageBias: -0.14,
    extinctionPerMeter: 0.03,
    albedo: Object.freeze([0.995, 0.99, 0.985, 0.46] as const),
    maskWeight: 0.55,
    bodyWeight: 1.0,
    erosionWeight: 0.5,
    phase: Object.freeze([0.68, -0.24, 0.32] as const),
    scattering: Object.freeze([0.46, 0.44, 0.52] as const),
    useDetail: true,
  }),
  stratocumulus: Object.freeze({
    layoutScaleMeters: 92_000,
    coverageBias: -0.04,
    extinctionPerMeter: 0.022,
    albedo: Object.freeze([0.97, 0.975, 0.985, 0.44] as const),
    maskWeight: 0.72,
    bodyWeight: 0.95,
    erosionWeight: 0.56,
    phase: Object.freeze([0.74, -0.25, 0.34] as const),
    scattering: Object.freeze([0.44, 0.44, 0.52] as const),
    useDetail: true,
  }),
  overcast: Object.freeze({
    layoutScaleMeters: 110_000,
    coverageBias: 0.12,
    extinctionPerMeter: 0.034,
    albedo: Object.freeze([0.91, 0.92, 0.95, 0.36] as const),
    maskWeight: 0.92,
    bodyWeight: 0.9,
    erosionWeight: 0.44,
    phase: Object.freeze([0.78, -0.28, 0.36] as const),
    scattering: Object.freeze([0.38, 0.48, 0.5] as const),
    useDetail: true,
  }),
  wispy: Object.freeze({
    layoutPattern: CIRRUS_LAYOUT_PATTERN_GUID,
    heightProfile: CIRRUS_HEIGHT_PROFILE_GUID,
    layoutScaleMeters: 145_000,
    coverageBias: -0.02,
    extinctionPerMeter: 0.0095,
    albedo: Object.freeze([1.0, 0.975, 0.95, 0.72] as const),
    maskWeight: 0.0,
    bodyWeight: 0.85,
    erosionWeight: 0.82,
    phase: Object.freeze([0.82, -0.18, 0.28] as const),
    scattering: Object.freeze([0.56, 0.38, 0.56] as const),
    useDetail: false,
  }),
});
