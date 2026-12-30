import { EngineContent } from '@forgeax/engine/content';
import { AssetGuid, definePackageId } from '@forgeax/engine/pack/source';

export const PACKAGE_IDS = {
  build: definePackageId('019f0c01-0000-7000-8000-000000000001'),
  clouds: definePackageId('019f0c01-0000-7000-8000-000000000002'),
  engine: definePackageId('019f0c01-0000-7000-8000-000000000003'),
  frontend: definePackageId('019f0c01-0000-7000-8000-000000000004'),
} as const;

export const cloudAssetGuid = (key: string): string =>
  AssetGuid.format(AssetGuid.derive(PACKAGE_IDS.clouds, key));

export const ROOT_GUIDS = {
  build: AssetGuid.format(AssetGuid.derive(PACKAGE_IDS.build, 'plugin/build')),
  engine: AssetGuid.format(AssetGuid.derive(PACKAGE_IDS.engine, 'plugin/engine')),
  frontend: AssetGuid.format(AssetGuid.derive(PACKAGE_IDS.frontend, 'plugin/frontend')),
} as const;

export const CLOUD_GUIDS = {
  generator: EngineContent.clouds.generators.base,
  cirrusGenerator: EngineContent.clouds.generators.cirrus,
  layoutPattern: EngineContent.clouds.textures.layoutPattern,
  layoutMask: EngineContent.clouds.textures.layoutMask,
  heightProfile: EngineContent.clouds.textures.heightProfile,
  bodyNoise: EngineContent.clouds.textures.bodyNoise,
  layoutCirrus: EngineContent.clouds.textures.layoutCirrus,
  profileCirrus: EngineContent.clouds.textures.profileCirrus,
  material: EngineContent.clouds.material,
  beerMaterial: cloudAssetGuid('material/hero-clouds-beer'),
  instances: {
    'golden-cumulus': cloudAssetGuid('instance/golden-cumulus'),
    'golden-cumulus-base': cloudAssetGuid('instance/golden-cumulus-base'),
    'alpine-midday': cloudAssetGuid('instance/alpine-midday'),
    'sunrise-cirrus': cloudAssetGuid('instance/sunrise-cirrus'),
    'storm-break': cloudAssetGuid('instance/storm-break'),
  },
} as const;

export type SkyPresetId = 'golden-cumulus' | 'alpine-midday' | 'sunrise-cirrus' | 'storm-break';
export type CameraPresetId =
  | 'golden-canyon'
  | 'above-cloud-sea'
  | 'inside-deck'
  | 'zenith-dome'
  | 'horizon-vista';

export interface SkyPresetSpec {
  readonly id: SkyPresetId;
  readonly label: string;
  readonly subtitle: string;
  readonly instanceKey: keyof typeof CLOUD_GUIDS.instances;
  readonly sunElevationDeg: number;
  readonly sunAzimuthDeg: number;
  readonly sunColor: readonly [number, number, number];
  readonly sunIntensity: number;
  readonly skylightIntensity: number;
  readonly exposure: number;
  readonly bloomThreshold: number;
  readonly bloomIntensity: number;
  readonly fogDensity: number;
  readonly fogHeightFalloff: number;
  readonly layer: {
    readonly bottomMeters: number;
    readonly thicknessMeters: number;
    readonly entryLimitMeters: number;
    readonly traceLimitMeters: number;
    readonly coverageBias: number;
    readonly phaseG: number;
    readonly phaseG2: number;
    readonly phaseBlend: number;
    readonly msContribution: number;
    readonly msOcclusion: number;
    readonly msEccentricity: number;
    readonly shadowSamples: number;
    readonly shadowDistanceMeters: number;
    readonly castCloudShadows: boolean;
    readonly shadowExtentMeters: number;
    readonly shadowResolution: number;
    readonly shadowMapSamples: number;
    readonly shadowStrength: number;
    readonly surfaceShadowStrength: number;
    readonly atmosphereShadowStrength: number;
    readonly viewSampleCountScale: number;
    readonly stopTransmittance: number;
  };
  readonly windVelocity: readonly [number, number, number];
  readonly defaultCamera: CameraPresetId;
}

// Shadow-map resolution and ray-sample scales normalize against 512 px and 16 samples.
// The presets specify the full projected width.
export function cloudPresetInputs({ layer, windVelocity }: SkyPresetSpec) {
  const {
    phaseG, phaseG2, phaseBlend, msContribution, msOcclusion, msEccentricity,
    shadowSamples, castCloudShadows, shadowExtentMeters, shadowResolution,
    shadowMapSamples, shadowStrength, surfaceShadowStrength, atmosphereShadowStrength,
    coverageBias, ...shell
  } = layer;
  return {
    shell: { ...shell, shadowViewSampleCountScale: shadowSamples / 10 },
    sun: {
      castCloudShadows, cloudShadowExtentMeters: shadowExtentMeters / 4,
      cloudShadowMapResolutionScale: shadowResolution / 512,
      cloudShadowRaySampleCountScale: shadowMapSamples / 16,
      cloudShadowStrength: shadowStrength,
      cloudShadowOnSurfaceStrength: surfaceShadowStrength,
      cloudShadowOnAtmosphereStrength: atmosphereShadowStrength,
    },
    parameters: {
      phase: [phaseG, phaseG2, phaseBlend],
      scattering: [msContribution, msOcclusion, msEccentricity],
      wind: windVelocity, coverageBias,
    } as const,
  };
}

export const SKY_PRESETS: readonly SkyPresetSpec[] = [
  {
    id: 'golden-cumulus',
    label: 'Golden Hour Cumulus',
    subtitle: 'Low backlit sun (10.5 deg), dual-lobe silver lining + sculptural cumulus',
    instanceKey: 'golden-cumulus',
    sunElevationDeg: 10.5,
    sunAzimuthDeg: -26,
    sunColor: [1.0, 0.78, 0.5],
    sunIntensity: 13.0,
    skylightIntensity: 0.75,
    exposure: 0.44,
    bloomThreshold: 2.4,
    bloomIntensity: 0.11,
    fogDensity: 0.000006,
    fogHeightFalloff: 0.00055,
    layer: {
      bottomMeters: 1500,
      thicknessMeters: 8500,
      entryLimitMeters: 350_000,
      traceLimitMeters: 130_000,
      coverageBias: -0.1,
      phaseG: 0.78,
      phaseG2: -0.26,
      phaseBlend: 0.34,
      msContribution: 0.44,
      msOcclusion: 0.42,
      msEccentricity: 0.54,
      shadowSamples: 12,
      shadowDistanceMeters: 16_000,
      castCloudShadows: true,
      shadowExtentMeters: 110_000,
      shadowResolution: 256,
      shadowMapSamples: 48,
      shadowStrength: 1.0,
      surfaceShadowStrength: 0.92,
      atmosphereShadowStrength: 0.85,
      viewSampleCountScale: 1.8,
      stopTransmittance: 0.005,
    },
    windVelocity: [55, 8, -38],
    defaultCamera: 'golden-canyon',
  },
  {
    id: 'alpine-midday',
    label: 'Alpine Midday Cumulus',
    subtitle: 'High sun (42 deg), crisp towering cauliflower billows and deep azure gaps',
    instanceKey: 'alpine-midday',
    sunElevationDeg: 42,
    sunAzimuthDeg: 34,
    sunColor: [1.0, 0.96, 0.92],
    sunIntensity: 12.0,
    skylightIntensity: 0.85,
    exposure: 0.42,
    bloomThreshold: 2.8,
    bloomIntensity: 0.08,
    fogDensity: 0.000005,
    fogHeightFalloff: 0.0006,
    layer: {
      bottomMeters: 1400,
      thicknessMeters: 7800,
      entryLimitMeters: 350_000,
      traceLimitMeters: 125_000,
      coverageBias: -0.16,
      phaseG: 0.64,
      phaseG2: -0.24,
      phaseBlend: 0.3,
      msContribution: 0.46,
      msOcclusion: 0.44,
      msEccentricity: 0.52,
      shadowSamples: 12,
      shadowDistanceMeters: 15_000,
      castCloudShadows: true,
      shadowExtentMeters: 100_000,
      shadowResolution: 256,
      shadowMapSamples: 48,
      shadowStrength: 1.0,
      surfaceShadowStrength: 0.95,
      atmosphereShadowStrength: 0.72,
      viewSampleCountScale: 1.8,
      stopTransmittance: 0.005,
    },
    windVelocity: [42, 5, -28],
    defaultCamera: 'golden-canyon',
  },
  {
    id: 'sunrise-cirrus',
    label: 'Sunrise Thin-Sheet Cirrus',
    subtitle: 'Dawn sun (6.5 deg), texture-overridden feathered cirrus ribbons',
    instanceKey: 'sunrise-cirrus',
    sunElevationDeg: 6.5,
    sunAzimuthDeg: -22,
    sunColor: [1.0, 0.68, 0.42],
    sunIntensity: 14.0,
    skylightIntensity: 0.72,
    exposure: 0.54,
    bloomThreshold: 2.2,
    bloomIntensity: 0.14,
    fogDensity: 0.000006,
    fogHeightFalloff: 0.0005,
    layer: {
      bottomMeters: 2600,
      thicknessMeters: 6800,
      entryLimitMeters: 350_000,
      traceLimitMeters: 155_000,
      coverageBias: -0.02,
      phaseG: 0.82,
      phaseG2: -0.18,
      phaseBlend: 0.28,
      msContribution: 0.56,
      msOcclusion: 0.38,
      msEccentricity: 0.56,
      shadowSamples: 10,
      shadowDistanceMeters: 14_000,
      castCloudShadows: true,
      shadowExtentMeters: 140_000,
      shadowResolution: 256,
      shadowMapSamples: 48,
      shadowStrength: 0.85,
      surfaceShadowStrength: 0.6,
      atmosphereShadowStrength: 0.65,
      viewSampleCountScale: 1.8,
      stopTransmittance: 0.005,
    },
    windVelocity: [95, 4, -65],
    defaultCamera: 'horizon-vista',
  },
  {
    id: 'storm-break',
    label: 'Storm Break Anvil',
    subtitle: 'Dramatic low sun (14 deg), dense towering storm clouds and deep undersides',
    instanceKey: 'storm-break',
    sunElevationDeg: 14.0,
    sunAzimuthDeg: -34,
    sunColor: [1.0, 0.82, 0.6],
    sunIntensity: 13.5,
    skylightIntensity: 0.58,
    exposure: 0.42,
    bloomThreshold: 2.4,
    bloomIntensity: 0.12,
    fogDensity: 0.00001,
    fogHeightFalloff: 0.00045,
    layer: {
      bottomMeters: 1100,
      thicknessMeters: 9400,
      entryLimitMeters: 350_000,
      traceLimitMeters: 130_000,
      coverageBias: 0.02,
      phaseG: 0.8,
      phaseG2: -0.28,
      phaseBlend: 0.36,
      msContribution: 0.38,
      msOcclusion: 0.48,
      msEccentricity: 0.5,
      shadowSamples: 12,
      shadowDistanceMeters: 18_000,
      castCloudShadows: true,
      shadowExtentMeters: 120_000,
      shadowResolution: 256,
      shadowMapSamples: 48,
      shadowStrength: 1.0,
      surfaceShadowStrength: 1.0,
      atmosphereShadowStrength: 0.95,
      viewSampleCountScale: 1.8,
      stopTransmittance: 0.005,
    },
    windVelocity: [75, 14, -48],
    defaultCamera: 'golden-canyon',
  },
];

export interface CameraPresetSpec {
  readonly id: CameraPresetId;
  readonly label: string;
  readonly position: readonly [number, number, number];
  readonly yawDeg: number;
  readonly pitchDeg: number;
  readonly fovDeg: number;
}

export const CAMERA_PRESETS: readonly CameraPresetSpec[] = [
  {
    id: 'golden-canyon',
    label: 'F1 · Golden Canyon',
    position: [0, 320, 0],
    yawDeg: -14,
    pitchDeg: 13,
    fovDeg: 52,
  },
  {
    id: 'above-cloud-sea',
    label: 'F2 · Above Cloud Sea',
    position: [3200, 6800, 6400],
    yawDeg: -22,
    pitchDeg: -8,
    fovDeg: 56,
  },
  {
    id: 'inside-deck',
    label: 'F3 · Inside Cloud Deck',
    position: [-2200, 3100, 3600],
    yawDeg: -18,
    pitchDeg: 5,
    fovDeg: 58,
  },
  {
    id: 'zenith-dome',
    label: 'F4 · Zenith Dome',
    position: [1200, 220, -1400],
    yawDeg: 18,
    pitchDeg: 40,
    fovDeg: 62,
  },
  {
    id: 'horizon-vista',
    label: 'F5 · Horizon Vista',
    position: [0, 950, 2000],
    yawDeg: -14,
    pitchDeg: 11,
    fovDeg: 52,
  },
];

export function sunDirectionFromAngles(
  elevationDeg: number,
  azimuthDeg: number,
): [number, number, number] {
  // Direction the light travels (toward ground), matching DirectionalLight.direction.
  const el = (elevationDeg * Math.PI) / 180;
  const az = (azimuthDeg * Math.PI) / 180;
  const cosEl = Math.cos(el);
  const toSunX = Math.sin(az) * cosEl;
  const toSunY = Math.sin(el);
  const toSunZ = -Math.cos(az) * cosEl;
  return [-toSunX, -toSunY, -toSunZ];
}

export function getSkyPreset(id: SkyPresetId): SkyPresetSpec {
  return SKY_PRESETS.find((p) => p.id === id) ?? SKY_PRESETS[0]!;
}

export function getCameraPreset(id: CameraPresetId): CameraPresetSpec {
  return CAMERA_PRESETS.find((c) => c.id === id) ?? CAMERA_PRESETS[0]!;
}
