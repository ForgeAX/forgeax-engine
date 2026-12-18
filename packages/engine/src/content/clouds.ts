/** Built-in UE-aligned volumetric cloud presets instantiated from `EngineContent.clouds.material`. */
export const CONTENT_CLOUD_PRESET_NAMES = [
  'cumulus',
  'stratocumulus',
  'overcast',
  'wispy',
] as const;
export type ContentCloudPresetName = (typeof CONTENT_CLOUD_PRESET_NAMES)[number];

/** Public parameter contract of the built-in `EngineContent.clouds.material` (`M_SimpleVolumetricCloud` equivalent). */
export const SIMPLE_VOLUMETRIC_CLOUD_PARAMETERS = Object.freeze({
  extinctionPerMeter: Object.freeze({
    kind: 'scalar' as const,
    unit: 'm^-1' as const,
    default: 0.006,
    range: Object.freeze([0, 0.2] as const),
    label: 'Extinction',
    group: 'Medium',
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
    default: Object.freeze([0.95, 0.95, 0.96] as const),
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
    extinctionPerMeter: 0.006,
    coverage: 0.5,
    weatherScaleMeters: 18000,
    shapeScaleMeters: 2400,
    detailScaleMeters: 520,
    erosionStrength: 0.38,
    anvilBias: 0.15,
    ambientOcclusion: 0.5,
    detail: true,
  }),
  stratocumulus: Object.freeze({
    extinctionPerMeter: 0.0055,
    coverage: 0.62,
    weatherScaleMeters: 16000,
    shapeScaleMeters: 3000,
    detailScaleMeters: 620,
    erosionStrength: 0.42,
    anvilBias: 0.38,
    ambientOcclusion: 0.6,
    detail: true,
  }),
  overcast: Object.freeze({
    extinctionPerMeter: 0.0045,
    coverage: 0.8,
    weatherScaleMeters: 22000,
    shapeScaleMeters: 3600,
    detailScaleMeters: 780,
    erosionStrength: 0.28,
    anvilBias: 0.55,
    ambientOcclusion: 0.65,
    detail: true,
  }),
  wispy: Object.freeze({
    extinctionPerMeter: 0.0018,
    coverage: 0.42,
    weatherScaleMeters: 26000,
    shapeScaleMeters: 4200,
    detailScaleMeters: 900,
    erosionStrength: 0.52,
    anvilBias: 0.08,
    ambientOcclusion: 0.25,
    detail: true,
  }),
});
