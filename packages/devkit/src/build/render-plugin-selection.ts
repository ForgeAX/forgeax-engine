import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { TargetCapability } from '@forgeax/engine-plugin/core';
import ts from 'typescript';
import type { BuildOptions } from '../types.js';

export type RenderPluginTargetKind = NonNullable<BuildOptions['target']> | 'player' | 'desktop';

export interface RenderPluginSelection {
  readonly targetCapabilities: readonly TargetCapability[];
  readonly plugins: readonly string[];
  readonly importBlock: string;
  readonly listExpr: string;
  readonly usesWater: boolean;
}

interface PluginSpec {
  readonly exportName: string;
  readonly module: string;
}

interface PluginRule {
  readonly slug: string;
  readonly exportName: string;
  readonly pattern: RegExp;
  readonly requires?: readonly TargetCapability[];
  readonly dependsOn?: readonly string[];
}

function kernelPlugin(slug: string, exportName: string): [string, PluginSpec] {
  return [slug, { exportName, module: `@forgeax/engine/render-kernel/plugins/${slug}` }];
}

const PLUGIN_SPECS = new Map<string, PluginSpec>([
  kernelPlugin('hzb', 'hzbPlugin'),
  kernelPlugin('ssao', 'ssaoPlugin'),
  kernelPlugin('dynamic-gi', 'dynamicGiPlugin'),
  kernelPlugin('ssgi', 'ssgiPlugin'),
  kernelPlugin('temporal-upscaler', 'temporalUpscalerPlugin'),
  kernelPlugin('taa', 'taaPlugin'),
  kernelPlugin('smaa', 'smaaPlugin'),
  kernelPlugin('vsm', 'vsmPlugin'),
  kernelPlugin('cluster-lod', 'clusterLodPlugin'),
  kernelPlugin('vis-buffer', 'visBufferPlugin'),
  kernelPlugin('occlusion-cull', 'occlusionCullPlugin'),
  kernelPlugin('ssr', 'ssrPlugin'),
  kernelPlugin('bloom', 'bloomPlugin'),
  kernelPlugin('volumetric-fog', 'volumetricFogPlugin'),
  kernelPlugin('clouds', 'cloudsPlugin'),
  ['cloud-sync', { exportName: 'cloudSyncPlugin', module: '@forgeax/engine/render/cloud' }],
  [
    'cluster-lod-streaming',
    { exportName: 'clusterLodStreamingPlugin', module: '@forgeax/engine/render/cluster-lod' },
  ],
  ['glyph-geometry', { exportName: 'glyphGeometryPlugin', module: '@forgeax/engine/render/glyph' }],
  kernelPlugin('water-slw', 'waterSlwPlugin'),
  kernelPlugin('dof', 'dofPlugin'),
  kernelPlugin('motion-blur', 'motionBlurPlugin'),
  kernelPlugin('outline', 'outlinePlugin'),
  kernelPlugin('planar-reflection', 'planarReflectionPlugin'),
  kernelPlugin('decals', 'decalsPlugin'),
  kernelPlugin('capsule-shadow', 'capsuleShadowPlugin'),
  kernelPlugin('sss', 'sssPlugin'),
  kernelPlugin('light-shafts', 'lightShaftsPlugin'),
  kernelPlugin('oit', 'oitPlugin'),
  kernelPlugin('stereo-xr', 'stereoXrPlugin'),
  kernelPlugin('atmosphere-sky', 'atmosphereSkyPlugin'),
  kernelPlugin('auto-exposure', 'autoExposurePlugin'),
  kernelPlugin('baked-field', 'bakedFieldPlugin'),
  kernelPlugin('vfx', 'vfxRenderPlugin'),
  kernelPlugin('debug-draw', 'debugDrawPlugin'),
  kernelPlugin('morph-geometry', 'morphGeometryPlugin'),
  kernelPlugin('points-lines', 'pointsLinesPlugin'),
  kernelPlugin('scene-velocity', 'sceneVelocityPlugin'),
  kernelPlugin('deferred-pipeline', 'deferredPipelinePlugin'),
  kernelPlugin('csm-shadow', 'csmShadowPlugin'),
  kernelPlugin('ibl-pmrem', 'iblPmremPlugin'),
  kernelPlugin('physical-material-extensions', 'physicalMaterialExtensionsPlugin'),
]);

const WATER_SOURCE_USAGE_PATTERN =
  /@forgeax\/engine\/water\b|\b(?:WaterZoneInstance|WaterBodyInstance|WaterTerrainProvider|WaterExclusionVolume|WaterPontoonSet|WaterContactProbeSet|WaterFluidSimulation|WATER_SCENE_COMPONENTS|buildWaterPackOutputs|createWaterMaterialAsset|createOceanWaterMaterialAsset|createLakeWaterMaterialAsset|createRiverWaterMaterialAsset|createCustomWaterMaterialAsset|createWaterMaterialFamilyClosure|waterScenePlugin|appWater|kernelWater)\b|['"]water-(?:zone|body|wave-set|simulation-recipe)['"]/;

const PLUGIN_RULES: readonly PluginRule[] = [
  {
    slug: 'deferred-pipeline',
    exportName: 'deferredPipelinePlugin',
    pattern:
      /\b(?:AmbientOcclusion|ScreenSpaceReflection|PlanarReflection|ProjectedDecal|CapsuleShadow|DeferredPipeline|deferredAo|deferredGtao|deferredSsr|deferredSubsurface)\b|\bdeferred\b|['"]subsurface['"]|renderPath\s*:\s*['"]deferred['"]|desktop-deferred|deferredPath\s*:\s*true/,
  },
  {
    slug: 'csm-shadow',
    exportName: 'csmShadowPlugin',
    pattern:
      /\b(?:DirectionalLight|SpotLight|PointLightShadow|DirectionalShadowFilterValue|DirectionalShadowFilterChoice|DirectionalShadowQuality|ShadowParticipation|staticShadowCache|SHADOW_ATLAS_DEFAULT_LAYERS)\b|\bcastShadow\b/,
  },
  {
    slug: 'ibl-pmrem',
    exportName: 'iblPmremPlugin',
    pattern:
      /\b(?:Skylight|ReflectionProbe|CubeCamera|Environment|RenderTargetEnvironment|RenderFeatureEnvironment|CUBE_CAMERA_(?:UPDATE_ONCE|FACE_ORDER)|REFLECTION_PROBE_UPDATE_(?:ONCE|ON_CHANGE)|bakeStudioEnvironment|GpuStudioLightCard|generatedEquirect|EquirectAsset)\b|\benvMap\b|\bpmrem\b/i,
  },
  {
    slug: 'physical-material-extensions',
    exportName: 'physicalMaterialExtensionsPlugin',
    pattern:
      /\b(?:PhysicalMaterial|MeshPhysicalMaterial|clearcoat|clearcoatRoughness|clearcoatTexture|clearcoatRoughnessTexture|clearcoatNormalTexture|clearcoatNormalScale|sheen|sheenColor|sheenRoughness|sheenColorTexture|sheenRoughnessTexture|anisotropy|anisotropyStrength|anisotropyRotation|anisotropyTexture|iridescence|iridescenceIOR|iridescenceIor|iridescenceThickness|iridescenceThicknessMinimum|iridescenceThicknessMaximum|iridescenceTexture|iridescenceThicknessTexture|transmission|transmissionThickness|transmissionTexture|thicknessTexture|dispersion|attenuationColor|attenuationDistance|diffuseTransmission|diffuseTransmissionTexture|diffuseTransmissionColorTexture|subsurfaceOpacity|subsurfaceColor|subsurfaceProfile|subsurfaceRadius|subsurfaceScale|profileShapeMm|scatterMask|STANDARD_TRANSMISSION_PARAMETER_NAMES|MaterialTransmissionContractError|preintegrated-skin)\b|['"](?:hair|eye|cloth|thin-translucent|subsurface)['"]/,
  },
  {
    slug: 'ssao',
    exportName: 'ssaoPlugin',
    pattern:
      /\b(?:AmbientOcclusion|AMBIENT_OCCLUSION_(?:INHERIT|QUALITY_HIGH)|SSAO_(?:DEFAULT_\w+|SAMPLE_COUNTS)|GTAO_(?:DEFAULTS|SAMPLE_COUNTS)|AO_APPEARANCE_DEFAULTS|enableGtao|forwardFullDepthSsao|deferredAo|deferredGtao)\b/,
    dependsOn: ['hzb'],
  },
  {
    slug: 'ssr',
    exportName: 'ssrPlugin',
    pattern: /\b(?:ScreenSpaceReflection|enableSsr|deferredSsr|forwardInlineSsr|SSR_\w+)\b/,
    dependsOn: ['hzb'],
  },
  {
    slug: 'volumetric-fog',
    exportName: 'volumetricFogPlugin',
    pattern:
      /\b(?:VolumetricFog|VolumetricFogSamplingValue|MAX_VOLUMETRIC_FOG_OWNERS|validateVolumetricFog|extractVolumetricFogMediaFromWorld|enableVolumetricFog)\b/,
  },
  {
    slug: 'atmosphere-sky',
    exportName: 'atmosphereSkyPlugin',
    pattern:
      /\b(?:Atmosphere|Skylight|SkyboxBackground|SKYBOX_MODE_CUBEMAP|FogModeValue|enableAtmosphereSky|atmosphereAerial|atmosphereSunLight|realTimeCapture)\b/,
  },
  {
    slug: 'cloud-sync',
    exportName: 'cloudSyncPlugin',
    pattern:
      /\b(?:single-layer-medium|SingleLayerMedium|isSingleLayerMediumMaterialAsset|CloudMaterialAsset|cloud-material|createCloudKernelFeature|createCloudFeatureSyncer)\b/,
  },
  {
    slug: 'clouds',
    exportName: 'cloudsPlugin',
    pattern:
      /\b(?:VolumetricCloudLayer|VolumetricCloud|VolumetricCloudRendering|CloudMaterialAsset|CloudMaterialInstanceAsset|CloudMaterialSource|cloudInstance|cloudMaterialKind|cloudMaterialInstanceKind|createCloudCookers|constantVolume|createVolumetricCloud|createCloudKernelFeature|createCloudFeatureSyncer|castCloudShadows|cloudAmbientOcclusion|CLOUD_SCALABILITY_TIERS|CLOUD_RENDERER_UNIFORM_ABI_VERSION|CLOUD_REFERENCE_TEXTURE_ROLES|cloud-material|cloudLayer)\b|\bclouds?\b/i,
    dependsOn: ['cloud-sync'],
  },
  {
    slug: 'glyph-geometry',
    exportName: 'glyphGeometryPlugin',
    pattern:
      /\b(?:GlyphText|GlyphTextStyle|glyphTextGeometry|buildGlyphMeshAsset|layoutGlyphText)\b/,
  },
  {
    slug: 'water-slw',
    exportName: 'waterSlwPlugin',
    pattern: new RegExp(
      `${WATER_SOURCE_USAGE_PATTERN.source}|\\b(?:SingleLayerWater|single-layer-water|WaterBody|WaterSurface|WaterOceanFft|OceanPatch|WATER_(?:BODY|ZONE|OCEAN|LAKE|RIVER|MATERIAL|UNDERWATER|BUOYANCY|SHALLOW|DEFORMATION|SYSTEM|BASE|CUSTOM|FAR_MESH)_\\w*|SINGLE_LAYER_WATER_PASS_OUTPUTS)\\b`,
    ),
    dependsOn: ['hzb'],
  },
  {
    slug: 'planar-reflection',
    exportName: 'planarReflectionPlugin',
    pattern:
      /\b(?:PlanarReflection|materialUsesPlanarReflection|enablePlanarReflection|planarPrefilter)\b/,
  },
  {
    slug: 'dof',
    exportName: 'dofPlugin',
    pattern:
      /\b(?:DepthOfField|DepthOfFieldQualityValue|DepthOfFieldSideValue|enableDepthOfField|depthOfField)\b/,
  },
  {
    slug: 'motion-blur',
    exportName: 'motionBlurPlugin',
    pattern: /\b(?:MotionBlur|motionBlur)\b/,
    dependsOn: ['scene-velocity'],
  },
  {
    slug: 'temporal-upscaler',
    exportName: 'temporalUpscalerPlugin',
    pattern:
      /\b(?:ANTIALIAS_TEMPORAL_UPSCALER|enableTemporalUpscaler|temporalUpscalerQuality)\b|['"]temporal-upscaler['"]/,
    dependsOn: ['scene-velocity'],
  },
  {
    slug: 'taa',
    exportName: 'taaPlugin',
    pattern: /\b(?:ANTIALIAS_TAA|enableTaa)\b|['"]taa['"]/,
    dependsOn: ['scene-velocity'],
  },
  {
    slug: 'smaa',
    exportName: 'smaaPlugin',
    pattern: /\b(?:ANTIALIAS_SMAA|enableSmaa)\b|['"]smaa['"]/,
  },
  {
    slug: 'bloom',
    exportName: 'bloomPlugin',
    pattern:
      /\b(?:LensFlare|LensEffects|lensEffects|LocalExposure|BLOOM_ENABLED|BLOOM_QUALITY_(?:LOW|MEDIUM|HIGH)|bloomGaussianTier|CAMERA_BLOOM_\w+|resolveLensFlare|resolveLensEffects)\b|\bbloom\s*:/,
  },
  {
    slug: 'auto-exposure',
    exportName: 'autoExposurePlugin',
    pattern:
      /\b(?:CAMERA_EXPOSURE_MODE_AUTO|AUTO_EXPOSURE(?:_\w+)?|LocalExposure|enableAutoExposure)\b|(?:autoExposure|localExposure)\s*:|kind\s*:\s*['"]auto['"]/,
  },
  {
    slug: 'outline',
    exportName: 'outlinePlugin',
    pattern: /\b(?:Outline|OutlineOcclusionValue|resolveOutline|outlineEnabled)\b/,
  },
  {
    slug: 'decals',
    exportName: 'decalsPlugin',
    pattern: /\b(?:ProjectedDecal|collectProjectedDecalInputs|enableProjectedDecals)\b/,
  },
  {
    slug: 'capsule-shadow',
    exportName: 'capsuleShadowPlugin',
    pattern: /\b(?:CapsuleShadow|enableCapsuleShadows)\b/,
  },
  {
    slug: 'sss',
    exportName: 'sssPlugin',
    pattern:
      /\b(?:subsurfaceProfile|subsurfaceColor|profileShapeMm|scatterMask|enableSubsurfaceScatter|deferredSubsurface)\b|['"]subsurface['"]/,
  },
  {
    slug: 'light-shafts',
    exportName: 'lightShaftsPlugin',
    pattern:
      /\b(?:lightShafts?|lightShaftOcclusion|lightShaftBloom|DIRECTIONAL_LIGHT_SHAFT_DEFAULTS|resolveDirectionalLightShafts|enableLightShaftOcclusion|enableLightShaftBloom)\b/i,
  },
  {
    slug: 'oit',
    exportName: 'oitPlugin',
    pattern:
      /\b(?:TRANSPARENCY_WEIGHTED_BLENDED|oitEnabled|weighted-blended|weightedBlended|enableOit|createOitCompositeKernelFeature)\b/,
  },
  {
    slug: 'baked-field',
    exportName: 'bakedFieldPlugin',
    pattern: /\b(?:BakedField|bakedField|baked-field|BAKED_FIELD_\w*)\b/,
  },
  {
    slug: 'morph-geometry',
    exportName: 'morphGeometryPlugin',
    pattern:
      /\b(?:MorphWeights|morphTargets|morphTargetInfluences|MESH_BIN_MORPH_CHANNELS|enableMorphGeometry)\b|"hasMorphTargets"\s*:\s*true\b/,
  },
  {
    slug: 'points-lines',
    exportName: 'pointsLinesPlugin',
    pattern:
      /\b(?:Points|Lines|LineCapValue|LineWidthUnitsValue|PointShapeValue|PointSizeUnitsValue)\b/,
  },
  {
    slug: 'vsm',
    exportName: 'vsmPlugin',
    pattern: /\b(?:virtualShadowMap|VSM_\w+)\b/,
  },
  {
    slug: 'cluster-lod',
    exportName: 'clusterLodPlugin',
    pattern:
      /\b(?:clusterLod|clusterLodStreaming|clusterLodRootPack|registerMeshClusterLod|geometryRoutingDebug|geometryRoutingReadbackTicketId|CLUSTER_LOD_\w+)\b/,
    dependsOn: ['cluster-lod-streaming'],
  },
  {
    slug: 'vis-buffer',
    exportName: 'visBufferPlugin',
    pattern: /\b(?:visibilityBuffer|visibleSurface)\b/,
  },
  {
    slug: 'occlusion-cull',
    exportName: 'occlusionCullPlugin',
    pattern: /\bgpuOcclusion\s*:\s*true\b|\benableOcclusionCull\b/,
    dependsOn: ['hzb'],
  },
  {
    slug: 'ssgi',
    exportName: 'ssgiPlugin',
    pattern: /\b(?:ssgi|SSGI_\w+)\b/i,
    dependsOn: ['hzb'],
  },
  {
    slug: 'dynamic-gi',
    exportName: 'dynamicGiPlugin',
    pattern: /\b(?:dynamic-gi|dynamicGi|DYNAMIC_GI_FEATURE_IDENTITY|enableDynamicGi)\b/,
    requires: ['ray-query'],
  },
  {
    slug: 'vfx',
    exportName: 'vfxRenderPlugin',
    pattern:
      /\b(?:ParticleEffectPlayer|createVfxRuntimeHost|particleEffectContribution|vfxCorePlugin|vfxGpuRuntimePlugin)\b/,
  },
  {
    slug: 'stereo-xr',
    exportName: 'stereoXrPlugin',
    pattern: /\b(?:stereoXr|openxr|XR_MOBILE_FORWARD_PROFILE|createXrPlugin)\b/i,
    requires: ['xr'],
  },
];

export function targetCapabilitiesForBuild(
  target: RenderPluginTargetKind = 'browser',
): readonly TargetCapability[] {
  if (target === 'wechat') return ['webgpu', 'wechat-minigame'];
  if (target === 'desktop' || target === 'native' || target === 'player') {
    return ['webgpu', 'compute', 'ray-query', 'native-fs', 'webaudio'];
  }
  return ['webgpu', 'compute', 'workers', 'webaudio', 'dom'];
}

/**
 * Strip JS/TS single-line and block comments using the TypeScript lexer while
 * preserving code, string/template literals, and partial snippets verbatim.
 */
export function stripJsTsComments(source: string): string {
  if (!source.includes('//') && !source.includes('/*')) return source;
  const scanner = ts.createScanner(
    ts.ScriptTarget.Latest,
    false,
    ts.LanguageVariant.Standard,
    source,
  );
  const templateBraces: number[] = [];
  let result = '';
  let lastPos = 0;
  for (;;) {
    let token = scanner.scan();
    if (token === ts.SyntaxKind.EndOfFileToken) break;
    if (token === ts.SyntaxKind.TemplateHead) {
      templateBraces.push(0);
    } else if (token === ts.SyntaxKind.OpenBraceToken && templateBraces.length > 0) {
      templateBraces[templateBraces.length - 1] =
        (templateBraces[templateBraces.length - 1] ?? 0) + 1;
    } else if (token === ts.SyntaxKind.CloseBraceToken && templateBraces.length > 0) {
      const top = templateBraces[templateBraces.length - 1] ?? 0;
      if (top === 0) {
        templateBraces.pop();
        token = scanner.reScanTemplateToken(false);
        if (token === ts.SyntaxKind.TemplateMiddle) templateBraces.push(0);
      } else {
        templateBraces[templateBraces.length - 1] = top - 1;
      }
    }
    if (
      token === ts.SyntaxKind.SingleLineCommentTrivia ||
      token === ts.SyntaxKind.MultiLineCommentTrivia
    ) {
      result += source.slice(lastPos, scanner.getTokenPos());
      result += ' ';
      lastPos = scanner.getTextPos();
    }
  }
  return lastPos === 0 ? source : result + source.slice(lastPos);
}

function collectProjectSourceText(projectRoot: string): string {
  const assetsDir = resolve(projectRoot, 'assets');
  if (!existsSync(assetsDir)) return '';
  const chunks: string[] = [];
  const visit = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '__tests__' || entry.name === 'node_modules' || entry.name === 'dist') {
        continue;
      }
      const full = join(dir, entry.name);
      if (entry.isDirectory()) visit(full);
      else if (entry.isFile() && /\.(?:ts|mts|js|mjs|json)$/.test(entry.name)) {
        const raw = readFileSync(full, 'utf8');
        chunks.push(entry.name.endsWith('.json') ? raw : stripJsTsComments(raw));
      }
    }
  };
  visit(assetsDir);
  return chunks.join('\n');
}

function addPluginWithDeps(slug: string, target: Set<string>, visited: Set<string>): void {
  if (visited.has(slug)) return;
  visited.add(slug);
  const rule = PLUGIN_RULES.find((r) => r.slug === slug);
  if (rule?.dependsOn) {
    for (const dep of rule.dependsOn) addPluginWithDeps(dep, target, visited);
  }
  target.add(slug);
}

/**
 * Derive minimal pure-ESM render plugins from project sources + target capabilities.
 * Never emits `dynamic-gi` on targets lacking `'ray-query'` (browser / WeChat).
 */
export function selectDemandedRenderPlugins(
  projectRoot: string,
  options: {
    readonly target?: RenderPluginTargetKind | undefined;
    readonly devMode?: boolean | undefined;
    readonly hasVfx?: boolean | undefined;
    readonly hasWater?: boolean | undefined;
    readonly includePreviewPlugins?: boolean | undefined;
  } = {},
): RenderPluginSelection {
  const targetCapabilities = targetCapabilitiesForBuild(options.target ?? 'browser');
  const capSet = new Set(targetCapabilities);
  const corpus = collectProjectSourceText(projectRoot);
  const selected = new Set<string>();
  const visited = new Set<string>();

  for (const rule of PLUGIN_RULES) {
    if (rule.requires && !rule.requires.every((cap) => capSet.has(cap))) continue;
    if (rule.pattern.test(corpus)) addPluginWithDeps(rule.slug, selected, visited);
  }
  if (options.hasVfx) addPluginWithDeps('vfx', selected, visited);
  if (options.hasWater) addPluginWithDeps('water-slw', selected, visited);
  if (options.devMode) addPluginWithDeps('debug-draw', selected, visited);
  if (options.includePreviewPlugins) {
    addPluginWithDeps('ibl-pmrem', selected, visited);
    addPluginWithDeps('physical-material-extensions', selected, visited);
  }

  const plugins = [...selected].sort();
  const specs = plugins.map((slug) => {
    const spec = PLUGIN_SPECS.get(slug);
    if (spec === undefined) {
      throw new Error(`render-plugin-selection: missing plugin spec for '${slug}'`);
    }
    return spec;
  });
  const importBlock = specs
    .map((spec) => `import { ${spec.exportName} } from '${spec.module}';`)
    .join('\n');
  const listExpr = `[${specs.map((spec) => spec.exportName).join(', ')}]`;
  return {
    targetCapabilities,
    plugins,
    importBlock: importBlock ? `${importBlock}\n` : '',
    listExpr,
    usesWater: WATER_SOURCE_USAGE_PATTERN.test(corpus),
  };
}
