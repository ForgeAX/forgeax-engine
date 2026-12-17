// Multi-UV secondary attribute routing (aoMap / lightMap on uv1..uv3) and custom
// shader/binding builders for ThreeDirectAssetCache.

import {
  type BufferId,
  buildKernel4BglCustomSurfaceWgsl,
  type KernelCustomMaterialLayoutEntry,
  type KernelStandardMaterialCustomBinding,
} from '@forgeax/engine-render-kernel';
import type { BufferGeometry, Texture } from 'three/src/Three.Core.js';

import type {
  ExtractedMaterialProps,
  MaterialTextures,
  ThreeMaterialLike,
} from './direct-material-packing';
import type { DirectCustomAttrBinding } from './direct-node-surface';
import { packTextureUvTransform } from './direct-texture-packing';

export const MAT_MULTI_UV_AO_CUSTOM_LAYOUT: readonly KernelCustomMaterialLayoutEntry[] = [
  { binding: 1, kind: 'texture-2d', visibility: 'fragment' },
  { binding: 2, kind: 'sampler-filtering', visibility: 'fragment' },
  { binding: 3, kind: 'texture-2d', visibility: 'fragment' },
  { binding: 4, kind: 'texture-2d', visibility: 'fragment' },
  { binding: 5, kind: 'texture-2d', visibility: 'fragment' },
  { binding: 6, kind: 'texture-2d', visibility: 'fragment' },
  { binding: 7, kind: 'read-only-storage-buffer', visibility: 'vertex' },
];

export const MAT_LIGHTMAP_CUSTOM_LAYOUT: readonly KernelCustomMaterialLayoutEntry[] = [
  { binding: 1, kind: 'texture-2d', visibility: 'fragment' },
  { binding: 2, kind: 'sampler-filtering', visibility: 'fragment' },
  { binding: 3, kind: 'texture-2d', visibility: 'fragment' },
  { binding: 4, kind: 'texture-2d', visibility: 'fragment' },
  { binding: 5, kind: 'texture-2d', visibility: 'fragment' },
  { binding: 6, kind: 'texture-2d', visibility: 'fragment' },
  { binding: 7, kind: 'texture-2d', visibility: 'fragment' },
  { binding: 8, kind: 'sampler-filtering', visibility: 'fragment' },
];

export const MAT_LIGHTMAP_SEC_UV_CUSTOM_LAYOUT: readonly KernelCustomMaterialLayoutEntry[] = [
  ...MAT_LIGHTMAP_CUSTOM_LAYOUT,
  { binding: 9, kind: 'read-only-storage-buffer', visibility: 'vertex' },
];

export const MULTI_UV_AO_BINDINGS: Record<string, DirectCustomAttrBinding> = {
  uv1: { group1Binding: 7, slots: [{ name: 'uv1', wgslType: 'vec2<f32>' }] },
  uv2: { group1Binding: 7, slots: [{ name: 'uv2', wgslType: 'vec2<f32>' }] },
  uv3: { group1Binding: 7, slots: [{ name: 'uv3', wgslType: 'vec2<f32>' }] },
};

export const MULTI_UV_LM_BINDINGS: Record<string, DirectCustomAttrBinding> = {
  uv1: { group1Binding: 9, slots: [{ name: 'uv1', wgslType: 'vec2<f32>' }] },
  uv2: { group1Binding: 9, slots: [{ name: 'uv2', wgslType: 'vec2<f32>' }] },
  uv3: { group1Binding: 9, slots: [{ name: 'uv3', wgslType: 'vec2<f32>' }] },
};

export const EXTRA_TANGENT_BINDING: DirectCustomAttrBinding = {
  group1Binding: 7,
  slots: [{ name: 'tangent', wgslType: 'vec4<f32>' }],
};

export function needsExtraTangentBinding(m: ThreeMaterialLike, geometry?: BufferGeometry): boolean {
  if (geometry === undefined || m.normalMap == null) return false;
  return (
    geometry.getAttribute('color') !== undefined && geometry.getAttribute('tangent') !== undefined
  );
}

const tmpUvCheck = new Float32Array(6);

export function hasDistinctTextureUvTransform(
  tex: Texture | null | undefined,
  primaryUvTransform: readonly number[],
): boolean {
  if (tex == null) return false;
  packTextureUvTransform(tex, tmpUvCheck, 0);
  for (let i = 0; i < 6; i++) {
    if (Math.abs((tmpUvCheck[i] as number) - (primaryUvTransform[i] as number)) > 1e-5) {
      return true;
    }
  }
  return false;
}

export function resolveMeshPrimaryUvChannel(m: ThreeMaterialLike): number {
  const readCh = (t: Texture | null | undefined): number | undefined =>
    t != null ? (t as { readonly channel?: number }).channel : undefined;
  const ch =
    readCh(m.map) ??
    readCh(m.alphaMap) ??
    readCh(m.normalMap) ??
    readCh(m.roughnessMap) ??
    readCh(m.metalnessMap) ??
    readCh(m.emissiveMap) ??
    readCh(m.aoMap) ??
    0;
  return Number.isInteger(ch) && ch >= 0 && ch <= 3 ? ch : 0;
}

export function resolveTextureSecUvAttr(
  tex: Texture | null | undefined,
  primaryCh: number,
  geometry?: BufferGeometry,
): string | undefined {
  if (tex == null || geometry === undefined) return undefined;
  const ch = (tex as { readonly channel?: number }).channel ?? 0;
  if (ch <= 0 || ch > 3 || ch === primaryCh) return undefined;
  const attrName = `uv${ch}`;
  return geometry.getAttribute(attrName) !== undefined ? attrName : undefined;
}

export function resolveMultiUvSecondaryAttrName(
  m: ThreeMaterialLike,
  geometry?: BufferGeometry,
): string | undefined {
  if (geometry === undefined) return undefined;
  const primaryCh = resolveMeshPrimaryUvChannel(m);
  return (
    resolveTextureSecUvAttr(m.aoMap, primaryCh, geometry) ??
    resolveTextureSecUvAttr(m.lightMap, primaryCh, geometry) ??
    resolveTextureSecUvAttr(m.roughnessMap, primaryCh, geometry) ??
    resolveTextureSecUvAttr(m.metalnessMap, primaryCh, geometry)
  );
}

export function pipelineStateShaderSuffix(props: ExtractedMaterialProps): string {
  if (
    props.blendState === undefined &&
    !props.alphaToCoverage &&
    props.colorWrite &&
    props.depthStencil === undefined
  ) {
    return '';
  }
  return `|p:${props.blendKey}:${props.alphaToCoverage ? 'a2c' : 'no'}:${props.colorWrite ? 'cw' : 'ncw'}:${props.stencilKey}`;
}

export function buildMultiUvMapShaderKey(
  secAttrName: string | undefined,
  useSecAo: boolean,
  hasLightMap: boolean,
  useSecLightMap: boolean,
  skinned: boolean,
  props: ExtractedMaterialProps,
  useSecMr = false,
  useExtraTangent = false,
  useCustomAoUv0 = false,
): string {
  const pipeSuffix = pipelineStateShaderSuffix(props);
  const lmTag = hasLightMap ? (useSecLightMap ? 'lmS' : 'lm0') : 'no';
  const mrTag = useSecMr ? ':mrS' : '';
  const tanTag = useExtraTangent ? ':tanS' : '';
  const ao0Tag = useCustomAoUv0 ? ':ao0' : '';
  return `three-mat-muv:${secAttrName ?? 'uv0'}:${useSecAo ? 'ao' : 'no'}:${lmTag}${mrTag}${tanTag}${ao0Tag}:${skinned ? 's' : 'r'}${pipeSuffix}`;
}

function buildLightMapIndirectWgsl(useSecLightMap: boolean): string {
  const lmUvExpr = useSecLightMap ? 'in.sec_uv' : 'in.uv';
  return `    let lm_uv_base = ${lmUvExpr};
    let lm_uv_xform = vec2<f32>(
      u_mat.extra[2].x * lm_uv_base.x + u_mat.extra[2].z * lm_uv_base.y + u_mat.extra[3].x,
      u_mat.extra[2].y * lm_uv_base.x + u_mat.extra[2].w * lm_uv_base.y + u_mat.extra[3].y,
    );
    let lm_irr = textureSample(t_lightmap, s_lightmap, lm_uv_xform).rgb * max(u_mat.extra[3].z, 0.0);
    // UE 5.8.1 BasePassPixelShader.usf + Three.js PhysicalLightingModel.indirectDiffuse:
    // irradiance * (diffuseColor / PI) * (1 - F_dielectric) * ao
    let lm_dfg = env_approximate_dfg(roughness, ndotv);
    let lm_ems = clamp(1.0 - lm_dfg.x - lm_dfg.y, 0.0, 1.0);
    let lm_sd = f0_dielectric * lm_dfg.x + vec3<f32>(lm_dfg.y * spec_f90);
    let lm_favg = f0_dielectric + (vec3<f32>(1.0) - f0_dielectric) * (1.0 / 21.0);
    let lm_md = lm_sd * lm_favg * lm_ems / max(vec3<f32>(1.0) - lm_ems * lm_favg, vec3<f32>(1e-6));
    let lm_kd = max(vec3<f32>(1.0) - lm_sd - lm_md, vec3<f32>(0.0)) * (1.0 - metallic) * 0.31830988618;
    indirect_diffuse = indirect_diffuse + base_diff * lm_kd * lm_irr * ao;`;
}

const MULTI_UV_SEC_AO_SURFACE_WGSL = `  let ao_uv_xform = vec2<f32>(
    u_mat.extra[0].x * in.sec_uv.x + u_mat.extra[0].z * in.sec_uv.y + u_mat.extra[1].x,
    u_mat.extra[0].y * in.sec_uv.x + u_mat.extra[0].w * in.sec_uv.y + u_mat.extra[1].y,
  );
  let ao_uv_tex = textureSample(t_occlusion, s_albedo, ao_uv_xform).r;
  ao = mix(1.0, ao_uv_tex, clamp(u_mat.emissive_occ.w, 0.0, 1.0));`;

const MULTI_UV_SEC_MR_SURFACE_WGSL = `  let mr_uv_xform = vec2<f32>(
    u_mat.extra[4].x * in.sec_uv.x + u_mat.extra[4].z * in.sec_uv.y + u_mat.extra[5].x,
    u_mat.extra[4].y * in.sec_uv.x + u_mat.extra[4].w * in.sec_uv.y + u_mat.extra[5].y,
  );
  let mr_sec_tex = textureSample(t_metallic_roughness, s_albedo, mr_uv_xform);
  roughness = clamp(min(max(u_mat.pbr_params.x * mr_sec_tex.g, 0.045) + normal_spread, 1.0), 0.045, 1.0);
  metallic = clamp(u_mat.pbr_params.y * mr_sec_tex.b, 0.0, 1.0);`;

const MULTI_UV_AO0_SURFACE_WGSL = `  let ao_uv_xform = vec2<f32>(
    u_mat.extra[0].x * in.uv.x + u_mat.extra[0].z * in.uv.y + u_mat.extra[1].x,
    u_mat.extra[0].y * in.uv.x + u_mat.extra[0].w * in.uv.y + u_mat.extra[1].y,
  );
  let ao_uv_tex = textureSample(t_occlusion, s_albedo, ao_uv_xform).r;
  ao = mix(1.0, ao_uv_tex, clamp(u_mat.emissive_occ.w, 0.0, 1.0));`;

export function buildMultiUvMapShaderSpec(
  hasSec: boolean,
  useSecAo: boolean,
  hasLightMap: boolean,
  useSecLightMap: boolean,
  skinned: boolean,
  useSecMr = false,
  useExtraTangent = false,
  useCustomAoUv0 = false,
): {
  readonly wgsl: string;
  readonly customMaterialLayout: readonly KernelCustomMaterialLayoutEntry[];
} {
  const extraBindings: string[] = [];
  const customMaterialLayout: KernelCustomMaterialLayoutEntry[] = [
    { binding: 1, kind: 'texture-2d', visibility: 'fragment' },
    { binding: 2, kind: 'sampler-filtering', visibility: 'fragment' },
    { binding: 3, kind: 'texture-2d', visibility: 'fragment' },
    { binding: 4, kind: 'texture-2d', visibility: 'fragment' },
    { binding: 5, kind: 'texture-2d', visibility: 'fragment' },
    { binding: 6, kind: 'texture-2d', visibility: 'fragment' },
  ];
  let nextBinding = 7;
  if (hasLightMap) {
    extraBindings.push(`@group(1) @binding(${nextBinding}) var t_lightmap: texture_2d<f32>;`);
    customMaterialLayout.push({
      binding: nextBinding++,
      kind: 'texture-2d',
      visibility: 'fragment',
    });
    extraBindings.push(`@group(1) @binding(${nextBinding}) var s_lightmap: sampler;`);
    customMaterialLayout.push({
      binding: nextBinding++,
      kind: 'sampler-filtering',
      visibility: 'fragment',
    });
  }
  if (hasSec) {
    extraBindings.push(
      `@group(1) @binding(${nextBinding}) var<storage, read> s_sec_uv: array<vec4<f32>>;`,
    );
    customMaterialLayout.push({
      binding: nextBinding++,
      kind: 'read-only-storage-buffer',
      visibility: 'vertex',
    });
  }
  if (useExtraTangent) {
    extraBindings.push(
      `@group(1) @binding(${nextBinding}) var<storage, read> s_extra_tan: array<vec4<f32>>;`,
    );
    customMaterialLayout.push({
      binding: nextBinding++,
      kind: 'read-only-storage-buffer',
      visibility: 'vertex',
    });
  }
  const fsIndirectLightingWgsl = hasLightMap
    ? buildLightMapIndirectWgsl(useSecLightMap)
    : undefined;
  const surfaceParts: string[] = [];
  if (useSecAo) surfaceParts.push(MULTI_UV_SEC_AO_SURFACE_WGSL);
  else if (useCustomAoUv0) surfaceParts.push(MULTI_UV_AO0_SURFACE_WGSL);
  if (useSecMr) surfaceParts.push(MULTI_UV_SEC_MR_SURFACE_WGSL);
  const vsAssigns: string[] = [];
  if (hasSec) {
    vsAssigns.push(
      '  out.sec_uv = s_sec_uv[min(vertex_idx, max(arrayLength(&s_sec_uv), 1u) - 1u)].xy;',
    );
  }
  if (useExtraTangent) {
    const transform = skinned ? 'skin_mat' : 'obj.world';
    vsAssigns.push(`  let _et = s_extra_tan[min(vertex_idx, max(arrayLength(&s_extra_tan), 1u) - 1u)];
  if (abs(_et.w) > 0.5) {
    let _ewt = (${transform} * vec4<f32>(_et.xyz, 0.0)).xyz;
    let _et_len = length(_ewt);
    let _et_norm = select(vec3<f32>(1.0, 0.0, 0.0), _ewt / _et_len, _et_len > 1e-6);
    out.world_t = vec4<f32>(_et_norm, _et.w * det_sign);
    out.world_b = cross(out.world_n, _et_norm) * (_et.w * det_sign);
  }`);
  }
  const needsVertexIdx = hasSec || useExtraTangent;
  const extraVec4Count = useSecMr ? 6 : hasLightMap ? 4 : useSecAo || useCustomAoUv0 ? 2 : 0;
  const wgsl = buildKernel4BglCustomSurfaceWgsl({
    skinned,
    extraVec4Count,
    ...(needsVertexIdx ? { passVertexIndex: true } : {}),
    extraGroup1BindingsWgsl: extraBindings.join('\n'),
    ...(hasSec ? { extraVaryings: [{ name: 'sec_uv', type: 'vec2<f32>' }] } : {}),
    ...(vsAssigns.length > 0 ? { vsExtraVaryingsWgsl: vsAssigns.join('\n') } : {}),
    fsSurfaceWgsl: surfaceParts.join('\n'),
    ...(fsIndirectLightingWgsl === undefined ? {} : { fsIndirectLightingWgsl }),
  });
  return { wgsl, customMaterialLayout };
}

export function packMultiUvMapExtraParams(
  m: ThreeMaterialLike,
  useSecAo: boolean,
  hasLightMap: boolean,
  lmTex: Texture | undefined,
  useSecMr = false,
  useCustomAoUv0 = false,
): { readonly extraParams: Float32Array; readonly lightMapIntensity: number } {
  const count = useSecMr ? 24 : hasLightMap ? 16 : useSecAo || useCustomAoUv0 ? 8 : 0;
  const extraParams = new Float32Array(count);
  if (useSecAo || useCustomAoUv0) {
    packTextureUvTransform(m.aoMap, extraParams, 0);
  }
  const lightMapIntensity = m.lightMapIntensity ?? 1.0;
  if (hasLightMap && lmTex !== undefined) {
    packTextureUvTransform(lmTex, extraParams, 8);
    extraParams[14] = Number.isFinite(lightMapIntensity) ? Math.max(0, lightMapIntensity) : 1.0;
  }
  if (useSecMr) {
    packTextureUvTransform(m.roughnessMap ?? m.metalnessMap, extraParams, 16);
  }
  return { extraParams, lightMapIntensity };
}

export function buildMultiUvMapCustomBindings(
  effectiveTextures: MaterialTextures,
  samplerKey: string | undefined,
  lmTextureKey: string | undefined,
  lmSamplerKey: string | undefined,
  secBufferId: BufferId | undefined,
  tanBufferId?: BufferId | undefined,
): KernelStandardMaterialCustomBinding[] {
  const hasLightMap = lmTextureKey !== undefined;
  const customBindings: KernelStandardMaterialCustomBinding[] = [
    { binding: 1, kind: 'texture', textureKey: effectiveTextures.mapTex?.key },
    { binding: 2, kind: 'sampler', samplerKey },
    { binding: 3, kind: 'texture', textureKey: effectiveTextures.normTex?.key },
    { binding: 4, kind: 'texture', textureKey: effectiveTextures.mrTex?.key },
    { binding: 5, kind: 'texture', textureKey: effectiveTextures.emTex?.key },
    { binding: 6, kind: 'texture', textureKey: effectiveTextures.aoTex?.key },
  ];
  let nextBinding = 7;
  if (hasLightMap) {
    customBindings.push({ binding: nextBinding++, kind: 'texture', textureKey: lmTextureKey });
    customBindings.push({
      binding: nextBinding++,
      kind: 'sampler',
      samplerKey: lmSamplerKey ?? samplerKey,
    });
  }
  if (secBufferId !== undefined) {
    customBindings.push({
      binding: nextBinding++,
      kind: 'buffer',
      bufferId: secBufferId,
    });
  }
  if (tanBufferId !== undefined) {
    customBindings.push({
      binding: nextBinding++,
      kind: 'buffer',
      bufferId: tanBufferId,
    });
  }
  return customBindings;
}

export const MAT_ENV_CUSTOM_LAYOUT: readonly KernelCustomMaterialLayoutEntry[] = [
  { binding: 1, kind: 'texture-2d', visibility: 'fragment' },
  { binding: 2, kind: 'sampler-filtering', visibility: 'fragment' },
  { binding: 3, kind: 'texture-2d', visibility: 'fragment' },
  { binding: 4, kind: 'texture-2d', visibility: 'fragment' },
  { binding: 5, kind: 'texture-2d', visibility: 'fragment' },
  { binding: 6, kind: 'texture-2d', visibility: 'fragment' },
  { binding: 7, kind: 'texture-cube', visibility: 'fragment' },
];

export const MAT_SPEC_INTENSITY_CUSTOM_LAYOUT: readonly KernelCustomMaterialLayoutEntry[] = [
  { binding: 1, kind: 'texture-2d', visibility: 'fragment' },
  { binding: 2, kind: 'sampler-filtering', visibility: 'fragment' },
  { binding: 3, kind: 'texture-2d', visibility: 'fragment' },
  { binding: 4, kind: 'texture-2d', visibility: 'fragment' },
  { binding: 5, kind: 'texture-2d', visibility: 'fragment' },
  { binding: 6, kind: 'texture-2d', visibility: 'fragment' },
  { binding: 7, kind: 'texture-2d', visibility: 'fragment' },
];

export const MAT_ENV_AND_SPEC_CUSTOM_LAYOUT: readonly KernelCustomMaterialLayoutEntry[] = [
  ...MAT_ENV_CUSTOM_LAYOUT,
  { binding: 8, kind: 'texture-2d', visibility: 'fragment' },
];

export const MAT_ALPHA_CUSTOM_LAYOUT: readonly KernelCustomMaterialLayoutEntry[] = [
  { binding: 1, kind: 'texture-2d', visibility: 'fragment' },
  { binding: 2, kind: 'sampler-filtering', visibility: 'fragment' },
  { binding: 3, kind: 'texture-2d', visibility: 'fragment' },
  { binding: 4, kind: 'texture-2d', visibility: 'fragment' },
  { binding: 5, kind: 'texture-2d', visibility: 'fragment' },
  { binding: 6, kind: 'texture-2d', visibility: 'fragment' },
  { binding: 7, kind: 'texture-2d', visibility: 'fragment' },
  { binding: 8, kind: 'sampler-filtering', visibility: 'fragment' },
];

export const MAT_MATCAP_ALPHA_CUSTOM_LAYOUT: readonly KernelCustomMaterialLayoutEntry[] = [
  ...MAT_ALPHA_CUSTOM_LAYOUT,
  { binding: 9, kind: 'texture-2d', visibility: 'fragment' },
  { binding: 10, kind: 'sampler-filtering', visibility: 'fragment' },
];

export const MATCAP_DEFAULT_SURFACE_WGSL = `  let mc_view_pos = (u_view.view_mat * vec4<f32>(in.world_pos, 1.0)).xyz;
  let mc_view_dir = normalize(-mc_view_pos);
  let mc_x = normalize(vec3<f32>(mc_view_dir.z, 0.0, -mc_view_dir.x));
  let mc_y = cross(mc_view_dir, mc_x);
  let mc_vn = normalize((u_view.view_mat * vec4<f32>(n, 0.0)).xyz);
  let mc_uv_raw = vec2<f32>(dot(mc_x, mc_vn), dot(mc_y, mc_vn)) * 0.495 + vec2<f32>(0.5, 0.5);
  base = base * vec3<f32>(mix(0.2, 0.8, mc_uv_raw.y));`;

export const MATCAP_TEX_SURFACE_WGSL = `  let mc_view_pos = (u_view.view_mat * vec4<f32>(in.world_pos, 1.0)).xyz;
  let mc_view_dir = normalize(-mc_view_pos);
  let mc_x = normalize(vec3<f32>(mc_view_dir.z, 0.0, -mc_view_dir.x));
  let mc_y = cross(mc_view_dir, mc_x);
  let mc_vn = normalize((u_view.view_mat * vec4<f32>(n, 0.0)).xyz);
  let mc_uv = vec2<f32>(dot(mc_x, mc_vn), dot(mc_y, mc_vn)) * 0.495 + vec2<f32>(0.5, 0.5);
  base = base * textureSample(t_matcap, s_matcap, mc_uv).rgb;`;

export const ALPHA_MAP_SURFACE_WGSL = `  let am_uv = vec2<f32>(
    u_mat.extra[0].y * in.uv.x + u_mat.extra[0].w * in.uv.y + u_mat.extra[1].y,
    u_mat.extra[0].z * in.uv.x + u_mat.extra[1].x * in.uv.y + u_mat.extra[1].z,
  );
  alpha = clamp(alpha * textureSample(t_alpha_map, s_alpha_map, am_uv).r, 0.0, 1.0);`;

export const UNBIASED_SHADOW_DEPTH_STENCIL = {
  format: 'depth32float' as const,
  depthWriteEnabled: true,
  depthCompare: 'greater-equal' as const,
  depthBias: 0,
  depthBiasSlopeScale: 0,
  depthBiasClamp: 0,
};

export function buildStandardShadowCullWgsl(skinned = false): string {
  const skinBinding = skinned
    ? '\n@group(2) @binding(4) var<storage, read> s_skin_joints: array<mat4x4<f32>>;'
    : '';
  const skinInputs = skinned
    ? '\n  @location(4) joints: vec4<f32>,\n  @location(5) weights: vec4<f32>,'
    : '';
  const skinMatrix = skinned
    ? `
  let slot_raw = u32(max(obj.params1.w, 0.0) + 0.5);
  var skin_mat = obj.world;
  if (slot_raw > 0u) {
    let base_j = slot_raw - 1u;
    let blended =
      s_skin_joints[base_j + u32(joints.x + 0.5)] * weights.x +
      s_skin_joints[base_j + u32(joints.y + 0.5)] * weights.y +
      s_skin_joints[base_j + u32(joints.z + 0.5)] * weights.z +
      s_skin_joints[base_j + u32(joints.w + 0.5)] * weights.w;
    if (obj.params1.z > 0.5) {
      var blended_aff = blended;
      blended_aff[0].w = 0.0;
      blended_aff[1].w = 0.0;
      blended_aff[2].w = 0.0;
      blended_aff[3].w = 1.0;
      skin_mat = obj.world * blended_aff;
    } else {
      // Match the standard skinning position when Three restores local position.w to 1.
      let translation = obj.world[3].xyz;
      skin_mat = mat4x4<f32>(
        vec4<f32>(blended[0].xyz - translation * blended[0].w, 0.0),
        vec4<f32>(blended[1].xyz - translation * blended[1].w, 0.0),
        vec4<f32>(blended[2].xyz - translation * blended[2].w, 0.0),
        vec4<f32>(blended[3].xyz + translation * (1.0 - blended[3].w), 1.0));
    }
  }`
    : '';
  const worldExpr = skinned ? 'skin_mat' : 'obj.world';
  return /* wgsl */ `
struct ShadowViewUniform {
  view_proj: mat4x4<f32>,
  light_vp: mat4x4<f32>,
  caster_meta: vec4<f32>,
};
struct MaterialUniform {
  albedo: vec4<f32>,
  pbr_params: vec4<f32>,
  emissive_occ: vec4<f32>,
  normal_extra: vec4<f32>,
  uv_xform0: vec4<f32>,
  uv_xform1: vec4<f32>,
  physical0: vec4<f32>,
  physical1: vec4<f32>,
  physical2: vec4<f32>,
  physical3: vec4<f32>,
  clip_control: vec4<f32>,
  clip_planes: array<vec4<f32>, 6>,
  transmission0: vec4<f32>,
  transmission1: vec4<f32>,
  subsurface: vec4<f32>,
};
struct SceneObjectGpu {
  world: mat4x4<f32>,
  params0: vec4<f32>,
  params1: vec4<f32>,
};
@group(0) @binding(0) var<uniform> u_view: ShadowViewUniform;
@group(1) @binding(0) var<uniform> u_mat: MaterialUniform;
@group(1) @binding(1) var t_albedo: texture_2d<f32>;
@group(1) @binding(2) var s_albedo: sampler;
@group(2) @binding(0) var<storage, read> s_objects: array<SceneObjectGpu>;${skinBinding}
@group(3) @binding(0) var<storage, read> s_instance_rows: array<u32>;
struct VsOut {
  @invariant @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
};
@vertex
fn vs_shadow(
  @location(0) pos: vec3<f32>,
  @location(2) uv: vec2<f32>,${skinInputs}
  @builtin(instance_index) inst: u32,
) -> VsOut {
  let obj = s_objects[s_instance_rows[inst]];${skinMatrix}
  var clip = u_view.light_vp * (${worldExpr} * vec4<f32>(pos, 1.0));
  if (u_view.caster_meta.z > 0.5) {
    clip.z = min(clip.z, clip.w);
  }
  var o: VsOut;
  o.pos = clip;
  o.uv = uv;
  return o;
}
@fragment
fn fs_shadow(in: VsOut) {
  let mat_uv = vec2<f32>(
    u_mat.uv_xform0.x * in.uv.x + u_mat.uv_xform0.z * in.uv.y + u_mat.uv_xform1.x,
    u_mat.uv_xform0.y * in.uv.x + u_mat.uv_xform0.w * in.uv.y + u_mat.uv_xform1.y,
  );
  let mat_flags = u32(u_mat.pbr_params.w + 0.5);
  let sample_uv = select(mat_uv, vec2<f32>(mat_uv.x, 1.0 - mat_uv.y), (mat_flags & 16u) != 0u);
  let tex_a = textureSample(t_albedo, s_albedo, sample_uv).a;
  if ((mat_flags & 2u) != 0u && tex_a <= u_mat.pbr_params.z) {
    discard;
  }
}`;
}

export function buildAlphaMapShadowWgsl(): string {
  return /* wgsl */ `
struct ShadowViewUniform {
  view_proj: mat4x4<f32>,
  light_vp: mat4x4<f32>,
  caster_meta: vec4<f32>,
};
struct MaterialUniform {
  albedo: vec4<f32>,
  pbr_params: vec4<f32>,
  emissive_occ: vec4<f32>,
  normal_extra: vec4<f32>,
  uv_xform0: vec4<f32>,
  uv_xform1: vec4<f32>,
  physical0: vec4<f32>,
  physical1: vec4<f32>,
  physical2: vec4<f32>,
  physical3: vec4<f32>,
  clip_control: vec4<f32>,
  clip_planes: array<vec4<f32>, 6>,
  transmission0: vec4<f32>,
  transmission1: vec4<f32>,
  subsurface: vec4<f32>,
  extra: array<vec4<f32>, 2>,
};
struct SceneObjectGpu {
  world: mat4x4<f32>,
  params0: vec4<f32>,
  params1: vec4<f32>,
};
@group(0) @binding(0) var<uniform> u_view: ShadowViewUniform;
@group(1) @binding(0) var<uniform> u_mat: MaterialUniform;
@group(1) @binding(1) var t_albedo: texture_2d<f32>;
@group(1) @binding(2) var s_albedo: sampler;
@group(1) @binding(7) var t_alpha_map: texture_2d<f32>;
@group(1) @binding(8) var s_alpha_map: sampler;
@group(2) @binding(0) var<storage, read> s_objects: array<SceneObjectGpu>;
@group(3) @binding(0) var<storage, read> s_instance_rows: array<u32>;
struct VsOut {
  @invariant @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
};
@vertex
fn vs_shadow(@location(0) pos: vec3<f32>, @location(2) uv: vec2<f32>, @builtin(instance_index) inst: u32) -> VsOut {
  let obj = s_objects[s_instance_rows[inst]];
  var clip = u_view.light_vp * (obj.world * vec4<f32>(pos, 1.0));
  if (u_view.caster_meta.z > 0.5) {
    clip.z = min(clip.z, clip.w);
  }
  var o: VsOut;
  o.pos = clip;
  o.uv = uv;
  return o;
}
@fragment
fn fs_shadow(in: VsOut) {
  let mat_uv = vec2<f32>(
    u_mat.uv_xform0.x * in.uv.x + u_mat.uv_xform0.z * in.uv.y + u_mat.uv_xform1.x,
    u_mat.uv_xform0.y * in.uv.x + u_mat.uv_xform0.w * in.uv.y + u_mat.uv_xform1.y,
  );
  let mat_flags = u32(u_mat.pbr_params.w + 0.5);
  let sample_uv = select(mat_uv, vec2<f32>(mat_uv.x, 1.0 - mat_uv.y), (mat_flags & 16u) != 0u);
  let am_uv = vec2<f32>(
    u_mat.extra[0].y * in.uv.x + u_mat.extra[0].w * in.uv.y + u_mat.extra[1].y,
    u_mat.extra[0].z * in.uv.x + u_mat.extra[1].x * in.uv.y + u_mat.extra[1].z,
  );
  let alpha = textureSample(t_albedo, s_albedo, sample_uv).a * textureSample(t_alpha_map, s_alpha_map, am_uv).r;
  if ((mat_flags & 2u) != 0u && alpha <= u_mat.pbr_params.z) {
    discard;
  }
}`;
}
