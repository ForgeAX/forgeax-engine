// BumpMap (Mikkelsen screen-space height gradient perturbation) and ClearcoatMap
// shader/binding builders for ThreeDirectAssetCache.

import {
  buildKernel4BglCustomSurfaceWgsl,
  type KernelCustomMaterialLayoutEntry,
  type KernelPrimitiveTopology,
  type KernelStandardCustomShaderOptions,
  type KernelStandardMaterialCustomBinding,
} from '@forgeax/engine-render-kernel';
import type { Texture } from 'three/src/Three.Core.js';

import type {
  ExtractedMaterialProps,
  MaterialTextures,
  ThreeMaterialLike,
} from './direct-material-packing';
import { pipelineStateShaderSuffix } from './direct-multi-uv-maps';
import { packTextureUvTransform } from './direct-texture-packing';

const BASE_PBR_CUSTOM_LAYOUT: readonly KernelCustomMaterialLayoutEntry[] = [
  { binding: 1, kind: 'texture-2d', visibility: 'fragment' },
  { binding: 2, kind: 'sampler-filtering', visibility: 'fragment' },
  { binding: 3, kind: 'texture-2d', visibility: 'fragment' },
  { binding: 4, kind: 'texture-2d', visibility: 'fragment' },
  { binding: 5, kind: 'texture-2d', visibility: 'fragment' },
  { binding: 6, kind: 'texture-2d', visibility: 'fragment' },
];

export const MAT_ONE_AUX_MAP_CUSTOM_LAYOUT: readonly KernelCustomMaterialLayoutEntry[] = [
  ...BASE_PBR_CUSTOM_LAYOUT,
  { binding: 7, kind: 'texture-2d', visibility: 'fragment' },
  { binding: 8, kind: 'sampler-filtering', visibility: 'fragment' },
];

export const MAT_TWO_AUX_MAP_CUSTOM_LAYOUT: readonly KernelCustomMaterialLayoutEntry[] = [
  ...MAT_ONE_AUX_MAP_CUSTOM_LAYOUT,
  { binding: 9, kind: 'texture-2d', visibility: 'fragment' },
  { binding: 10, kind: 'sampler-filtering', visibility: 'fragment' },
];

export function buildBumpClearcoatShaderKey(
  hasBump: boolean,
  hasClearcoat: boolean,
  skinned: boolean,
  props: ExtractedMaterialProps,
): string {
  const pipeSuffix = pipelineStateShaderSuffix(props);
  return `three-mat-bc:${hasBump ? 'bm' : 'no'}:${hasClearcoat ? 'cc' : 'no'}:${skinned ? 's' : 'r'}${pipeSuffix}`;
}

// Three.js r187 BumpMapNode.js (Mikkelsen screen-space forward-differencing height gradient).
const BUMP_MAP_SURFACE_WGSL = `  let bm_uv = vec2<f32>(
    u_mat.extra[0].x * in.uv.x + u_mat.extra[0].z * in.uv.y + u_mat.extra[1].x,
    u_mat.extra[0].y * in.uv.x + u_mat.extra[0].w * in.uv.y + u_mat.extra[1].y,
  );
  let bm_duv_dx = dpdx(bm_uv);
  let bm_duv_dy = dpdy(bm_uv);
  let bm_hll = textureSample(t_bump_map, s_bump_map, bm_uv).r;
  let bm_hdx = textureSample(t_bump_map, s_bump_map, bm_uv + bm_duv_dx).r;
  let bm_hdy = textureSample(t_bump_map, s_bump_map, bm_uv + bm_duv_dy).r;
  let bm_dh = vec2<f32>(bm_hdx - bm_hll, bm_hdy - bm_hll) * u_mat.extra[1].z;
  let bm_sx_len = length(dpos_dx);
  let bm_sy_len = length(dpos_dy);
  if (bm_sx_len > 1e-8 && bm_sy_len > 1e-8) {
    let bm_sx = dpos_dx / bm_sx_len;
    let bm_sy = dpos_dy / bm_sy_len;
    let bm_r1 = cross(bm_sy, n);
    let bm_r2 = cross(n, bm_sx);
    let bm_face = select(-1.0, 1.0, eff_front);
    let bm_det = dot(bm_sx, bm_r1) * bm_face;
    let bm_grad = sign(bm_det) * (bm_dh.x * bm_r1 + bm_dh.y * bm_r2);
    let bm_out = abs(bm_det) * n - bm_grad;
    let bm_out_len = length(bm_out);
    if (bm_out_len > 1e-8) {
      n = bm_out / bm_out_len;
    }
  }`;

function buildClearcoatMapOverrideWgsl(extraSlot: number): string {
  const b0 = extraSlot;
  const b1 = extraSlot + 1;
  return `  let cc_map_uv = vec2<f32>(
    u_mat.extra[${b0}].x * in.uv.x + u_mat.extra[${b0}].z * in.uv.y + u_mat.extra[${b1}].x,
    u_mat.extra[${b0}].y * in.uv.x + u_mat.extra[${b0}].w * in.uv.y + u_mat.extra[${b1}].y,
  );
  clearcoat = clamp(clearcoat * textureSample(t_clearcoat_map, s_clearcoat_map, cc_map_uv).r, 0.0, 1.0);`;
}

export function buildBumpClearcoatShaderSpec(
  hasBump: boolean,
  hasClearcoat: boolean,
  skinned: boolean,
): {
  readonly wgsl: string;
  readonly customMaterialLayout: readonly KernelCustomMaterialLayoutEntry[];
} {
  const extraBindings: string[] = [];
  if (hasBump) {
    extraBindings.push('@group(1) @binding(7) var t_bump_map: texture_2d<f32>;');
    extraBindings.push('@group(1) @binding(8) var s_bump_map: sampler;');
  }
  if (hasClearcoat) {
    const texBinding = hasBump ? 9 : 7;
    const sampBinding = hasBump ? 10 : 8;
    extraBindings.push(`@group(1) @binding(${texBinding}) var t_clearcoat_map: texture_2d<f32>;`);
    extraBindings.push(`@group(1) @binding(${sampBinding}) var s_clearcoat_map: sampler;`);
  }
  const extraVec4Count = hasBump && hasClearcoat ? 4 : 2;
  const ccExtraSlot = hasBump ? 2 : 0;
  const wgsl = buildKernel4BglCustomSurfaceWgsl({
    skinned,
    extraVec4Count,
    extraGroup1BindingsWgsl: extraBindings.join('\n'),
    fsSurfaceWgsl: hasBump ? BUMP_MAP_SURFACE_WGSL : '',
    ...(hasClearcoat ? { fsSpecularOverrideWgsl: buildClearcoatMapOverrideWgsl(ccExtraSlot) } : {}),
  });
  const customMaterialLayout =
    hasBump && hasClearcoat ? MAT_TWO_AUX_MAP_CUSTOM_LAYOUT : MAT_ONE_AUX_MAP_CUSTOM_LAYOUT;
  return { wgsl, customMaterialLayout };
}

export function packBumpClearcoatExtraParams(
  m: ThreeMaterialLike,
  bumpTex: Texture | undefined,
  clearcoatTex: Texture | undefined,
): { readonly extraParams: Float32Array; readonly bumpScale: number } {
  const hasBump = bumpTex !== undefined;
  const hasClearcoat = clearcoatTex !== undefined;
  const extraParams = new Float32Array(hasBump && hasClearcoat ? 16 : 8);
  const rawScale = m.bumpScale ?? 1.0;
  const bumpScale = Number.isFinite(rawScale) ? rawScale : 1.0;
  if (hasBump) {
    packTextureUvTransform(bumpTex, extraParams, 0);
    extraParams[6] = bumpScale;
  }
  if (hasClearcoat) {
    packTextureUvTransform(clearcoatTex, extraParams, hasBump ? 8 : 0);
  }
  return { extraParams, bumpScale };
}

export function buildBumpClearcoatCustomBindings(
  effectiveTextures: MaterialTextures,
  samplerKey: string | undefined,
  bumpTexKey: string | undefined,
  bumpSamplerKey: string | undefined,
  ccTexKey: string | undefined,
  ccSamplerKey: string | undefined,
): KernelStandardMaterialCustomBinding[] {
  const customBindings: KernelStandardMaterialCustomBinding[] = [
    { binding: 1, kind: 'texture', textureKey: effectiveTextures.mapTex?.key },
    { binding: 2, kind: 'sampler', samplerKey },
    { binding: 3, kind: 'texture', textureKey: effectiveTextures.normTex?.key },
    { binding: 4, kind: 'texture', textureKey: effectiveTextures.mrTex?.key },
    { binding: 5, kind: 'texture', textureKey: effectiveTextures.emTex?.key },
    { binding: 6, kind: 'texture', textureKey: effectiveTextures.aoTex?.key },
  ];
  let nextBinding = 7;
  if (bumpTexKey !== undefined) {
    customBindings.push({ binding: nextBinding++, kind: 'texture', textureKey: bumpTexKey });
    customBindings.push({
      binding: nextBinding++,
      kind: 'sampler',
      samplerKey: bumpSamplerKey ?? samplerKey,
    });
  }
  if (ccTexKey !== undefined) {
    customBindings.push({ binding: nextBinding++, kind: 'texture', textureKey: ccTexKey });
    customBindings.push({
      binding: nextBinding++,
      kind: 'sampler',
      samplerKey: ccSamplerKey ?? samplerKey,
    });
  }
  return customBindings;
}

export interface BumpClearcoatSetupHost {
  readonly renderer: {
    readonly supportsScene4Bgl: boolean;
    registerCustomShader(
      key: string,
      wgsl: string,
      options: KernelStandardCustomShaderOptions,
    ): { readonly ok: boolean };
  };
  readonly registeredShaders: Set<string>;
  ensureTexture(tex: Texture): { readonly key: string } | undefined;
  ensureSamplerKeyForTexture(tex: Texture): string | undefined;
}

export interface BumpClearcoatSetupResult {
  readonly shaderKey: string;
  readonly extraParams: Float32Array;
  readonly customBindings: readonly KernelStandardMaterialCustomBinding[];
  readonly bumpMap?: Texture | undefined;
  readonly bumpScale?: number | undefined;
  readonly clearcoatMap?: Texture | undefined;
}

function ensureBumpClearcoatShader(
  host: BumpClearcoatSetupHost,
  hasBump: boolean,
  hasClearcoat: boolean,
  skinned: boolean,
  props: ExtractedMaterialProps,
): string | undefined {
  const shaderKey = buildBumpClearcoatShaderKey(hasBump, hasClearcoat, skinned, props);
  if (host.registeredShaders.has(shaderKey)) return shaderKey;
  const spec = buildBumpClearcoatShaderSpec(hasBump, hasClearcoat, skinned);
  const reg = host.renderer.registerCustomShader(shaderKey, spec.wgsl, {
    skinned,
    customMaterialLayout: spec.customMaterialLayout,
    ...(props.blendState === undefined ? {} : { blendState: props.blendState }),
    ...(props.alphaToCoverage ? { alphaToCoverage: true } : {}),
    ...(!props.colorWrite ? { colorWrite: false } : {}),
    ...(props.depthStencil === undefined ? {} : { depthStencil: props.depthStencil }),
    label: shaderKey,
  });
  if (!reg.ok) return undefined;
  host.registeredShaders.add(shaderKey);
  return shaderKey;
}

function resolveBumpClearcoatTextures(
  host: BumpClearcoatSetupHost,
  m: ThreeMaterialLike,
):
  | {
      readonly bumpTex: Texture | undefined;
      readonly bumpKey: string | undefined;
      readonly ccTex: Texture | undefined;
      readonly ccKey: string | undefined;
    }
  | undefined {
  const rawBump = m.normalMap == null ? (m.bumpMap ?? undefined) : undefined;
  const rawCc = (m.clearcoat ?? 0) > 0 ? (m.clearcoatMap ?? undefined) : undefined;
  if (rawBump === undefined && rawCc === undefined) return undefined;
  const bumpEntry = rawBump !== undefined ? host.ensureTexture(rawBump) : undefined;
  const ccEntry = rawCc !== undefined ? host.ensureTexture(rawCc) : undefined;
  if (bumpEntry === undefined && ccEntry === undefined) return undefined;
  return {
    bumpTex: bumpEntry !== undefined ? rawBump : undefined,
    bumpKey: bumpEntry?.key,
    ccTex: ccEntry !== undefined ? rawCc : undefined,
    ccKey: ccEntry?.key,
  };
}

export function resolveBumpClearcoatMapSetup(
  host: BumpClearcoatSetupHost,
  m: ThreeMaterialLike,
  props: ExtractedMaterialProps,
  skinned: boolean,
  primitiveTopology: KernelPrimitiveTopology,
  effectiveTextures: MaterialTextures,
  samplerKey: string | undefined,
): BumpClearcoatSetupResult | undefined {
  if (primitiveTopology !== 'triangle-list' || !host.renderer.supportsScene4Bgl) return undefined;
  const resolved = resolveBumpClearcoatTextures(host, m);
  if (resolved === undefined) return undefined;
  const { bumpTex, bumpKey, ccTex, ccKey } = resolved;
  const shaderKey = ensureBumpClearcoatShader(
    host,
    bumpTex !== undefined,
    ccTex !== undefined,
    skinned,
    props,
  );
  if (shaderKey === undefined) return undefined;
  const { extraParams, bumpScale } = packBumpClearcoatExtraParams(m, bumpTex, ccTex);
  const bumpSampler = bumpTex !== undefined ? host.ensureSamplerKeyForTexture(bumpTex) : undefined;
  const ccSampler = ccTex !== undefined ? host.ensureSamplerKeyForTexture(ccTex) : undefined;
  const customBindings = buildBumpClearcoatCustomBindings(
    effectiveTextures,
    samplerKey,
    bumpKey,
    bumpSampler,
    ccKey,
    ccSampler,
  );
  return {
    shaderKey,
    extraParams,
    customBindings,
    ...(bumpTex !== undefined ? { bumpMap: bumpTex, bumpScale } : {}),
    ...(ccTex !== undefined ? { clearcoatMap: ccTex } : {}),
  };
}
