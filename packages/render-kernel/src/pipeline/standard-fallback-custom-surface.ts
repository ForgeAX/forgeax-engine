// WebGL2 / Uniform-fallback (@group(0), layoutFamilyId: 0) custom Standard Surface & biased-PBR shader synthesis.
// Compiles portable cooked custom Standard Surface hooks (evaluate_surface, deform_vertex, finish_surface)
// onto the WebGL2 uniform-only PBR pipeline with zero storage buffers and <= 16 per-stage sampled textures.

import type { KernelAssetApi, KernelBindGroupLayoutEntry } from '../contract.js';
import type { KernelGraphFrameResources } from '../graph/types.js';
import type { SamplerId, ShaderProgramId, TextureId } from '../handles.js';
import {
  buildKernelUniformPbrWgsl,
  KERNEL_VERTEX_LAYOUT_SKINNED,
  KERNEL_VERTEX_LAYOUT_STANDARD,
} from './shaders.js';
import {
  UNIFORM_PBR_FLAG_INLINE_SSR,
  UNIFORM_PBR_FLAG_PLANAR_REFLECTION,
  UNIFORM_PBR_FLAG_RECT_AREA_LTC,
  UNIFORM_PBR_FLAGS_ALL,
} from './shared-shaders.js';
import { MATERIAL_UBO_FLOATS } from './standard-renderer-helpers.js';
import { buildUniformPbrBindGroupLayouts } from './standard-renderer-resources.js';
import type {
  KernelStandardPipelineFrame,
  KernelUniformFallbackDraw,
  KernelUniformFallbackSurfaceSpec,
} from './types.js';

const STAGE_FRAGMENT = 2;
const STAGE_VERTEX_FRAGMENT = 3;
const CUSTOM_PARAMS_BINDING = 16;
const CUSTOM_TEXTURE_BINDING_BASE = 30;
const BASE_SAMPLED_TEXTURES = 11;
const WEBGL2_MAX_SAMPLED_TEXTURES = 16;

export interface FallbackShaderHostLike {
  readonly hdrFormat: GPUTextureFormat;
  readonly float16Filterable: boolean;
  readonly assets: Pick<KernelAssetApi, 'registerShaderProgram'>;
}

function countOptionalFlagTextures(flags: number): number {
  let count = 0;
  if ((flags & UNIFORM_PBR_FLAG_INLINE_SSR) !== 0) count += 2;
  if ((flags & UNIFORM_PBR_FLAG_PLANAR_REFLECTION) !== 0) count += 1;
  if ((flags & UNIFORM_PBR_FLAG_RECT_AREA_LTC) !== 0) count += 2;
  return count;
}

/** Clamps optional SSR/Planar/LTC feature flags so base + optional + custom textures never exceed 16. */
export function resolveEffectiveCustomSurfaceVariantFlags(
  spec: KernelUniformFallbackSurfaceSpec | undefined,
  variantFlags: number,
): number {
  let flags = variantFlags & UNIFORM_PBR_FLAGS_ALL;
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
): readonly (readonly KernelBindGroupLayoutEntry[])[] {
  const base = buildUniformPbrBindGroupLayouts(mode, float16Filterable, featureFlags)[0] ?? [];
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
          ...(tex.cubeView === true ? { viewDimension: 'cube' as const } : {}),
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
  let out = wgsl;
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
    const vsTarget = `  let wp = model_mat * vec4<f32>(pos, 1.0);
  var o: VsOut;
  o.pos = u_scene.view_proj * wp;
  o.world_pos = wp.xyz;
  o.local_pos = pos;
  let c0 = model_mat[0].xyz;
  let c1 = model_mat[1].xyz;
  let c2 = model_mat[2].xyz;
  let det_sign = select(1.0, -1.0, dot(c0, cross(c1, c2)) < 0.0);
  let wn = (cross(c1, c2) * normal.x + cross(c2, c0) * normal.y + cross(c0, c1) * normal.z) * det_sign;
  let n_len = length(wn);
  o.world_n = select(vec3<f32>(0.0, 0.0, 0.0), wn / n_len, n_len > 1e-6);
  o.uv = uv;`;
    const deformBlock = spec.vsDeformWgsl ?? '';
    const extraBlock =
      spec.vsExtraVaryingsWgsl === undefined
        ? ''
        : `\n${spec.vsExtraVaryingsWgsl.replace(/\bout\./g, 'o.')}`;
    const vsReplacement = `  var local_pos = pos;
  var local_n = normal;
${deformBlock}
  let wp = model_mat * vec4<f32>(local_pos, 1.0);
  var o: VsOut;
  o.pos = u_scene.view_proj * wp;
  o.world_pos = wp.xyz;
  o.local_pos = local_pos;
  let c0 = model_mat[0].xyz;
  let c1 = model_mat[1].xyz;
  let c2 = model_mat[2].xyz;
  let det_sign = select(1.0, -1.0, dot(c0, cross(c1, c2)) < 0.0);
  let wn = (cross(c1, c2) * local_n.x + cross(c2, c0) * local_n.y + cross(c0, c1) * local_n.z) * det_sign;
  let n_len = length(wn);
  o.world_n = select(vec3<f32>(0.0, 0.0, 0.0), wn / n_len, n_len > 1e-6);
  o.uv = uv;${extraBlock}`;
    out = out.replace(vsTarget, vsReplacement);
  }
  return out;
}

export function buildKernelUniformCustomSurfaceWgsl(options: {
  readonly spec: KernelUniformFallbackSurfaceSpec;
  readonly skinned: boolean;
  readonly ltcManualBilinear: boolean;
  readonly featureFlags: number;
  readonly routeB: boolean;
}): string {
  const { spec, skinned, ltcManualBilinear, featureFlags, routeB } = options;
  const vec4Count = Math.max(1, spec.extraVec4Count);
  const baseWgsl = buildKernelUniformPbrWgsl({
    skinned,
    ltcManualBilinear,
    featureFlags,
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
      '  let alpha = clamp(eff_tex_a * u_draw.albedo.a * v_col.a, 0.0, 1.0);',
      '  var alpha = clamp(eff_tex_a * u_draw.albedo.a * v_col.a, 0.0, 1.0);\n  var alpha_cutoff = u_draw.pbr_params.z;',
    )
    .replace(
      '  if ((mat_flags & 2u) != 0u && alpha <= u_draw.pbr_params.z) {\n    discard;\n  }\n  if ((mat_flags & 256u) != 0u && alpha < _fb_ah_t) {\n    discard;\n  }',
      '',
    )
    .replace(
      '  let metallic = clamp(u_draw.pbr_params.y * mr_tex.b, 0.0, 1.0);',
      '  var metallic = clamp(u_draw.pbr_params.y * mr_tex.b, 0.0, 1.0);',
    );

  const discardTail = `  if (((mat_flags & 2u) != 0u || alpha_cutoff > 0.0) && alpha <= alpha_cutoff) {
    discard;
  }
  if ((mat_flags & 256u) != 0u && alpha < _fb_ah_t) {
    discard;
  }`;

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
    } else {
      builder.bindTexture(texBinding, texId);
    }
    builder.bindSampler(smpBinding, defaultSmp);
  }
}

function buildFallbackBiasedOrCustomProgramSpec(
  spec: KernelUniformFallbackSurfaceSpec | undefined,
  skinned: boolean,
  float16Filterable: boolean,
  flags: number,
  useRouteB: boolean,
) {
  const mode = skinned ? ('skinned' as const) : ('standard' as const);
  if (spec === undefined) {
    return {
      code: buildKernelUniformPbrWgsl({
        skinned,
        ltcManualBilinear: !float16Filterable,
        featureFlags: flags,
      }),
      bindGroupLayouts: buildUniformPbrBindGroupLayouts(mode, float16Filterable, flags),
    };
  }
  return {
    code: buildKernelUniformCustomSurfaceWgsl({
      spec,
      skinned,
      ltcManualBilinear: !float16Filterable,
      featureFlags: flags,
      routeB: useRouteB,
    }),
    bindGroupLayouts: buildUniformCustomSurfaceBindGroupLayouts(
      mode,
      float16Filterable,
      flags,
      spec,
    ),
  };
}

function resolveFallbackDepthState(draw: KernelUniformFallbackDraw) {
  return {
    depthWrite: draw.depthWrite ?? !draw.transparent,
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
): ShaderProgramId {
  const skinned = draw.skinned === true;
  const spec = draw.customSurface;
  const flags = resolveEffectiveCustomSurfaceVariantFlags(spec, featureFlags);
  const depth = resolveFallbackDepthState(draw);
  const useRouteB = routeB && !draw.transparent;
  const prefix =
    spec === undefined ? 'fallback-bias' : `fallback-cs:${spec.key}:${Number(useRouteB)}`;
  const key = `${prefix}:${Number(skinned)}:${flags}:${host.hdrFormat}:${Number(depth.depthWrite)}:${depth.depthCompare}:${depth.depthBias}:${depth.depthBiasSlopeScale}:${depth.depthBiasClamp}`;
  const existing = cache.get(key);
  if (existing !== undefined) return existing;

  const built = buildFallbackBiasedOrCustomProgramSpec(
    spec,
    skinned,
    host.float16Filterable,
    flags,
    useRouteB,
  );
  const res = host.assets.registerShaderProgram({
    code: built.code,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: useRouteB ? 'fs_route_b' : 'fs_opaque',
    layoutFamilyId: 0,
    bindGroupLayouts: built.bindGroupLayouts,
    vertexBufferLayouts: skinned ? KERNEL_VERTEX_LAYOUT_SKINNED : KERNEL_VERTEX_LAYOUT_STANDARD,
    colorFormats: [host.hdrFormat],
    depthStencil: {
      format: 'depth32float',
      depthWriteEnabled: depth.depthWrite,
      depthCompare: depth.depthCompare,
      depthBias: depth.depthBias,
      depthBiasSlopeScale: depth.depthBiasSlopeScale,
      depthBiasClamp: depth.depthBiasClamp,
    },
    label: `standard.${key}`,
  });
  if (!res.ok || res.value === undefined) return 0 as ShaderProgramId;
  cache.set(key, res.value);
  return res.value;
}
