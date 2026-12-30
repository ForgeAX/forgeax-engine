// SI-metric (m, m/s, m^-1) ForgeaX RH Y-up 4-BGL Single-Layer Water lowering:
// Single-Layer Water shading, bilateral depth-guarded refraction, Beer-Lambert absorption,
// Schlick single-scattering, and 4-BGL forward/deferred GBuffer specialization.

import type {
  CustomSurfaceModelProvider,
  CustomSurfaceModelResolveContext,
  CustomSurfaceResolution,
} from '@forgeax/engine-render/kernel';
import {
  buildKernel4BglCustomSurfaceWgsl,
  type KernelCustomMaterialLayoutEntry,
  type KernelResourceKey,
  type KernelSceneSource,
  type KernelStandardCustomShaderOptions,
  LAYOUT_FAMILY_SCENE_4BGL,
} from '@forgeax/engine-render-kernel';
import {
  SCENE_TEMPORAL_WGSL,
  SINGLE_LAYER_WATER_SURFACE_V1_WGSL,
  STANDARD_GBUFFER_WGSL,
} from '@forgeax/engine-shader';
import type {
  MaterialAsset,
  MaterialParameter,
  MaterialStaticSwitches,
  MaterialValue,
} from '@forgeax/engine-types';
import {
  SINGLE_LAYER_WATER_PASS_MODULE,
  WATER_DEFAULT_DEFORMATION_MODULE,
  WATER_SURFACE_MATERIAL_PARAMETER_SCHEMA,
  WATER_SURFACE_SHADER_MODULE,
} from '../material-family.js';
import {
  preprocessWaterWgslModule,
  WATER_ADVANCED_SAMPLING_RAW_WGSL,
  WATER_DEFORMATION_DEFAULT_WGSL,
  WATER_DEFORMATION_INPUT_WGSL,
  WATER_DEFORMATION_V1_ABI_WGSL,
  WATER_FLUID_RAW_WGSL,
  WATER_SLW_CAUSTICS_RAW_WGSL,
  WATER_SLW_MEDIUM_TRANSPORT_RAW_WGSL,
  WATER_SLW_SCENE_SAMPLING_RAW_WGSL,
  WATER_SLW_SHADING_MODEL_RAW_WGSL,
  WATER_SURFACE_WGSL,
  WATER_WAVES_WGSL,
} from '../shaders/embedded.js';
import {
  buildWaterSlwMaterialLayout,
  WATER_MATERIAL_GROUP1_SLOTS,
  WATER_MATERIAL_USER_BINDING_START,
} from './wave-material.js';

export const SINGLE_LAYER_WATER_SURFACE_MODEL = 'single-layer-water' as const;
export const SINGLE_LAYER_WATER_KERNEL_QUEUE = 2550;

export const WATER_SLW_USER_BINDING_SLOTS = Object.freeze({
  riverFlowNormalTexture: WATER_MATERIAL_USER_BINDING_START,
  riverFlowNormalSampler: WATER_MATERIAL_USER_BINDING_START + 1,
  riverTimeNoiseTexture: WATER_MATERIAL_USER_BINDING_START + 2,
  riverTimeNoiseSampler: WATER_MATERIAL_USER_BINDING_START + 3,
  extraUserBindingStart: WATER_MATERIAL_USER_BINDING_START + 4,
} as const);

export type SlwVertexFactoryMode = 'auto' | 'quadtree' | 'static-mesh';

export interface CompileSingleLayerWaterOptions {
  readonly asset: MaterialAsset;
  readonly surfaceWgsl?: string | undefined;
  readonly deformationWgsl?: string | undefined;
  readonly staticSwitches?: MaterialStaticSwitches | undefined;
  readonly vertexMode?: SlwVertexFactoryMode | undefined;
  readonly hasFluidVelocity?: boolean | undefined;
  readonly forwardExtras?: boolean | undefined;
  readonly pointShadow?: boolean | undefined;
  readonly ltcManualBilinear?: boolean | undefined;
}

export interface CompiledSingleLayerWaterProgramSet {
  readonly signature: string;
  readonly forwardWgsl: string;
  readonly deferredFullWgsl: string;
  readonly deferredFullTemporalWgsl: string;
  readonly deferredCompactWgsl: string;
  readonly deferredCompactTemporalWgsl: string;
  readonly paramSlots: NonNullable<CustomSurfaceResolution['paramSlots']>;
  readonly customTextureParams: NonNullable<CustomSurfaceResolution['customTextureParams']>;
  readonly customSamplerParams: NonNullable<CustomSurfaceResolution['customSamplerParams']>;
  readonly customMaterialLayout: readonly KernelCustomMaterialLayoutEntry[];
}

export interface RegisterSingleLayerWaterProgramKeys {
  readonly customShaderKey: KernelResourceKey;
  readonly customDeferredGbufferShaderKey: KernelResourceKey;
  readonly compactDeferredShaderKey: KernelResourceKey;
}

type SlwParamSlot = NonNullable<CustomSurfaceResolution['paramSlots']>[number];
type SlwVariant =
  | 'forward'
  | 'deferred-full'
  | 'deferred-full-temporal'
  | 'deferred-compact'
  | 'deferred-compact-temporal';

const stripDirectives = (wgsl: string): string =>
  wgsl.replace(/^\s*#(?:define_import_path|import|pragma)\b[^\n]*\n?/gm, '');

const CLEAN_WAVES_WGSL = stripDirectives(WATER_WAVES_WGSL);
const CLEAN_GBUFFER_WGSL = stripDirectives(STANDARD_GBUFFER_WGSL);
const CLEAN_TEMPORAL_WGSL = stripDirectives(SCENE_TEMPORAL_WGSL);
const CLEAN_SURFACE_V1_WGSL = stripDirectives(SINGLE_LAYER_WATER_SURFACE_V1_WGSL);

const packView = new DataView(new ArrayBuffer(4));

function hashSlwSignature(text: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ ((ch + i) & 0xffff), 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}

export function isSingleLayerWaterMaterialAsset(asset: MaterialAsset): boolean {
  return (
    asset.surface?.model === SINGLE_LAYER_WATER_SURFACE_MODEL ||
    asset.passes?.some((pass) => pass.program.module === SINGLE_LAYER_WATER_PASS_MODULE) === true
  );
}

function buildSlwParamSlots(schema: readonly MaterialParameter[]): readonly SlwParamSlot[] {
  const slots: SlwParamSlot[] = [];
  for (const param of schema) {
    const m = /^(?:(f32|float)|(i32|int)|(u32|uint)|vec([234])(?:<f32>)?|(color))$/.exec(
      param.type,
    );
    if (m === null) continue;
    const components =
      m[4] !== undefined ? (Number(m[4]) as 2 | 3 | 4) : m[5] !== undefined ? 4 : 1;
    const kind = m[2] !== undefined ? 'i32' : m[3] !== undefined ? 'u32' : 'f32';
    const wgslType = components === 1 ? kind : `vec${components}<f32>`;
    const defaultValue = 'default' in param ? param.default : undefined;
    slots.push({
      name: param.name,
      wgslType,
      slotIndex: slots.length,
      components,
      kind,
      ...(defaultValue === undefined ? {} : { defaultValue }),
    });
  }
  return slots;
}

export function packSingleLayerWaterMaterialParameters(
  slots: readonly SlwParamSlot[],
  values: Readonly<Record<string, MaterialValue | null | undefined>>,
): Float32Array {
  const out = new Float32Array(Math.max(1, slots.length) * 4);
  for (const slot of slots) {
    const raw = values[slot.name] ?? slot.defaultValue;
    if (raw === undefined || raw === null) continue;
    const base = slot.slotIndex * 4;
    if (typeof raw === 'number' || typeof raw === 'boolean') {
      const num = typeof raw === 'boolean' ? (raw ? 1 : 0) : Number.isFinite(raw) ? raw : 0;
      if (slot.kind === 'i32') {
        packView.setInt32(0, Math.trunc(num), true);
        out[base] = packView.getFloat32(0, true);
      } else if (slot.kind === 'u32') {
        packView.setUint32(0, Math.max(0, Math.trunc(num)) >>> 0, true);
        out[base] = packView.getFloat32(0, true);
      } else {
        out[base] = num;
      }
    } else if (Array.isArray(raw)) {
      for (let c = 0, n = Math.min(slot.components, raw.length, 4); c < n; c++) {
        const val = raw[c];
        if (typeof val === 'number' && Number.isFinite(val)) out[base + c] = val;
      }
    }
  }
  return out;
}

function rewriteParamReads(wgsl: string, slots: readonly SlwParamSlot[]): string {
  if (slots.length === 0) return wgsl;
  const byName = new Map(slots.map((slot) => [slot.name, slot]));
  const swizzles = ['', '.x', '.xy', '.xyz', ''] as const;
  return wgsl.replace(/(?<![.\w])material\.([A-Za-z_][A-Za-z0-9_]*)\b/g, (full, name: string) => {
    const slot = byName.get(name);
    if (slot === undefined) return full;
    const cell = `u_mat.extra[${slot.slotIndex}]`;
    return slot.kind === 'i32'
      ? `bitcast<i32>(${cell}.x)`
      : slot.kind === 'u32'
        ? `bitcast<u32>(${cell}.x)`
        : `${cell}${swizzles[slot.components] ?? ''}`;
  });
}

const SLW_CORE_GROUP1_FRAGMENT_TEXTURES = 6;
const SLW_RESERVED_SCHEMA_TEXTURES = new Set<string>([
  'waterFoamTexture',
  'waterNormalTexture',
  'riverFlowNormalTexture',
  'riverTimeNoiseTexture',
  'waterOceanPatchTexture',
  'waterOceanFoamTexture',
]);

function resolveSlwEffectiveSchema(asset: MaterialAsset | undefined): readonly MaterialParameter[] {
  if (asset === undefined) return WATER_SURFACE_MATERIAL_PARAMETER_SCHEMA;
  const useDefaultSchema =
    asset.surface?.module === undefined || asset.surface.module === WATER_SURFACE_SHADER_MODULE;
  return asset.parameters !== undefined && asset.parameters.length > 0
    ? asset.parameters
    : useDefaultSchema
      ? WATER_SURFACE_MATERIAL_PARAMETER_SCHEMA
      : [];
}

/**
 * Counts fixed (non-switch-controlled) Group 1 fragment sampled textures declared for an SLW
 * material: 6 core slots (`waterInfo`, `opaqueRawDepth`, `foam`, `normal`, `riverFlowNormal`,
 * `riverTimeNoise`), optional `waterOceanFoamTexture` when declared by schema, and any extra
 * user texture parameters. Shared with `EcsWaterSurfaceSync` budget clamping so clamping never
 * undercounts schema textures.
 */
export function countSlwSchemaFixedFragmentTextures(asset: MaterialAsset | undefined): number {
  const schema = resolveSlwEffectiveSchema(asset);
  let count = SLW_CORE_GROUP1_FRAGMENT_TEXTURES;
  let sawOceanFoam = false;
  for (const param of schema) {
    if (param.type !== 'texture') continue;
    if (param.name === 'waterOceanFoamTexture') {
      if (!sawOceanFoam) {
        sawOceanFoam = true;
        count += 1;
      }
      continue;
    }
    if (!SLW_RESERVED_SCHEMA_TEXTURES.has(param.name)) {
      count += 1;
    }
  }
  return count;
}

function buildSlwGroup1Plan(
  schema: readonly MaterialParameter[],
  hasFluidSim: boolean,
  hasFluidVel: boolean,
  includeFluidModule: boolean,
  hasOceanPatch: boolean,
) {
  const S = WATER_MATERIAL_GROUP1_SLOTS;
  const U = WATER_SLW_USER_BINDING_SLOTS;
  const vf = 'vertex-fragment' as const;
  const hasSchemaOceanFoam = schema.some(
    (param) => param.type === 'texture' && param.name === 'waterOceanFoamTexture',
  );
  // Only declare active optional textures so fragment sampled texture count fits within
  // the WebGPU spec baseline of 16 textures per stage (Group 2 uses up to 8 on 16-texture GPUs).
  const decls: string[] = [
    `@group(1) @binding(${S.opaqueRawDepth}) var slwOpaqueRawDepthTexture: texture_depth_2d;\n@group(1) @binding(${S.foamTexture}) var waterFoamTexture: texture_2d<f32>;\n@group(1) @binding(${S.normalTexture}) var waterNormalTexture: texture_2d<f32>;\n@group(1) @binding(${S.normalSampler}) var waterNormalTexture_sampler: sampler;\n@group(1) @binding(${S.foamSampler}) var waterFoamTexture_sampler: sampler;\n@group(1) @binding(${U.riverFlowNormalTexture}) var riverFlowNormalTexture: texture_2d<f32>;\n@group(1) @binding(${U.riverFlowNormalSampler}) var riverFlowNormalTexture_sampler: sampler;\n@group(1) @binding(${U.riverTimeNoiseTexture}) var riverTimeNoiseTexture: texture_2d<f32>;\n@group(1) @binding(${U.riverTimeNoiseSampler}) var riverTimeNoiseTexture_sampler: sampler;`,
  ];
  if (hasOceanPatch)
    decls.push(
      `@group(1) @binding(${S.oceanTexture}) var waterOceanPatchTexture: texture_2d<f32>;`,
    );
  if (hasSchemaOceanFoam)
    decls.push(
      `@group(1) @binding(${S.oceanFoamTexture}) var waterOceanFoamTexture: texture_2d<f32>;`,
    );
  if (!includeFluidModule) {
    decls.push(
      `struct WaterSimDescriptor { fluidGrid: vec4<f32>, oceanMeta: vec4<f32> };\n@group(1) @binding(${S.simDescriptor}) var<uniform> waterSimDescriptor: WaterSimDescriptor;`,
    );
  }
  const pairs: readonly [string, number, number][] = [
    ['waterFoamTexture', S.foamTexture, S.foamSampler],
    ['waterNormalTexture', S.normalTexture, S.normalSampler],
    ['riverFlowNormalTexture', U.riverFlowNormalTexture, U.riverFlowNormalSampler],
    ['riverTimeNoiseTexture', U.riverTimeNoiseTexture, U.riverTimeNoiseSampler],
  ];
  const extraLayout: KernelCustomMaterialLayoutEntry[] = [
    ...(hasFluidVel
      ? [
          {
            binding: S.fluidVelocityTexture,
            visibility: vf,
            kind: 'texture-2d' as const,
          },
          {
            binding: S.fluidVelocitySampler,
            visibility: vf,
            kind: 'sampler-filtering' as const,
          },
        ]
      : []),
    ...pairs.slice(2).flatMap(([, tSlot, sSlot]) => [
      { binding: tSlot, visibility: vf, kind: 'texture-2d' as const },
      { binding: sSlot, visibility: vf, kind: 'sampler-filtering' as const },
    ]),
  ];
  const textureParams = pairs.map(([name, binding]) => ({ binding, name }));
  const samplerParams = pairs.map(([name, , binding]) => ({ binding, name }));
  let nextSlot: number = U.extraUserBindingStart;
  for (const param of schema) {
    if (param.type !== 'texture' || SLW_RESERVED_SCHEMA_TEXTURES.has(param.name)) continue;
    const texSlot = nextSlot++;
    const unfilterable = 'sampleType' in param && param.sampleType === 'unfilterable-float';
    decls.push(`@group(1) @binding(${texSlot}) var ${param.name}: texture_2d<f32>;`);
    extraLayout.push({ binding: texSlot, visibility: vf, kind: 'texture-2d' });
    textureParams.push({ binding: texSlot, name: param.name });
    if (!unfilterable) {
      const smpSlot = nextSlot++;
      decls.push(`@group(1) @binding(${smpSlot}) var ${param.name}_sampler: sampler;`);
      extraLayout.push({ binding: smpSlot, visibility: vf, kind: 'sampler-filtering' });
      samplerParams.push({ binding: smpSlot, name: param.name });
    }
  }
  return {
    customGroup1BindingsWgsl: decls.join('\n'),
    customMaterialLayout: buildWaterSlwMaterialLayout(extraLayout, {
      includeFluidTexture: hasFluidSim,
      includeOceanTexture: hasOceanPatch,
      includeOceanFoamTexture: hasSchemaOceanFoam,
    }),
    customTextureParams: textureParams,
    customSamplerParams: samplerParams,
  };
}

function buildSlwShadingModelDefines(isDef: boolean, isTemp: boolean): ReadonlySet<string> {
  return new Set<string>([
    'KERNEL_SHADING_MODEL',
    'KERNEL_NON_METAL',
    'KERNEL_OPAQUE_SURFACE',
    'KERNEL_NO_SPECULAR_AA',
    'KERNEL_NO_FORWARD_QUANTIZATION',
    'KERNEL_ALLOW_BACKLIT_DIRECT',
    'KERNEL_SM_V0',
    'KERNEL_SM_V1',
    'KERNEL_SM_V2',
    'KERNEL_SM_U0',
    'KERNEL_SM_VERTEX',
    'KERNEL_SM_DIRECT_PRE_LOOP',
    'KERNEL_SM_DIR_LIGHT',
    'KERNEL_SM_PLANAR_REFLECTION',
    'KERNEL_SM_INDIRECT',
    'KERNEL_SM_FINISH',
    ...(!isDef ? ['KERNEL_SM_ENV_REFLECTION_DIR'] : []),
    ...(isTemp ? ['KERNEL_SM_V3', 'KERNEL_SM_V4'] : []),
    ...(isDef ? ['KERNEL_SM_CUSTOM_OUTPUT', 'KERNEL_HDR_ONLY_OUTPUT', 'KERNEL_NO_VIEW_FOG'] : []),
  ]);
}

export function compileSingleLayerWaterProgramSet(
  options: CompileSingleLayerWaterOptions,
  ctx?: CustomSurfaceModelResolveContext,
): CompiledSingleLayerWaterProgramSet {
  const { asset } = options;
  const sw = options.staticSwitches ?? asset.staticSwitches ?? {};
  const hasDeform =
    options.deformationWgsl !== undefined || asset.surface?.deformation !== undefined;
  const hasFluid = sw.waterFluidSimulation === true;
  const hasFluidVel = hasFluid && options.hasFluidVelocity === true;
  const hasOcean = sw.waterOceanPatch === true;
  const schema = resolveSlwEffectiveSchema(asset);
  const hasWaterSurfaceParams = schema.some((param) => param.name === 'enableWaveVelocityMask');
  const useForwardExtras =
    options.forwardExtras ??
    (ctx?.source as { readonly supportsForwardExtras?: boolean } | undefined)
      ?.supportsForwardExtras ??
    true;
  const vertexMode = options.vertexMode ?? 'auto';
  const paramSlots = buildSlwParamSlots(schema);
  const hasCausticsMaxIntensity = paramSlots.some(
    (slot) => slot.name === 'causticsMaxIntensity' && slot.kind === 'f32',
  );
  const defines: Readonly<Record<string, boolean>> = {
    WATER_BAKED_SIMULATION: sw.waterBakedSimulation === true,
    WATER_FLUID_SIMULATION: hasFluid,
    WATER_FLUID_VELOCITY_BINDING: hasFluidVel,
    WATER_OCEAN_PATCH: hasOcean,
    MATERIAL_WATER_DEFORMATION_AVAILABLE: hasDeform,
    WATER_SURFACE_MATERIAL_PARAMETERS: hasWaterSurfaceParams,
    SLW_KERNEL_4BGL_LOWERING: true,
    SLW_USE_FORWARD_EXTRAS: useForwardExtras,
    SLW_VERTEX_DEFORM: hasDeform,
    SLW_VERTEX_MODE_QUADTREE: vertexMode === 'quadtree',
    SLW_VERTEX_MODE_STATIC_MESH: vertexMode === 'static-mesh',
    SLW_HAS_CAUSTICS_MAX_INTENSITY: hasCausticsMaxIntensity,
  };
  const includeFluid = hasFluid || hasOcean;
  const group1 = buildSlwGroup1Plan(schema, hasFluid, hasFluidVel, includeFluid, hasOcean);
  const modWgsl = (name: string | undefined, fallback: string, defaultId: string): string => {
    if (name === undefined || name === defaultId) return fallback;
    const reg = ctx?.shaderRegistry;
    const src =
      reg?.materialTemplateModuleSource?.(name) ??
      reg?.shaderTemplateSources?.()?.[name] ??
      ctx?.templateSources?.project?.[name] ??
      ctx?.templateSources?.engine?.[name];
    return typeof src === 'string' && src.length > 0 ? src : fallback;
  };
  const surfMod = asset.surface?.module;
  const defMod = asset.surface?.deformation?.module;
  const rawSurf =
    options.surfaceWgsl ?? modWgsl(surfMod, WATER_SURFACE_WGSL, WATER_SURFACE_SHADER_MODULE);
  const rawDef = hasDeform
    ? (options.deformationWgsl ??
      modWgsl(defMod, WATER_DEFORMATION_DEFAULT_WGSL, WATER_DEFAULT_DEFORMATION_MODULE))
    : '';
  const prep = (src: string, activeDefines: Readonly<Record<string, boolean>> = defines) =>
    rewriteParamReads(preprocessWaterWgslModule(src, activeDefines), paramSlots);
  // RenderGraph common-passes.ts binds water-slw-backdrop-copy to extraBindings slot 4
  // (@group(2) @binding(18) t_ssr_history) in both Forward and Deferred SLW passes.
  const baseModuleWgsl = [
    CLEAN_SURFACE_V1_WGSL,
    WATER_DEFORMATION_V1_ABI_WGSL,
    CLEAN_WAVES_WGSL,
    preprocessWaterWgslModule(WATER_DEFORMATION_INPUT_WGSL, defines),
    ...(includeFluid ? [preprocessWaterWgslModule(WATER_FLUID_RAW_WGSL, defines)] : []),
    ...(hasOcean ? [preprocessWaterWgslModule(WATER_ADVANCED_SAMPLING_RAW_WGSL, defines)] : []),
    ...(hasDeform ? [prep(rawDef)] : []),
    preprocessWaterWgslModule(WATER_SLW_SCENE_SAMPLING_RAW_WGSL, defines),
    preprocessWaterWgslModule(WATER_SLW_MEDIUM_TRANSPORT_RAW_WGSL, defines),
    preprocessWaterWgslModule(WATER_SLW_CAUSTICS_RAW_WGSL, defines),
    prep(rawSurf),
  ].join('\n\n');
  const buildVariant = (variant: SlwVariant): string => {
    const isDef = variant !== 'forward';
    const isCompact = variant === 'deferred-compact' || variant === 'deferred-compact-temporal';
    const isTemp = variant === 'deferred-full-temporal' || variant === 'deferred-compact-temporal';
    const variantDefines: Readonly<Record<string, boolean>> = {
      ...defines,
      SLW_DEFERRED: isDef,
      SLW_DEFERRED_COMPACT: isCompact,
      SLW_TEMPORAL: isTemp,
    };
    const moduleWgsl = [
      baseModuleWgsl,
      ...(isDef ? [CLEAN_GBUFFER_WGSL] : []),
      ...(isTemp ? [CLEAN_TEMPORAL_WGSL] : []),
      prep(WATER_SLW_SHADING_MODEL_RAW_WGSL, variantDefines),
    ].join('\n\n');
    return buildKernel4BglCustomSurfaceWgsl({
      skinned: false,
      extraVec4Count: Math.max(1, paramSlots.length),
      customGroup1BindingsWgsl: group1.customGroup1BindingsWgsl,
      customObjectParamsXY: true,
      standardPbrOnly: true,
      nonMetal: true,
      specularAa: false,
      opaqueSurface: true,
      dynamicGiTranslucencyMode: useForwardExtras ? 'gi-only' : 'none',
      inlineSsr: false,
      reflectionProbes: !isDef,
      hdrOnlyOutput: isDef,
      unfoggedOpaque: isDef,
      skipAlphaClip: true,
      noTransparentAerial: true,
      allowBacklitDirectLighting: true,
      forceInlineFogAndAerial: false,
      forwardExtras: useForwardExtras,
      pointShadow: options.pointShadow,
      ltcManualBilinear: options.ltcManualBilinear,
      shadingModel: {
        defines: buildSlwShadingModelDefines(isDef, isTemp),
        moduleWgsl,
      },
    });
  };
  const forwardWgsl = buildVariant('forward');
  const signature = hashSlwSignature(`${vertexMode}|${JSON.stringify(defines)}|${forwardWgsl}`);
  return createLazyCompiledSlwProgramSet(signature, forwardWgsl, buildVariant, paramSlots, group1);
}

function createLazyCompiledSlwProgramSet(
  signature: string,
  forwardWgsl: string,
  buildVariant: (variant: SlwVariant) => string,
  paramSlots: CompiledSingleLayerWaterProgramSet['paramSlots'],
  group1: ReturnType<typeof buildSlwGroup1Plan>,
): CompiledSingleLayerWaterProgramSet {
  let deferredFull: string | undefined;
  let deferredFullTemporal: string | undefined;
  let deferredCompact: string | undefined;
  let deferredCompactTemporal: string | undefined;
  return {
    signature,
    forwardWgsl,
    get deferredFullWgsl(): string {
      if (deferredFull === undefined) deferredFull = buildVariant('deferred-full');
      return deferredFull;
    },
    get deferredFullTemporalWgsl(): string {
      if (deferredFullTemporal === undefined) {
        deferredFullTemporal = buildVariant('deferred-full-temporal');
      }
      return deferredFullTemporal;
    },
    get deferredCompactWgsl(): string {
      if (deferredCompact === undefined) deferredCompact = buildVariant('deferred-compact');
      return deferredCompact;
    },
    get deferredCompactTemporalWgsl(): string {
      if (deferredCompactTemporal === undefined) {
        deferredCompactTemporal = buildVariant('deferred-compact-temporal');
      }
      return deferredCompactTemporal;
    },
    paramSlots,
    customTextureParams: group1.customTextureParams,
    customSamplerParams: group1.customSamplerParams,
    customMaterialLayout: group1.customMaterialLayout,
  };
}

const colorTarget = (format: 'rgba16float' | 'rg32uint' | 'r32uint') => ({
  format,
  blendMode: 'none' as const,
});

export function registerSingleLayerWaterProgramSet(
  source: KernelSceneSource,
  programs: CompiledSingleLayerWaterProgramSet,
  keyPrefix = 'water.slw',
): RegisterSingleLayerWaterProgramKeys | undefined {
  const base = `${keyPrefix}:${programs.signature}`;
  const fwdKey = `${base}:fwd`;
  const fullKey = `${base}:gbuf-full`;
  const compactKey = `${base}:gbuf-compact`;
  const shared: KernelStandardCustomShaderOptions = {
    layoutFamilyId: LAYOUT_FAMILY_SCENE_4BGL,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    cullMode: 'none',
    depthStencil: {
      format: 'depth32float',
      depthWriteEnabled: true,
      depthCompare: 'greater-equal',
    },
    customMaterialLayout: programs.customMaterialLayout,
  };
  if (!source.registerCustomShader(fwdKey, programs.forwardWgsl, shared).ok) return undefined;
  const regDef = (
    k: string,
    code: string,
    buildTemporalCode: () => string,
    gbA: 'rg32uint' | 'r32uint',
  ): boolean => {
    const colorTargets = [colorTarget('rgba16float'), colorTarget(gbA), colorTarget('r32uint')];
    const tTargets = [...colorTargets, colorTarget('rgba16float')];
    return source.registerCustomShader(k, code, {
      ...shared,
      colorTargets,
      lazy: true,
      temporalVariant: {
        key: `${k}:temporal`,
        build: () => ({
          code: buildTemporalCode(),
          options: { ...shared, colorTargets: tTargets },
        }),
      },
    }).ok;
  };
  if (
    !regDef(fullKey, programs.deferredFullWgsl, () => programs.deferredFullTemporalWgsl, 'rg32uint')
  ) {
    return undefined;
  }
  if (
    !regDef(
      compactKey,
      programs.deferredCompactWgsl,
      () => programs.deferredCompactTemporalWgsl,
      'r32uint',
    )
  ) {
    return undefined;
  }
  return {
    customShaderKey: fwdKey,
    customDeferredGbufferShaderKey: fullKey,
    compactDeferredShaderKey: compactKey,
  };
}

const SLW_MATERIAL_OVERRIDES: NonNullable<CustomSurfaceResolution['materialOverrides']> =
  Object.freeze({
    transparent: false,
    alphaMode: 'opaque',
    blendMode: 'none',
    noBlending: true,
    depthWrite: true,
    queue: SINGLE_LAYER_WATER_KERNEL_QUEUE,
  });

export class SingleLayerWaterSurfaceModelProvider implements CustomSurfaceModelProvider {
  readonly model = SINGLE_LAYER_WATER_SURFACE_MODEL;
  private readonly programCache = new Map<string, CompiledSingleLayerWaterProgramSet>();
  private readonly registeredBySource = new WeakMap<
    KernelSceneSource,
    Map<string, RegisterSingleLayerWaterProgramKeys>
  >();
  private readonly slotsByKey = new Map<KernelResourceKey, readonly SlwParamSlot[]>();

  matches(asset: MaterialAsset): boolean {
    return isSingleLayerWaterMaterialAsset(asset);
  }

  usesTimeSlot(_customShaderKey: KernelResourceKey): boolean {
    return false;
  }

  repackExtraParams(
    key: KernelResourceKey,
    values: Readonly<Record<string, MaterialValue | null | undefined>>,
  ): Float32Array | undefined {
    const slots = this.slotsByKey.get(key);
    return slots === undefined ? undefined : packSingleLayerWaterMaterialParameters(slots, values);
  }

  resolve(ctx: CustomSurfaceModelResolveContext): CustomSurfaceResolution | undefined {
    if (!this.matches(ctx.asset)) return undefined;
    const surfaceModule = ctx.asset.surface?.module ?? WATER_SURFACE_SHADER_MODULE;
    const useForwardExtras =
      (ctx.source as { readonly supportsForwardExtras?: boolean }).supportsForwardExtras ?? true;
    const schemaKey =
      ctx.asset.parameters
        ?.map(
          (p) =>
            `${p.name}:${p.type}:${'sampleType' in p ? (p.sampleType ?? '') : ''}:${p.default === undefined ? '' : JSON.stringify(p.default)}`,
        )
        .join('|') ?? null;
    const cacheKey = JSON.stringify([
      surfaceModule,
      ctx.asset.surface?.deformation?.module ?? null,
      ctx.asset.staticSwitches ?? null,
      schemaKey,
      useForwardExtras,
    ]);
    let programs = this.programCache.get(cacheKey);
    if (programs === undefined) {
      programs = compileSingleLayerWaterProgramSet(
        { asset: ctx.asset, forwardExtras: useForwardExtras },
        ctx,
      );
      this.programCache.set(cacheKey, programs);
    }
    let sourceMap = this.registeredBySource.get(ctx.source);
    if (sourceMap === undefined) {
      sourceMap = new Map();
      this.registeredBySource.set(ctx.source, sourceMap);
    }
    let keys = sourceMap.get(programs.signature);
    if (keys === undefined) {
      keys = registerSingleLayerWaterProgramSet(ctx.source, programs);
      if (keys === undefined) return undefined;
      sourceMap.set(programs.signature, keys);
      this.slotsByKey.set(keys.customShaderKey, programs.paramSlots);
      this.slotsByKey.set(keys.customDeferredGbufferShaderKey, programs.paramSlots);
      this.slotsByKey.set(keys.compactDeferredShaderKey, programs.paramSlots);
    }
    return {
      ...keys,
      extraParams: packSingleLayerWaterMaterialParameters(programs.paramSlots, ctx.values),
      paramSlots: programs.paramSlots,
      customTextureParams: programs.customTextureParams,
      customSamplerParams: programs.customSamplerParams,
      requiresSceneBackdrop: true,
      compiledWgsl: programs.forwardWgsl,
      surfaceModule,
      surfaceModel: SINGLE_LAYER_WATER_SURFACE_MODEL,
      materialOverrides: SLW_MATERIAL_OVERRIDES,
    };
  }
}

export function createSingleLayerWaterSurfaceModelProvider(): SingleLayerWaterSurfaceModelProvider {
  return new SingleLayerWaterSurfaceModelProvider();
}
