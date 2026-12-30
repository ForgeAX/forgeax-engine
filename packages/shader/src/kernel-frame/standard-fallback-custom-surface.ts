import { injectMeshUvInputs } from '../kernel/core-pipeline-wgsl.js';
import { UNIFORM_PBR_PROGRAM_MASK } from '../kernel/shared-pbr-wgsl.js';
import { CORE_WGSL_ASSETS } from '../kernel/wgsl-slices/core.js';
import type {
  KernelAssetApi,
  KernelBindGroupLayoutEntry,
  KernelGraphFrameResources,
} from './kernel-interfaces.js';
import type { SamplerId, ShaderProgramId, TextureId } from './kernel-primitives.js';
import { buildKernelUniformPbrWgsl } from './shaders.js';
import {
  UNIFORM_PBR_FLAG_INLINE_SSR,
  UNIFORM_PBR_FLAG_PLANAR_REFLECTION,
  UNIFORM_PBR_FLAG_RECT_AREA_LTC,
  UNIFORM_PBR_FLAGS_ALL,
} from './shared-shaders.js';
import {
  standardForwardTextureMask,
  usesDefaultUniformOpaqueInputs,
} from './standard-material-features.js';
import { MATERIAL_UBO_FLOATS } from './standard-renderer-helpers.js';
import {
  buildUniformPbrBindGroupLayouts,
  type StandardResources,
} from './standard-renderer-resources.js';
import type {
  KernelStandardPipelineFrame,
  KernelUniformFallbackDraw,
  KernelUniformFallbackSurfaceSpec,
} from './types.js';
import { countOptionalFlagTextures } from './uniform-material-layers.js';
import { uniformVertexLayout, usesSingleWeightVertices } from './uniform-vertex-layout.js';

const STAGE_FRAGMENT = 2;
const STAGE_VERTEX_FRAGMENT = 3;
const CUSTOM_PARAMS_BINDING = 16;
const CUSTOM_TEXTURE_BINDING_BASE = 30;
const BASE_SAMPLED_TEXTURES = 11;
const WEBGL2_MAX_SAMPLED_TEXTURES = 16;

export interface FallbackShaderHostLike {
  readonly resources: Pick<StandardResources, 'getStandardParent'>;
  readonly hdrFormat: GPUTextureFormat;
  readonly float16Filterable: boolean;
  readonly assets: Pick<KernelAssetApi, 'registerShaderProgram'>;
}

/** Clamps optional SSR/Planar/LTC feature flags so base + optional + custom textures never exceed 16. */
export function resolveEffectiveCustomSurfaceVariantFlags(
  spec: KernelUniformFallbackSurfaceSpec | undefined,
  variantFlags: number,
): number {
  let flags = variantFlags & UNIFORM_PBR_PROGRAM_MASK;
  const customTexCount = spec?.customTextures?.length ?? 0;
  if (customTexCount <= 0) return flags;
  if (
    BASE_SAMPLED_TEXTURES + countOptionalFlagTextures(flags) + customTexCount >
    WEBGL2_MAX_SAMPLED_TEXTURES
  ) {
    flags &= ~UNIFORM_PBR_FLAG_INLINE_SSR;
  }
  if (
    BASE_SAMPLED_TEXTURES + countOptionalFlagTextures(flags) + customTexCount >
    WEBGL2_MAX_SAMPLED_TEXTURES
  ) {
    flags &= ~UNIFORM_PBR_FLAG_RECT_AREA_LTC;
  }
  if (
    BASE_SAMPLED_TEXTURES + countOptionalFlagTextures(flags) + customTexCount >
    WEBGL2_MAX_SAMPLED_TEXTURES
  ) {
    flags &= ~UNIFORM_PBR_FLAG_PLANAR_REFLECTION;
  }
  return flags;
}

export function buildUniformCustomSurfaceBindGroupLayouts(
  mode: 'standard' | 'skinned',
  float16Filterable: boolean,
  featureFlags: number,
  spec: KernelUniformFallbackSurfaceSpec,
  textureMask?: number,
): readonly (readonly KernelBindGroupLayoutEntry[])[] {
  const base =
    buildUniformPbrBindGroupLayouts(mode, float16Filterable, featureFlags, textureMask)[0] ?? [];
  const entries: KernelBindGroupLayoutEntry[] = [
    ...base,
    {
      binding: CUSTOM_PARAMS_BINDING,
      visibility: STAGE_VERTEX_FRAGMENT,
      buffer: { type: 'uniform' },
    },
  ];
  const customTextures = spec.customTextures ?? [];
  for (let i = 0; i < customTextures.length; i++) {
    const tex = customTextures[i];
    if (tex === undefined) continue;
    const texBinding = CUSTOM_TEXTURE_BINDING_BASE + i * 2;
    const smpBinding = texBinding + 1;
    entries.push(
      {
        binding: texBinding,
        visibility: STAGE_FRAGMENT,
        texture: {
          sampleType: tex.sampleType ?? 'float',
          ...(tex.cubeView === true
            ? { viewDimension: 'cube' as const }
            : tex.wgslType === 'texture_2d_array<f32>'
              ? { viewDimension: '2d-array' as const }
              : tex.wgslType === 'texture_3d<f32>'
                ? { viewDimension: '3d' as const }
                : {}),
        },
      },
      {
        binding: smpBinding,
        visibility: STAGE_FRAGMENT,
        sampler: { type: 'filtering' },
      },
    );
  }
  return [entries];
}

function buildCustomTextureDeclarationsWgsl(spec: KernelUniformFallbackSurfaceSpec): string {
  const customTextures = spec.customTextures ?? [];
  if (customTextures.length === 0) return '';
  const lines: string[] = [];
  for (let i = 0; i < customTextures.length; i++) {
    const tex = customTextures[i];
    if (tex === undefined) continue;
    const texBinding = CUSTOM_TEXTURE_BINDING_BASE + i * 2;
    const smpBinding = texBinding + 1;
    const wgslType =
      tex.wgslType ?? (tex.cubeView === true ? 'texture_cube<f32>' : 'texture_2d<f32>');
    lines.push(`@group(0) @binding(${texBinding}) var ${tex.name}: ${wgslType};`);
    lines.push(`@group(0) @binding(${smpBinding}) var ${tex.name}_sampler: sampler;`);
  }
  return lines.join('\n');
}

function injectCustomSurfaceVertex(wgsl: string, spec: KernelUniformFallbackSurfaceSpec): string {
  let out = injectMeshUvInputs(wgsl, spec.meshUvChannels);
  const varyings = spec.extraVaryings ?? [];
  if (varyings.length > 0) {
    const decls = varyings
      .map((v, idx) => `  @location(${7 + idx}) ${v.name}: ${v.type},`)
      .join('\n');
    out = out.replace(
      '  @location(6) local_pos: vec3<f32>,\n};',
      `  @location(6) local_pos: vec3<f32>,\n${decls}\n};`,
    );
  }
  if (spec.vsDeformWgsl !== undefined || spec.vsExtraVaryingsWgsl !== undefined) {
    const vsTarget = CORE_WGSL_ASSETS['core/vs-target'];
    const deformBlock = spec.vsDeformWgsl ?? '';
    const extraBlock =
      spec.vsExtraVaryingsWgsl === undefined
        ? ''
        : `\n${spec.vsExtraVaryingsWgsl.replace(/\bout\./g, 'o.')}`;
    const deformedBody = vsTarget
      .replace('vec4<f32>(pos, 1.0)', 'vec4<f32>(local_pos, 1.0)')
      .replace('o.local_pos = pos;', 'o.local_pos = local_pos;')
      .replaceAll('normal.', 'local_n.');
    const vsReplacement = `  var local_pos = pos;\n  var local_n = normal;\n${deformBlock}\n${deformedBody}${extraBlock}`;
    out = out.replace(vsTarget, vsReplacement);
  }
  return out;
}

export function buildKernelUniformCustomSurfaceWgsl(options: {
  readonly spec: KernelUniformFallbackSurfaceSpec;
  readonly skinned: boolean;
  readonly singleWeightVertices?: boolean | undefined;
  readonly ltcManualBilinear: boolean;
  readonly featureFlags: number;
  readonly routeB: boolean;
  readonly textureMask?: number | undefined;
}): string {
  const { spec, skinned, ltcManualBilinear, featureFlags, routeB } = options;
  const vec4Count = Math.max(1, spec.extraVec4Count);
  const baseWgsl = buildKernelUniformPbrWgsl({
    singleWeightVertices: options.singleWeightVertices,
    skinned,
    ltcManualBilinear,
    featureFlags,
    textureMask: options.textureMask,
    surfaceInputs: true,
    ...(routeB ? { forwardScreenMode: 'route-b' as const } : {}),
  });
  const texDecls = buildCustomTextureDeclarationsWgsl(spec);
  const headerBlock = [
    `struct CustomSurfaceParamsUniform { extra: array<vec4<f32>, ${vec4Count}> };`,
    `@group(0) @binding(${CUSTOM_PARAMS_BINDING}) var<uniform> u_custom_params: CustomSurfaceParamsUniform;`,
    ...(texDecls.length > 0 ? [texDecls] : []),
    spec.helperWgsl,
    '',
    'struct VsOut {',
  ].join('\n');
  let wgsl = baseWgsl.replace('struct VsOut {', headerBlock);
  wgsl = injectCustomSurfaceVertex(wgsl, spec);
  wgsl = wgsl
    .replace(
      '  let alpha = saturate(eff_tex_a * u_draw.albedo.a * v_col.a);',
      '  var alpha = saturate(eff_tex_a * u_draw.albedo.a * v_col.a);\n  var alpha_cutoff = u_draw.pbr_params.z;',
    )
    .replace(
      '  if ((mat_flags & 2u) != 0u && alpha <= u_draw.pbr_params.z) {\n    discard;\n  }\n  if ((mat_flags & 256u) != 0u && alpha < _fb_ah_t) {\n    discard;\n  }',
      '',
    )
    .replace(
      '  let metallic = saturate(u_draw.pbr_params.y * mr_tex.b);',
      '  var metallic = saturate(u_draw.pbr_params.y * mr_tex.b);',
    );

  const discardTail = CORE_WGSL_ASSETS['core/discard-tail'];

  if (spec.unlit === true) {
    wgsl = wgsl.replace(
      '  var lit_raw = base * fb_exposure;',
      `${spec.fsSurfaceWgsl}\n${discardTail}\n  var lit_raw = base * fb_exposure;`,
    );
  } else {
    wgsl = wgsl.replace(
      '  let emissive = u_draw.emissive_occ.rgb * emissive_tex;',
      `  var emissive = u_draw.emissive_occ.rgb * emissive_tex;\n${spec.fsSurfaceWgsl}\n${discardTail}`,
    );
    if (spec.fsFinishLightingWgsl !== undefined) {
      wgsl = wgsl.replace(
        '  lit_raw = (ambient + direct + emissive_out) * fb_exposure;',
        `${spec.fsFinishLightingWgsl}\n  lit_raw = (ambient + direct + emissive_out) * fb_exposure;`,
      );
    }
  }
  return wgsl;
}

export function packCustomSurfaceUniformBytes(
  spec: KernelUniformFallbackSurfaceSpec,
  fullMaterialParams: Float32Array | undefined,
): Uint8Array {
  const vec4Count = Math.max(1, spec.extraVec4Count);
  const floatCount = vec4Count * 4;
  const out = new Float32Array(floatCount);
  if (fullMaterialParams !== undefined && fullMaterialParams.length > MATERIAL_UBO_FLOATS) {
    const avail = Math.min(floatCount, fullMaterialParams.length - MATERIAL_UBO_FLOATS);
    out.set(fullMaterialParams.subarray(MATERIAL_UBO_FLOATS, MATERIAL_UBO_FLOATS + avail), 0);
  }
  return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
}

export function bindFallbackCustomSurfaceResources(
  frame: KernelStandardPipelineFrame,
  res: KernelGraphFrameResources,
  builder: ReturnType<KernelGraphFrameResources['beginBindingSet']>,
  draw: KernelUniformFallbackDraw,
): void {
  const spec = draw.customSurface;
  if (spec === undefined) return;
  const slice = res.writeUniform(packCustomSurfaceUniformBytes(spec, draw.customParams));
  builder.bindUniformSlice(CUSTOM_PARAMS_BINDING, slice.offset, slice.length);
  const customTextures = spec.customTextures ?? [];
  if (customTextures.length === 0) return;
  const whiteTex = frame.defaultWhiteTexture;
  const defaultSmp: SamplerId = draw.samplerId ?? frame.defaultMaterialSampler;
  const texIds = draw.customBindingTexIds;
  for (let i = 0; i < customTextures.length; i++) {
    const tex = customTextures[i];
    if (tex === undefined) continue;
    const texBinding = CUSTOM_TEXTURE_BINDING_BASE + i * 2;
    const smpBinding = texBinding + 1;
    const texId: TextureId =
      texIds?.[i] ??
      (tex.cubeView === true ? (frame.envCubeTextureId ?? frame.defaultEnvCubeTexture) : whiteTex);
    if (tex.cubeView === true) {
      builder.bindTextureView(texBinding, texId, { dimension: 'cube' });
    } else if (tex.wgslType === 'texture_2d_array<f32>') {
      // A single-layer palette still requires an array view for textureSample(..., layer).
      builder.bindTextureView(texBinding, texId, { dimension: '2d-array' });
    } else {
      builder.bindTexture(texBinding, texId);
    }
    builder.bindSampler(smpBinding, defaultSmp);
  }
}

function resolveFallbackDepthState(draw: KernelUniformFallbackDraw) {
  return {
    format: 'depth32float' as const,
    depthWriteEnabled: draw.depthWrite ?? !draw.transparent,
    depthCompare:
      draw.depthTest === false
        ? ('always' as const)
        : (draw.depthCompare ?? ('greater-equal' as const)),
    depthBias: draw.depthBias ?? 0,
    depthBiasSlopeScale: draw.depthBiasSlopeScale ?? 0,
    depthBiasClamp: draw.depthBiasClamp ?? 0,
  };
}

export function getOrRegisterFallbackBiasedOrCustomShader(
  cache: Map<string, ShaderProgramId>,
  host: FallbackShaderHostLike,
  draw: KernelUniformFallbackDraw,
  featureFlags: number = UNIFORM_PBR_FLAGS_ALL,
  routeB = false,
  filter?: number,
): ShaderProgramId {
  const skinned = draw.skinned === true;
  const spec = draw.customSurface;
  const flags = resolveEffectiveCustomSurfaceVariantFlags(spec, featureFlags);
  const depth = resolveFallbackDepthState(draw);
  const useRouteB = routeB && !draw.transparent;
  if (spec === undefined) {
    const kind = useRouteB
      ? skinned
        ? 'forward-screen-skinned'
        : 'forward-screen'
      : skinned
        ? 'opaque-skinned'
        : 'opaque';
    return host.resources
      .getStandardParent(standardForwardTextureMask(draw))
      .uniformProgram(
        kind,
        flags,
        depth,
        filter,
        draw.uniformStandardOnly,
        draw.flatShading,
        usesDefaultUniformOpaqueInputs(draw),
        draw,
      );
  }
  // Custom samplers share the fragment-stage limit with the core PBR slots.
  // Two draws of the same surface can supply different material maps.
  const textureMask = standardForwardTextureMask(draw);
  const stream = draw.uniformUvStream;
  // Two meshes can use the same UV subset but pack it at different offsets.
  const uvLayout = stream
    ? `${stream.arrayStride}/${stream.attributes.map((a) => `${a.shaderLocation}@${a.offset}`).join(',')}`
    : '';
  const singleWeightVertices = usesSingleWeightVertices(draw);
  const key = `fallback-cs:${singleWeightVertices ? 'sw52:' : ''}${spec.key}:${uvLayout}:${textureMask}:${Number(useRouteB)}:${Number(skinned)}:${flags}:${host.hdrFormat}:${Number(depth.depthWriteEnabled)}:${depth.depthCompare}:${depth.depthBias}:${depth.depthBiasSlopeScale}:${depth.depthBiasClamp}`;
  const existing = cache.get(key);
  if (existing !== undefined) return existing;
  const baseLayout = uniformVertexLayout(skinned, singleWeightVertices);
  const res = host.assets.registerShaderProgram({
    code: buildKernelUniformCustomSurfaceWgsl({
      singleWeightVertices,
      spec,
      skinned,
      ltcManualBilinear: !host.float16Filterable,
      featureFlags: flags,
      routeB: useRouteB,
      textureMask,
    }),
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: useRouteB ? 'fs_forward_screen' : 'fs_opaque',
    layoutFamilyId: 0,
    bindGroupLayouts: buildUniformCustomSurfaceBindGroupLayouts(
      skinned ? 'skinned' : 'standard',
      host.float16Filterable,
      flags,
      spec,
      textureMask,
    ),
    vertexBufferLayouts: stream
      ? [...baseLayout, { arrayStride: stream.arrayStride, attributes: [...stream.attributes] }]
      : baseLayout,
    colorFormats: [host.hdrFormat],
    depthStencil: depth,
    label: `standard.${key}`,
  });
  if (!res.ok || res.value === undefined) return 0 as ShaderProgramId;
  cache.set(key, res.value);
  return res.value;
}
