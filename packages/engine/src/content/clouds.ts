/** Procedural volumetric cloud presets instantiated from `EngineContent.clouds.material`. */
export const CONTENT_CLOUD_PRESET_NAMES = [
  'cumulus',
  'stratocumulus',
  'overcast',
  'wispy',
] as const;
export type ContentCloudPresetName = (typeof CONTENT_CLOUD_PRESET_NAMES)[number];

/** Public parameter contract of the built-in `EngineContent.clouds.material`. */
export const SIMPLE_VOLUMETRIC_CLOUD_PARAMETERS = Object.freeze({
  extinctionPerMeter: Object.freeze({
    kind: 'scalar' as const,
    unit: 'm^-1' as const,
    default: 0.006,
    range: Object.freeze([0, 0.2] as const),
    label: 'Extinction',
    group: 'Medium',
  }),
  windVelocity: Object.freeze({
    kind: 'vector' as const,
    default: Object.freeze([0, 0, 0] as const),
    label: 'Wind velocity (m/s)',
    group: 'Shape',
  }),
  coverage: Object.freeze({
    kind: 'scalar' as const,
    unit: 'unitless' as const,
    default: 0.5,
    range: Object.freeze([0, 1] as const),
    label: 'Cloud Coverage',
    group: 'Shape',
  }),
  weatherScaleMeters: Object.freeze({
    kind: 'scalar' as const,
    unit: 'm' as const,
    default: 18000,
    range: Object.freeze([1000, 200000] as const),
    label: 'Weather Scale',
    group: 'Shape',
  }),
  shapeScaleMeters: Object.freeze({
    kind: 'scalar' as const,
    unit: 'm' as const,
    default: 2400,
    range: Object.freeze([200, 40000] as const),
    label: 'Base Shape Scale',
    group: 'Shape',
  }),
  detailScaleMeters: Object.freeze({
    kind: 'scalar' as const,
    unit: 'm' as const,
    default: 520,
    range: Object.freeze([50, 10000] as const),
    label: 'Detail Erosion Scale',
    group: 'Detail',
  }),
  erosionStrength: Object.freeze({
    kind: 'scalar' as const,
    unit: 'unitless' as const,
    default: 0.38,
    range: Object.freeze([0, 1] as const),
    label: 'Erosion Strength',
    group: 'Detail',
  }),
  anvilBias: Object.freeze({
    kind: 'scalar' as const,
    unit: 'unitless' as const,
    default: 0.15,
    range: Object.freeze([0, 1] as const),
    label: 'Anvil Bias',
    group: 'Shape',
  }),
  albedo: Object.freeze({
    kind: 'vector' as const,
    default: Object.freeze([0.98, 0.98, 0.98] as const),
    label: 'Albedo',
    group: 'Lighting',
  }),
  ambientOcclusion: Object.freeze({
    kind: 'scalar' as const,
    unit: 'unitless' as const,
    default: 0.5,
    range: Object.freeze([0, 1] as const),
    label: 'Ambient Occlusion',
    group: 'Lighting',
  }),
  detail: Object.freeze({
    kind: 'static' as const,
    default: true,
    label: 'Enable 3D Detail Erosion',
    group: 'Detail',
  }),
});

export type SimpleVolumetricCloudParameterOverrides = Readonly<
  Partial<{
    extinctionPerMeter: number;
    windVelocity: readonly [number, number, number];
    coverage: number;
    weatherScaleMeters: number;
    shapeScaleMeters: number;
    detailScaleMeters: number;
    erosionStrength: number;
    anvilBias: number;
    albedo: readonly [number, number, number];
    ambientOcclusion: number;
    detail: boolean;
  }>
>;

export const SIMPLE_VOLUMETRIC_CLOUD_PRESETS: Readonly<
  Record<ContentCloudPresetName, SimpleVolumetricCloudParameterOverrides>
> = Object.freeze({
  cumulus: Object.freeze({
    extinctionPerMeter: 0.008,
    coverage: 0.52,
    weatherScaleMeters: 14000,
    shapeScaleMeters: 1650,
    detailScaleMeters: 360,
    erosionStrength: 0.42,
    anvilBias: 0.12,
    ambientOcclusion: 0.5,
    detail: true,
  }),
  stratocumulus: Object.freeze({
    extinctionPerMeter: 0.0065,
    coverage: 0.64,
    weatherScaleMeters: 13000,
    shapeScaleMeters: 1950,
    detailScaleMeters: 420,
    erosionStrength: 0.46,
    anvilBias: 0.3,
    ambientOcclusion: 0.5,
    detail: true,
  }),
  overcast: Object.freeze({
    extinctionPerMeter: 0.005,
    coverage: 0.8,
    weatherScaleMeters: 18000,
    shapeScaleMeters: 2400,
    detailScaleMeters: 540,
    erosionStrength: 0.34,
    anvilBias: 0.48,
    ambientOcclusion: 0.55,
    detail: true,
  }),
  wispy: Object.freeze({
    extinctionPerMeter: 0.0024,
    coverage: 0.48,
    weatherScaleMeters: 14000,
    shapeScaleMeters: 2100,
    detailScaleMeters: 520,
    erosionStrength: 0.44,
    anvilBias: 0.72,
    ambientOcclusion: 0.25,
    detail: true,
  }),
});
