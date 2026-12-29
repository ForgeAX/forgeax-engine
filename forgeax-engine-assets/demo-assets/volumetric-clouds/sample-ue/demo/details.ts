import { ueCloudParameters, ueCloudRefs } from '../assets/references.ts';
import {
  VolumetricCloudLayer,
  VolumetricCloudRendering,
  type RenderInspection,
} from '@forgeax/engine/render';
import type { CloudParameter, CloudParameterValue } from '@forgeax/engine/render/authoring';

export type Domain = 'layer' | 'material' | 'rendering';
export type EditValue = CloudParameterValue;
type Option = readonly [value: string | number, label: string];
type Field = {
  domain: Domain;
  key: string;
  name: string;
  group: string;
  kind: 'number' | 'boolean' | 'vector' | 'select';
  value: EditValue;
  unit?: string;
  description?: string;
  integer?: boolean;
  min?: number;
  max?: number;
  slider?: readonly [number, number];
  channels?: readonly string[];
  choices?: readonly Option[];
  enabledBy?: string;
  inheritQuality?: boolean;
};
export type DetailField = Readonly<Field>;
export type DetailState = {
  readonly inputs: Record<string, EditValue>;
  readonly modified: readonly string[];
  readonly lighting?: {
    readonly gi: RenderInspection['gi']['effectiveMode'];
    readonly reason: RenderInspection['gi']['fallbackReason'];
    readonly ssr: RenderInspection['ssr']['status'];
    readonly ao: boolean;
  };
  readonly view: NonNullable<RenderInspection['cloudLayer']>[string] | undefined;
  readonly error?: string;
};
type FieldMeta = Pick<
  Field,
  'min' | 'max' | 'slider' | 'unit' | 'description' | 'enabledBy' | 'choices' | 'inheritQuality'
>;

const materialOptions: readonly Option[] = [
  ['preset', '跟随档位'],
  ['balanced', '基准实例 · BGRA8'],
  ['compressed', '优化实例 · BC3'],
  ['master', '母材质默认值'],
];
const flatTextures: readonly Option[] = [
  [ueCloudRefs.pattern.$asset, 'T_CloudPattern'],
  [ueCloudRefs.mask.$asset, 'T_CloudMask'],
  [ueCloudRefs.profile.$asset, 'T_Profile_08'],
  [ueCloudRefs.black.$asset, 'Black_1x1_EXR_Texture'],
];
const volumeTextures: readonly Option[] = [
  [ueCloudRefs.noise.$asset, 'VT_PerlinWorley_Balanced · BGRA8'],
  [ueCloudRefs.noiseCompressed.$asset, 'VT_PerlinWorley_Comp · BC3'],
  [ueCloudRefs.noiseSource.$asset, 'VT_PerlinWorley · RGBA16F 源'],
  [ueCloudRefs.lightning.$asset, 'VT_Lightning'],
  [ueCloudRefs.defaultVolume.$asset, 'DefaultVolumeTexture'],
];

function reflect(
  domain: 'layer' | 'rendering',
  key: string,
  name: string,
  group: string,
  meta: FieldMeta = {},
): Field {
  if (domain === 'layer' && key === 'material') {
    return { domain, key, name, group, kind: 'select', value: 'preset', choices: materialOptions };
  }
  const fields: Readonly<Record<string, { type: string; default?: unknown }>> =
    domain === 'layer' ? VolumetricCloudLayer.fields : VolumetricCloudRendering.fields;
  const source = fields[key];
  if (!source) throw Error(`Unknown cloud field ${key}`);
  const raw = source.default;
  const value: EditValue =
    key === 'groundAlbedo'
      ? (Array.from(raw as Float32Array) as [number, number, number])
      : typeof raw === 'boolean'
        ? raw
        : Number(raw);
  return {
    domain,
    key,
    name,
    group,
    value,
    ...meta,
    kind: meta.choices
      ? 'select'
      : typeof value === 'boolean'
        ? 'boolean'
        : typeof value === 'number'
          ? 'number'
          : 'vector',
    integer: source.type === 'u32',
  };
}

// UVolumetricCloudComponent, VolumetricCloudComponent.h:34–155. Ranges use UE editor units.
const layer = (
  key: keyof typeof VolumetricCloudLayer.fields,
  name: string,
  group: string,
  meta?: FieldMeta,
) => reflect('layer', key, name, group, meta);
const scale = { min: 0.05, slider: [0.05, 8] } as const;
const distance = { min: 0, slider: [0, 100], unit: 'km' } as const;
const layerFields: Field[] = [
  layer('bottomMeters', 'LayerBottomAltitude', 'Layer', { slider: [0, 20], unit: 'km' }),
  layer('thicknessMeters', 'LayerHeight', 'Layer', { min: 0.1, slider: [0.1, 20], unit: 'km' }),
  layer('entryLimitMeters', 'TracingStartMaxDistance', 'Layer', {
    min: 1,
    slider: [100, 500],
    unit: 'km',
  }),
  layer('startDistanceMeters', 'TracingStartDistanceFromCamera', 'Layer', distance),
  layer('traceLimitMode', 'TracingMaxDistanceMode', 'Layer', {
    choices: [
      [0, '从云层入口'],
      [1, '从相机位置'],
    ],
  }),
  layer('traceLimitMeters', 'TracingMaxDistance', 'Layer', {
    min: 0.1,
    slider: [1, 500],
    unit: 'km',
  }),
  layer('planetRadiusMeters', 'PlanetRadius', 'Planet', {
    min: 0.1,
    max: 10000,
    slider: [100, 7000],
    unit: 'km',
    description: 'SkyAtmosphere 启用时以大气组件的星球半径为准。',
  }),
  layer('groundAlbedo', 'GroundAlbedo', 'Planet', { min: 0, max: 1, unit: 'linear RGB' }),
  layer('material', 'Material', 'Cloud Material'),
  layer('perSampleTransmittance', 'bUsePerSampleAtmosphericLightTransmittance', 'Cloud Tracing'),
  layer('skyLightCloudBottomOcclusion', 'SkyLightCloudBottomOcclusion', 'Cloud Tracing', {
    min: 0,
    max: 1,
    slider: [0, 1],
  }),
  layer('viewSampleCountScale', 'ViewSampleCountScale', 'Cloud Tracing', scale),
  layer(
    'reflectionViewSampleCountScale',
    'ReflectionViewSampleCountScaleValue',
    'Cloud Tracing',
    scale,
  ),
  layer('shadowViewSampleCountScale', 'ShadowViewSampleCountScale', 'Cloud Tracing', scale),
  layer(
    'shadowReflectionViewSampleCountScale',
    'ShadowReflectionViewSampleCountScaleValue',
    'Cloud Tracing',
    scale,
  ),
  layer('shadowDistanceMeters', 'ShadowTracingDistance', 'Cloud Tracing', {
    min: 0.01,
    slider: [0.1, 50],
    unit: 'km',
  }),
  layer('stopTransmittance', 'StopTracingTransmittanceThreshold', 'Cloud Tracing', {
    min: 0,
    max: 1,
    slider: [0, 1],
  }),
  layer(
    'rayleighStartMeters',
    'AerialPespectiveRayleighScatteringStartDistance',
    'Art Direction',
    distance,
  ),
  layer(
    'rayleighFadeMeters',
    'AerialPespectiveRayleighScatteringFadeDistance',
    'Art Direction',
    distance,
  ),
  layer('mieStartMeters', 'AerialPespectiveMieScatteringStartDistance', 'Art Direction', distance),
  layer('mieFadeMeters', 'AerialPespectiveMieScatteringFadeDistance', 'Art Direction', distance),
  layer('holdout', 'bHoldout', 'Rendering', { description: '需要支持 Alpha 输出的渲染目标。' }),
  layer('renderInMainPass', 'bRenderInMainPass', 'Rendering'),
  layer('visibleInRealTimeSkyCaptures', 'bVisibleInRealTimeSkyCaptures', 'Rendering'),
];

const materialFields: Field[] = Object.entries(ueCloudParameters)
  .sort(([, a], [, b]) => a.group.localeCompare(b.group) || a.sort - b.sort)
  .map(([key, definition]): Field => {
    const p: CloudParameter = definition;
    const common = {
      domain: 'material' as const,
      key,
      name: key,
      group: p.group ?? 'Material',
      description: p.description,
      enabledBy: p.enabledBy,
      value: p.default,
    };
    switch (p.kind) {
      case 'scalar':
        return {
          ...common,
          kind: 'number',
          unit: p.unit,
          slider: p.slider,
          min: p.range?.[0],
          max: p.range?.[1],
        };
      case 'static':
        return { ...common, kind: 'boolean' };
      case 'texture':
        return {
          ...common,
          kind: 'select',
          choices: p.dimension === '3d' ? volumeTextures : flatTextures,
        };
      case 'vector':
        return { ...common, kind: 'vector', channels: p.channels };
    }
    throw Error(`Unsupported cloud parameter ${key}`);
  });

// VolumetricCloudRendering.cpp and VolumetricRenderTarget.cpp. The ECS schema owns defaults.
const cvar = (
  key: keyof typeof VolumetricCloudRendering.fields,
  name: string,
  meta: FieldMeta = {},
) => {
  const path = name.startsWith('r.') ? name : `r.VolumetricCloud.${name}`;
  return reflect(
    'rendering',
    key,
    path,
    path.startsWith('r.VolumetricRenderTarget')
      ? 'Volumetric Render Target'
      : path.includes('.Shadow')
        ? 'Shadow'
        : path.includes('.SkyAO')
          ? 'Sky AO'
          : path.includes('.EmptySpace')
            ? 'Empty Space'
            : 'Cloud',
    meta,
  );
};
const positive = { min: 0 };
const renderFields: Field[] = [
  cvar('timeSeconds', 'r.Test.OverrideTimeMaterialExpressions', {
    unit: 's',
    min: -1,
    description: '-1 使用世界时钟。非负数指定材质时间。',
  }),
  cvar('distanceToMaxSamplesMeters', 'DistanceToSampleMaxCount', {
    min: 0,
    unit: 'km',
    inheritQuality: true,
    description: '自动继承当前画质组。手动输入 0 时，实际采样距离下限为 1 厘米。',
  }),
  cvar('sampleMinCount', 'SampleMinCount', positive),
  cvar('sampleClampCount', 'SampleClampCount', { min: 0, max: 2147483647 }),
  cvar('viewRaySampleMaxCount', 'ViewRaySampleMaxCount', positive),
  cvar('reflectionRaySampleMaxCount', 'ReflectionRaySampleMaxCount', positive),
  cvar('stepSizeOnZeroConservativeDensity', 'StepSizeOnZeroConservativeDensity', { min: 1 }),
  cvar('disableCompute', 'DisableCompute'),
  cvar('enableAtmosphericLightsSampling', 'EnableAtmosphericLightsSampling'),
  cvar('enableDistantSkyLightSampling', 'EnableDistantSkyLightSampling'),
  cvar('enableAerialPerspectiveSampling', 'EnableAerialPerspectiveSampling'),
  cvar('highQualityAerialPerspective', 'HighQualityAerialPerspective', {
    enabledBy: 'enableAerialPerspectiveSampling',
  }),
  cvar('enableLocalLightsSampling', 'EnableLocalLightsSampling'),
  cvar('localLightsShadowSampleCount', 'LocalLights.ShadowSampleCount', {
    min: 0,
    max: 128,
    enabledBy: 'enableLocalLightsSampling',
  }),
  cvar('applyFogOnAllPixel', 'ApplyFogOnAllPixel'),
  cvar('applyFogLate', 'ApplyFogLate'),
  cvar('shadowViewRaySampleMaxCount', 'Shadow.ViewRaySampleMaxCount', positive),
  cvar('shadowReflectionRaySampleMaxCount', 'Shadow.ReflectionRaySampleMaxCount', positive),
  cvar('sampleAtmosphericLightShadowmap', 'Shadow.SampleAtmosphericLightShadowmap'),
  cvar('shadowMap', 'ShadowMap'),
  cvar('shadowSpatialFiltering', 'ShadowMap.SpatialFiltering', {
    min: 0,
    max: 4,
    enabledBy: 'shadowMap',
  }),
  cvar('shadowTemporalNewFrameWeight', 'ShadowMap.TemporalFiltering.NewFrameWeight', {
    min: 0,
    max: 1,
    enabledBy: 'shadowMap',
  }),
  cvar(
    'shadowTemporalLightRotationCutDegrees',
    'ShadowMap.TemporalFiltering.LightRotationCutHistory',
    { min: 0, max: 180, unit: '°', enabledBy: 'shadowMap' },
  ),
  cvar('skyAO', 'SkyAO'),
  cvar('skyAOFiltering', 'SkyAO.Filtering', { enabledBy: 'skyAO' }),
  cvar('skyAOTraceSampleCount', 'SkyAO.TraceSampleCount', { min: 0, enabledBy: 'skyAO' }),
  cvar('emptySpaceSkipping', 'EmptySpaceSkipping'),
  cvar('emptySpaceSkippingVolumeDepthMeters', 'EmptySpaceSkipping.VolumeDepth', {
    min: 0,
    unit: 'km',
    enabledBy: 'emptySpaceSkipping',
  }),
  cvar('emptySpaceSkippingStartTracingSliceBias', 'EmptySpaceSkipping.StartTracingSliceBias', {
    enabledBy: 'emptySpaceSkipping',
  }),
  cvar('emptySpaceSkippingSampleCorners', 'EmptySpaceSkipping.SampleCorners', {
    enabledBy: 'emptySpaceSkipping',
  }),
  cvar('volumetricRenderTarget', 'r.VolumetricRenderTarget'),
  cvar('mode', 'r.VolumetricRenderTarget.Mode', {
    choices: [
      [0, '0 · ¼ → ½'],
      [1, '1 · ½'],
      [2, '2 · ¼ → 全尺寸'],
      [3, '3 · 全尺寸'],
    ],
    enabledBy: 'volumetricRenderTarget',
  }),
  cvar('upsamplingMode', 'r.VolumetricRenderTarget.UpsamplingMode', {
    choices: [
      [0, '0 · 双线性'],
      [1, '1 · 双线性抖动'],
      [2, '2 · 最近点深度测试'],
      [3, '3 · 抖动与最近点'],
      [4, '4 · 双边'],
    ],
    enabledBy: 'volumetricRenderTarget',
  }),
  cvar('scale', 'r.VolumetricRenderTarget.Scale', {
    min: 0.1,
    max: 1,
    slider: [0.1, 1],
    enabledBy: 'volumetricRenderTarget',
  }),
  cvar('reprojectionBoxConstraint', 'r.VolumetricRenderTarget.ReprojectionBoxConstraint', {
    enabledBy: 'volumetricRenderTarget',
  }),
  cvar(
    'minimumDistanceToEnableReprojectionMeters',
    'r.VolumetricRenderTarget.MinimumDistanceKmToEnableReprojection',
    { min: 0, unit: 'km', enabledBy: 'volumetricRenderTarget' },
  ),
  cvar(
    'minimumDistanceToDisableDisocclusionMeters',
    'r.VolumetricRenderTarget.MinimumDistanceKmToDisableDisoclusion',
    { min: 0, unit: 'km', enabledBy: 'volumetricRenderTarget' },
  ),
];
export const detailFields: readonly DetailField[] = [
  ...layerFields,
  ...materialFields,
  ...renderFields,
];
export function fieldId(field: DetailField) {
  return `${field.domain}.${field.key}`;
}
export const detailById = new Map(detailFields.map((f) => [fieldId(f), f] as const));

// The inheritance token is independent of the editor's display unit.
export const inheritQuality = -1;

export function displayValue(field: DetailField, value: unknown): EditValue {
  if (field.inheritQuality && value === inheritQuality) return inheritQuality;
  if (ArrayBuffer.isView(value))
    return Array.from(value as Float32Array) as [number, number, number];
  if (typeof value === 'number' && field.unit === 'km' && field.domain !== 'material')
    return value / 1000;
  return value as EditValue;
}

export function toEngineValue(field: DetailField, value: unknown): EditValue {
  if (field.inheritQuality && value === inheritQuality) return inheritQuality;
  const numeric = (n: unknown): n is number =>
    typeof n === 'number' &&
    Number.isFinite(n) &&
    Number.isFinite(Math.fround(n)) &&
    (!field.integer || Number.isInteger(n)) &&
    (field.min === undefined || n >= field.min) &&
    (field.max === undefined || n <= field.max);
  if (field.kind === 'boolean' && typeof value === 'boolean') return value;
  if (field.kind === 'select' && field.choices?.some(([v]) => v === value))
    return value as string | number;
  if (
    field.kind === 'vector' &&
    Array.isArray(value) &&
    Array.isArray(field.value) &&
    value.length === field.value.length &&
    value.every(numeric)
  )
    return [...value] as [number, number, number] | [number, number, number, number];
  if (field.kind === 'number' && numeric(value)) {
    const n = field.unit === 'km' && field.domain !== 'material' ? value * 1000 : value;
    if (Number.isFinite(Math.fround(n))) return n;
  }
  throw new Error(`${field.name} 超出允许范围或类型不符`);
}

// Input values stay editable after an applicable mode is restored. An inactive
// override remains in the scene until the user resets it.
export function inactiveReason(field: DetailField, state: DetailState): string | undefined {
  const { inputs, view } = state;
  if (field.enabledBy) {
    const dependency = `${field.domain}.${field.enabledBy}`;
    if (!inputs[dependency]) return `依赖 ${detailById.get(dependency)?.name ?? field.enabledBy}`;
  }
  if (field.domain !== 'rendering') return;
  const mode =
    view?.mode ??
    (inputs['rendering.volumetricRenderTarget'] ? inputs['rendering.mode'] : 'direct');
  if (field.enabledBy === 'volumetricRenderTarget' && mode === 'direct') return '当前视图直接合成';
  if (field.enabledBy === 'emptySpaceSkipping' && view && !view.emptySpaceSkipping)
    return '当前视图未执行空域跳过';
  switch (field.key) {
    case 'scale':
      if (mode !== 2) return '仅模式 2 可调';
      break;
    case 'upsamplingMode':
      if (mode !== 0 && mode !== 1) return '仅模式 0 或 1 可调';
      break;
    case 'applyFogLate':
    case 'minimumDistanceToEnableReprojectionMeters':
      if (mode !== 0 && mode !== 2) return '仅重建模式 0 或 2 可调';
      break;
    case 'reprojectionBoxConstraint':
      if (mode !== 0 || view?.path === 'compute') return '仅模式 0 的光栅路径可调';
      break;
    case 'minimumDistanceToDisableDisocclusionMeters':
      if (mode !== 0 || view?.path === 'raster') return '仅模式 0 的计算路径可调';
      break;
    case 'emptySpaceSkipping':
      if (view?.path === 'raster') return '需要计算路径';
      break;
    case 'stepSizeOnZeroConservativeDensity':
      if (view?.emptySpaceSkipping) return '空域跳过已固定步幅';
      break;
    case 'shadowTemporalLightRotationCutDegrees':
      if (inputs['rendering.shadowTemporalNewFrameWeight'] === 1) return '需要开启阴影时序滤波';
      break;
  }
}
