import { ueCloudParameters, ueCloudRefs } from '@forgeax-assets/ue-volumetric-clouds/references';
import type { CloudParameter } from '@forgeax/engine/render/authoring';

// UE component property order and editor labels from the vc-ue5 workbench.
// Values are in the shared controller's editor units, including distances in km.
export const componentRows = [
  ['bottomMeters', 'LayerBottomAltitude', '图层底部高度', 'layer'],
  ['thicknessMeters', 'LayerHeight', '图层高度', 'layer'],
  ['entryLimitMeters', 'TracingStartMaxDistance', '追踪起始最大距离', 'layer'],
  ['startDistanceMeters', 'TracingStartDistanceFromCamera', '追踪距摄像机的起始距离', 'layer'],
  ['traceLimitMode', 'TracingMaxDistanceMode', '追踪最大距离模式', 'layer'],
  ['traceLimitMeters', 'TracingMaxDistance', '追踪最大距离', 'layer'],
  ['planetRadiusMeters', 'PlanetRadius', '星球半径', 'planet'],
  ['groundAlbedo', 'GroundAlbedo', '地面反射率', 'planet'],
  ['material', 'Material', '材质', 'cloud-material'],
  [
    'perSampleTransmittance',
    'bUsePerSampleAtmosphericLightTransmittance',
    '使用逐采样大气光源透光',
    'tracing',
  ],
  ['skyLightCloudBottomOcclusion', 'SkyLightCloudBottomOcclusion', '天空光照云底部遮蔽', 'tracing'],
  ['viewSampleCountScale', 'ViewSampleCountScale', '视图样本数范围', 'tracing'],
  [
    'reflectionViewSampleCountScale',
    'ReflectionViewSampleCountScaleValue',
    '反射视图取样计数范围值',
    'tracing',
  ],
  ['shadowViewSampleCountScale', 'ShadowViewSampleCountScale', '阴影视图样本数范围', 'tracing'],
  [
    'shadowReflectionViewSampleCountScale',
    'ShadowReflectionViewSampleCountScaleValue',
    '阴影反射视图取样计数范围值',
    'tracing',
  ],
  ['shadowDistanceMeters', 'ShadowTracingDistance', '阴影追踪距离', 'tracing'],
  ['stopTransmittance', 'StopTracingTransmittanceThreshold', '停止追踪透光阈值', 'tracing'],
  [
    'rayleighStartMeters',
    'AerialPespectiveRayleighScatteringStartDistance',
    '空中透视瑞利散射开始距离',
    'art-direction',
  ],
  [
    'rayleighFadeMeters',
    'AerialPespectiveRayleighScatteringFadeDistance',
    '空中透视瑞利散射淡化距离',
    'art-direction',
  ],
  [
    'mieStartMeters',
    'AerialPespectiveMieScatteringStartDistance',
    '空中透视Mie散射开始距离',
    'art-direction',
  ],
  [
    'mieFadeMeters',
    'AerialPespectiveMieScatteringFadeDistance',
    '空中透视Mie散射淡化距离',
    'art-direction',
  ],
  ['holdout', 'bHoldout', '遮罩保留', 'rendering'],
  ['renderInMainPass', 'bRenderInMainPass', '主通道中渲染', 'rendering'],
  [
    'visibleInRealTimeSkyCaptures',
    'bVisibleInRealTimeSkyCaptures',
    '实时天空捕获可见',
    'rendering',
  ],
] as const;
const materialLabels: Record<keyof typeof ueCloudParameters, string> = {
  Layout_CloudHeightProfile: '高度剖面',
  Layout_CloudGlobalPattern: '全局云图案',
  Layout_GlobalCloudMask: '全局遮罩纹理',
  Layout_CloudType: '云型权重',
  Layout_CloudGlobalScale: '云层全局缩放',
  Layout_CloudPerTypeScale: '分型缩放',
  Layout_GlobalTexturePlacement: '纹理偏移旋转',
  Layout_WindControls: '风场控制',
  Layout_CloudTypeMask: '全局云遮罩',
  Cloud_GlobalCoverage: '全局云覆盖率',
  Noise_Texture3D: '体积噪声纹理',
  UseNoise3: '启用第三层细节噪声',
  Noise_Bias: '噪声偏移',
  Noise_Strength: '噪声强度',
  Noise1_Coordinates: '噪声 1 坐标',
  Noise2_Coordinates: '噪声 2 坐标',
  Noise3_Coordinates: '噪声 3 坐标',
  Noise3_MultChannel: '噪声 3 权重',
  Cloud_AlbedoColor: '云反照率',
  Cloud_GlobalDensity: '全局消光密度',
  StormClouds: '风暴云混合度',
  Storm_LightningTexScale: '闪电 3D 纹理缩放',
  Storm_LightningAnim: '闪电动画',
  Storm_LightningClouds: '闪电云散射',
  Storm_LightningColor: '闪电 HDR 色',
  Storm_LightningMasks: '闪电遮罩',
  Storm_AlbedoColor: '风暴反照率',
  Phase_Controls: '相函数控制',
  Multiscatter_Controls: '多重散射',
};
export const materialRows = Object.entries(ueCloudParameters)
  .sort(([, a], [, b]) => a.group.localeCompare(b.group) || a.sort - b.sort)
  .map(([key, meta]) => ({
    key,
    label: materialLabels[key as keyof typeof ueCloudParameters],
    meta: meta as CloudParameter,
    group: 'ue-' + meta.group.split(' ').at(-1)?.toLowerCase(),
  }));
export const flatTextures = [
  [ueCloudRefs.pattern.$asset, 'T_CloudPattern'],
  [ueCloudRefs.mask.$asset, 'T_CloudMask'],
  [ueCloudRefs.profile.$asset, 'T_Profile_08'],
  [ueCloudRefs.black.$asset, 'Black_1x1_EXR_Texture'],
] as const;
export const volumeTextures = [
  [ueCloudRefs.noiseCompressed.$asset, 'VT_PerlinWorley_Comp'],
  [ueCloudRefs.noise.$asset, 'VT_PerlinWorley_Balanced'],
  [ueCloudRefs.noiseSource.$asset, 'VT_PerlinWorley_Balanced_Source'],
  [ueCloudRefs.lightning.$asset, 'VT_Lightning'],
  [ueCloudRefs.defaultVolume.$asset, 'DefaultVolumeTexture'],
] as const;
