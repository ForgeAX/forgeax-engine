import { RENDER_CORE_WGSL_ASSETS as RENDER_WGSL_ASSETS } from '@forgeax/engine-shader/internal/render-assets-core';
import type { KernelStandardCustomShaderOptions } from '@forgeax/engine-shader/kernel-srp';
import { buildKernel4BglCustomSurfaceWgsl } from '../pipeline/shaders.js';
import type {
  CustomTextureParamBinding,
  KernelCustomMaterialLayoutEntry,
  MaterialAsset,
  MaterialRenderState,
  MaterialValue,
} from './custom-surface-legacy-types.js';

export interface LegacyPackedParamSlot {
  readonly name: string;
  readonly wgslType: string;
  readonly slotIndex: number;
  readonly components: number;
  readonly kind: 'f32' | 'i32' | 'u32';
  readonly defaultValue?: MaterialValue | undefined;
}

export interface LegacyExtraTextureLayout {
  readonly params: readonly CustomTextureParamBinding[];
  readonly wgsl: string;
  readonly layout: readonly KernelCustomMaterialLayoutEntry[];
  readonly sig: string;
}

interface LegacyCustomVertexInfo {
  readonly helperWgsl: string;
  readonly vsClipOverrideWgsl: string;
}

const SKIPPED_LEGACY_STRUCTS = new Set([
  'Input',
  'VsIn',
  'VsOut',
  'VertexOut',
  'MaterialParameters',
]);

const LEGACY_FS_HELPERS_WGSL = RENDER_WGSL_ASSETS['ecs/custom-surface/legacy-fs-helpers'];
const LEGACY_TBN_HELPER_WGSL = RENDER_WGSL_ASSETS['ecs/custom-surface/legacy-tbn-helper'];
const LEGACY_SPHERICAL_MAP_HELPER_WGSL =
  RENDER_WGSL_ASSETS['ecs/custom-surface/legacy-spherical-map-helper'];

export function readCustomPassModuleName(asset: MaterialAsset, passIndex = 0): string | undefined {
  const passes = 'passes' in asset ? asset.passes : undefined;
  const mod = passes?.[passIndex]?.program?.module;
  if (typeof mod !== 'string' || mod.length === 0) return undefined;
  return mod.startsWith('forgeax::') || mod.startsWith('forgeax_material::') ? undefined : mod;
}

function extractBalanced(
  src: string,
  openIdx: number,
  openChar: string,
  closeChar: string,
): { readonly body: string; readonly endIdx: number } | undefined {
  let depth = 0;
  for (let i = openIdx; i < src.length; i++) {
    if (src[i] === openChar) depth++;
    else if (src[i] === closeChar && --depth === 0) {
      return { body: src.slice(openIdx + 1, i), endIdx: i + 1 };
    }
  }
  return undefined;
}

function extractFirstParamName(paramList: string): string {
  const m = /^\s*(?:@[A-Za-z_][A-Za-z0-9_]*(?:\([^)]*\))?\s+)*([A-Za-z_][A-Za-z0-9_]*)\s*:/.exec(
    paramList,
  );
  return m?.[1] ?? 'in';
}

function collectLegacyStructs(src: string, out: string[]): void {
  for (const m of src.matchAll(/\bstruct\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{/g)) {
    const name = m[1] ?? '';
    if (SKIPPED_LEGACY_STRUCTS.has(name) || name.includes('X_naga_oil_mod_')) continue;
    const start = m.index ?? 0;
    const brace = src.indexOf('{', start);
    const block = brace >= 0 ? extractBalanced(src, brace, '{', '}') : undefined;
    if (block && !/@(?:location|builtin)\s*\(/.test(block.body)) {
      out.push(src.slice(start, block.endIdx));
    }
  }
}

function collectLegacyFns(src: string, out: string[]): void {
  for (const m of src.matchAll(/\bfn\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/g)) {
    const name = m[1];
    if (name === 'vs_main' || name === 'fs_main' || name === 'fs_main_hdr') continue;
    const start = m.index ?? 0;
    if (/@(?:vertex|fragment|compute)\b/.test(src.slice(Math.max(0, start - 64), start))) continue;
    const brace = src.indexOf('{', start);
    const block = brace >= 0 ? extractBalanced(src, brace, '{', '}') : undefined;
    if (!block) continue;
    const fnText = src.slice(start, block.endIdx);
    if (!/\b(?:View|Mesh|view|meshes)X_naga_oil_mod_/.test(fnText)) out.push(fnText);
  }
}

function extractLegacyHelperFunctions(src: string): string {
  const helpers: string[] = [];
  for (const m of src.matchAll(/^\s*const\s+([A-Za-z_][A-Za-z0-9_]*)[^;]*;/gm)) {
    if (m[1] !== 'PI') helpers.push(m[0].trim());
  }
  collectLegacyStructs(src, helpers);
  collectLegacyFns(src, helpers);
  return helpers.join('\n');
}

function inferLegacySlots(
  asset: MaterialAsset,
  explicitSlots: readonly LegacyPackedParamSlot[],
  body: string,
): readonly LegacyPackedParamSlot[] {
  if (explicitSlots.length > 0) return explicitSlots;
  const values = asset.values ?? {};
  const seen = new Set<string>();
  const slots: LegacyPackedParamSlot[] = [];
  for (const m of body.matchAll(/\bmaterial\.([A-Za-z_][A-Za-z0-9_]*)\b/g)) {
    const name = m[1] ?? '';
    if (name === 'baseColor' || seen.has(name)) continue;
    seen.add(name);
    const val = values[name];
    if (Array.isArray(val) || ArrayBuffer.isView(val)) {
      const len = Math.max(2, Math.min(4, (val as ArrayLike<number>).length));
      slots.push({
        name,
        wgslType: `vec${len}<f32>`,
        slotIndex: slots.length,
        components: len,
        kind: 'f32',
      });
    } else {
      slots.push({ name, wgslType: 'f32', slotIndex: slots.length, components: 1, kind: 'f32' });
    }
  }
  return slots;
}

function rewriteMaterialSlotAccess(src: string, slots: readonly LegacyPackedParamSlot[]): string {
  let out = src.replace(/\bmaterial\.baseColor\b/g, 'u_mat.albedo');
  const swizzles = ['', '.x', '.xy', '.xyz', ''];
  for (const slot of slots) {
    if (slot.name === 'baseColor') continue;
    const swz = swizzles[slot.components] ?? '';
    const accessor = `u_mat.extra[${slot.slotIndex}]${swz}`;
    out = out.replace(new RegExp(`\\bmaterial\\.${slot.name}\\b`, 'g'), accessor);
  }
  return out;
}

function rewriteLegacyFragmentBody(
  body: string,
  slots: readonly LegacyPackedParamSlot[],
  paramName: string,
): string {
  const p = paramName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const out = body
    .replace(/\bbaseColorTexture_sampler\b/g, 's_albedo')
    .replace(/\bbaseColorSampler\b/g, 's_albedo')
    .replace(/\bbaseColorTexture\b/g, 't_albedo')
    .replace(/\bnormalTexture_sampler\b/g, 's_albedo')
    .replace(/\bnormalTexture\b/g, 't_normal')
    .replace(/\bheightTexture_sampler\b/g, 's_albedo')
    .replace(/\bheightTexture\b/g, 't_occlusion')
    .replace(
      /\bview(?:X_naga_oil_mod_[A-Za-z0-9_]+)?\.cameraPos\b/g,
      'u_view.camera_pos_exposure.xyz',
    )
    .replace(
      /\bview(?:X_naga_oil_mod_[A-Za-z0-9_]+)?\.viewportWidth\b/g,
      'f32(u_view.view_flags.y & 0xffffu)',
    )
    .replace(
      /\bview(?:X_naga_oil_mod_[A-Za-z0-9_]+)?\.viewportHeight\b/g,
      'f32((u_view.view_flags.y >> 16u) & 0xffffu)',
    )
    .replace(new RegExp(`\\b${p}\\.baseColorUv\\b`, 'g'), '_fx_bc_uv')
    .replace(new RegExp(`\\b${p}\\.normalUv\\b`, 'g'), '_fx_n_uv')
    .replace(new RegExp(`\\b${p}\\.uv\\b`, 'g'), '_fx_uv')
    .replace(new RegExp(`\\b${p}\\.worldNormal\\b`, 'g'), '_fx_wn')
    .replace(new RegExp(`\\b${p}\\.worldPos\\b`, 'g'), '_fx_wp')
    .replace(new RegExp(`\\b${p}\\.clip\\b`, 'g'), '_fx_clip')
    .replace(new RegExp(`\\b${p}\\.position\\b`, 'g'), '_fx_clip')
    .replace(new RegExp(`\\b${p}\\.tangentViewPos\\b`, 'g'), '_fx_tvp')
    .replace(new RegExp(`\\b${p}\\.tangentFragPos\\b`, 'g'), '_fx_tfp')
    .replace(new RegExp(`\\b${p}\\.tangentLightPos\\b`, 'g'), '_fx_tlp');
  return rewriteMaterialSlotAccess(out, slots);
}

function buildLegacyUvPrelude(
  rewrittenBody: string,
  slots: readonly LegacyPackedParamSlot[],
): string {
  let prelude = '';
  if (/\b_fx_bc_uv\b/.test(rewrittenBody)) {
    const s = slots.find((sl) => sl.name === 'baseColorUvTransform');
    const expr = s
      ? `_fx_uv * u_mat.extra[${s.slotIndex}].zw + u_mat.extra[${s.slotIndex}].xy`
      : '_fx_uv';
    prelude += `  let _fx_bc_uv = ${expr};\n`;
  }
  if (/\b_fx_n_uv\b/.test(rewrittenBody)) {
    const s = slots.find((sl) => sl.name === 'normalUvTransform');
    const expr = s
      ? `_fx_uv * u_mat.extra[${s.slotIndex}].zw + u_mat.extra[${s.slotIndex}].xy`
      : '_fx_uv';
    prelude += `  let _fx_n_uv = ${expr};\n`;
  }
  return prelude;
}

function rewriteCustomVertexParams(body: string, paramList: string): string {
  if (!paramList.includes('@location(')) {
    const p = extractFirstParamName(paramList).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return body
      .replace(new RegExp(`\\b${p}\\.pos\\b`, 'g'), '_fx_vs_pos')
      .replace(new RegExp(`\\b${p}\\.position\\b`, 'g'), '_fx_vs_pos')
      .replace(new RegExp(`\\b${p}\\.normal\\b`, 'g'), '_fx_vs_normal')
      .replace(new RegExp(`\\b${p}\\.uv\\b`, 'g'), '_fx_vs_uv');
  }
  const locNames = ['_fx_vs_pos', '_fx_vs_normal', '_fx_vs_uv'];
  let out = body;
  for (const m of paramList.matchAll(
    /@location\s*\(\s*(\d+)\s*\)\s*([A-Za-z_][A-Za-z0-9_]*)\s*:/g,
  )) {
    const replacement = locNames[Number(m[1])];
    const name = m[2];
    if (!replacement || !name) continue;
    const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(`(?<!\\.)\\b${esc}\\b`, 'g'), replacement);
  }
  return out;
}

function extractCustomClipVertex(
  cleaned: string,
  slots: readonly LegacyPackedParamSlot[],
  vertexEntry: string,
): LegacyCustomVertexInfo | undefined {
  const escapedVs = vertexEntry.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const vsHead = new RegExp(`@vertex\\s+fn\\s+${escapedVs}\\s*\\(`).exec(cleaned);
  if (!vsHead) return undefined;
  const params = extractBalanced(cleaned, vsHead.index + vsHead[0].length - 1, '(', ')');
  if (!params) return undefined;
  const tailSlice = cleaned.slice(params.endIdx);
  const directPos = /^\s*->\s*@builtin\s*\(\s*position\s*\)\s*vec4\s*<\s*f32\s*>\s*\{/.exec(
    tailSlice,
  );
  const tailMatch = directPos ?? /^\s*->\s*([A-Za-z_][A-Za-z0-9_]*)[^{]*\{/.exec(tailSlice);
  if (!tailMatch) return undefined;
  const vsBlock = extractBalanced(cleaned, params.endIdx + tailMatch[0].length - 1, '{', '}');
  if (
    !vsBlock ||
    /\b(?:worldViewProj|viewProj|meshes(?:X_naga_oil_mod_[A-Za-z0-9_]+)?)\b/.test(vsBlock.body)
  ) {
    return undefined;
  }
  if (directPos) {
    const body = rewriteCustomVertexParams(
      rewriteMaterialSlotAccess(vsBlock.body, slots),
      params.body,
    );
    return {
      helperWgsl: RENDER_WGSL_ASSETS[
        'ecs/custom-surface/fx-legacy-vs-extract-custom-clip-vertex'
      ].replaceAll('__FX_RTPL_0__', String(body)),
      vsClipOverrideWgsl: '  out.pos = _fx_legacy_vs(pos, normal, uv);',
    };
  }
  const returnType = tailMatch[1] ?? 'VsOut';
  const body = rewriteCustomVertexParams(
    rewriteMaterialSlotAccess(vsBlock.body, slots).replace(
      new RegExp(`\\b${returnType}\\b`, 'g'),
      '_FxLegacyVsOut',
    ),
    params.body,
  );
  const tpl =
    returnType === 'VertexOut'
      ? RENDER_WGSL_ASSETS['ecs/custom-surface/fx-legacy-vs-out']
      : RENDER_WGSL_ASSETS['ecs/custom-surface/fx-legacy-vs-ecs-custom-surface-sync'];
  return {
    helperWgsl: tpl.replaceAll('__FX_RTPL_0__', String(body)),
    vsClipOverrideWgsl:
      returnType === 'VertexOut'
        ? '  let _fx_lvs = _fx_legacy_vs(pos, normal, uv);\n  out.pos = _fx_lvs.position;'
        : '  let _fx_lvs = _fx_legacy_vs(pos, normal, uv);\n  out.pos = _fx_lvs.clip;\n  out.uv = _fx_lvs.uv;',
  };
}

function mapLegacyDepthCompare(
  cmp: MaterialRenderState['depthCompare'],
): NonNullable<KernelStandardCustomShaderOptions['depthStencil']>['depthCompare'] {
  if (cmp === 'less') return 'greater';
  if (cmp === 'less-equal') return 'greater-equal';
  return cmp;
}

function buildLegacyShaderRenderOptions(
  renderState: MaterialRenderState | undefined,
  vertexEntry: string,
  fragmentEntry: string,
): { readonly options: KernelStandardCustomShaderOptions; readonly stateSig: string } {
  if (!renderState) {
    return {
      options: { vertexEntryPoint: vertexEntry, fragmentEntryPoint: fragmentEntry },
      stateSig: `${vertexEntry}/${fragmentEntry}`,
    };
  }
  const blendState = renderState.blend as GPUBlendState | undefined;
  const hasBlend = blendState !== undefined && blendState !== null;
  const dw = renderState.depthWriteEnabled ?? (hasBlend ? false : undefined);
  const cmp = mapLegacyDepthCompare(renderState.depthCompare);
  const depthStencil =
    cmp !== undefined || dw !== undefined
      ? {
          format: 'depth32float' as const,
          ...(cmp === undefined ? {} : { depthCompare: cmp }),
          ...(dw === undefined ? {} : { depthWriteEnabled: dw }),
        }
      : undefined;
  return {
    options: {
      vertexEntryPoint: vertexEntry,
      fragmentEntryPoint: fragmentEntry,
      ...(renderState.cullMode === undefined ? {} : { cullMode: renderState.cullMode }),
      ...(blendState === undefined ? {} : { blendState }),
      ...(depthStencil === undefined ? {} : { depthStencil }),
    },
    stateSig: [
      vertexEntry,
      fragmentEntry,
      renderState.cullMode ?? '',
      blendState ? JSON.stringify(blendState) : '',
      renderState.depthCompare ?? '',
      dw === undefined ? '' : String(dw),
    ].join(':'),
  };
}

function stripNagaOilParamSuffixes(
  src: string,
  extraTex: LegacyExtraTextureLayout | undefined,
): string {
  let out = src.replace(/\bmaterialX_naga_oil_mod_[A-Za-z0-9_]+\b/g, 'material');
  for (const p of extraTex?.params ?? []) {
    const esc = p.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out
      .replace(
        new RegExp(`\\b${esc}_samplerX_naga_oil_mod_[A-Za-z0-9_]+\\b`, 'g'),
        `${p.name}_sampler`,
      )
      .replace(new RegExp(`\\b${esc}X_naga_oil_mod_[A-Za-z0-9_]+\\b`, 'g'), p.name);
  }
  return out;
}

function buildLegacyFullWgsl(input: {
  readonly strippedHelpers: string;
  readonly strippedBody: string;
  readonly slots: readonly LegacyPackedParamSlot[];
  readonly fsParamName: string;
  readonly extraVec4Count: number;
  readonly extraTex: LegacyExtraTextureLayout | undefined;
  readonly customVertex: LegacyCustomVertexInfo | undefined;
  readonly vertexEntry: string;
  readonly fragmentEntry: string;
}): string {
  const rewrittenHelpers = rewriteLegacyFragmentBody(
    input.strippedHelpers,
    input.slots,
    input.fsParamName,
  ).replace(
    /textureSample\s*\(\s*t_occlusion\s*,\s*s_albedo\s*,\s*([^)]+)\)/g,
    'textureSampleLevel(t_occlusion, s_albedo, $1, 0.0)',
  );
  const rewrittenBody = rewriteLegacyFragmentBody(
    input.strippedBody,
    input.slots,
    input.fsParamName,
  ).replace(
    /textureSample\s*\(\s*t_normal\s*,\s*s_albedo\s*,\s*([^)]+)\)/g,
    'textureSampleLevel(t_normal, s_albedo, $1, 0.0)',
  );
  const needsSpherical =
    (/\bsampleSphericalMap\b/.test(rewrittenHelpers) ||
      /\bsampleSphericalMap\b/.test(rewrittenBody)) &&
    !/\bfn\s+sampleSphericalMap\b/.test(rewrittenHelpers);
  const tangentPrelude = /\b_fx_tvp\b|\b_fx_tfp\b|\b_fx_tlp\b/.test(rewrittenBody)
    ? `  let _fx_tn = normalize(_fx_wn);\n  let _fx_tt = normalize(_fx_wt.xyz);\n  let _fx_tb = cross(_fx_tn, _fx_tt) * _fx_wt.w;\n  let _fx_w2t = transpose(mat3x3<f32>(_fx_tt, _fx_tb, _fx_tn));\n  let _fx_tvp = _fx_w2t * u_view.camera_pos_exposure.xyz;\n  let _fx_tfp = _fx_w2t * _fx_wp;\n  let _fx_tlp = _fx_w2t * LIGHT_POS;\n`
    : '';
  const helperWgsl = RENDER_WGSL_ASSETS['ecs/custom-surface/build-legacy-module-full']
    .replaceAll('__FX_RTPL_0__', /\bf_schlick\b/.test(rewrittenBody) ? LEGACY_FS_HELPERS_WGSL : '')
    .replaceAll(
      '__FX_RTPL_1__',
      /\bdecodeTangentSpaceNormalRg\b/.test(rewrittenBody) ? LEGACY_TBN_HELPER_WGSL : '',
    )
    .replaceAll('__FX_RTPL_2__', needsSpherical ? LEGACY_SPHERICAL_MAP_HELPER_WGSL : '')
    .replaceAll('__FX_RTPL_3__', rewrittenHelpers)
    .replaceAll('__FX_RTPL_4__', input.customVertex?.helperWgsl ?? '')
    .replaceAll('__FX_RTPL_5__', buildLegacyUvPrelude(rewrittenBody, input.slots))
    .replaceAll('__FX_RTPL_6__', tangentPrelude)
    .replaceAll('__FX_RTPL_7__', rewrittenBody);
  return buildKernel4BglCustomSurfaceWgsl({
    skinned: false,
    extraVec4Count: input.extraVec4Count,
    unlit: true,
    vertexEntryPoint: input.vertexEntry,
    fragmentEntryPoint: input.fragmentEntry,
    ...(input.extraTex === undefined ? {} : { extraGroup1BindingsWgsl: input.extraTex.wgsl }),
    helperWgsl,
    ...(input.customVertex === undefined
      ? {}
      : { vsClipOverrideWgsl: input.customVertex.vsClipOverrideWgsl }),
    fsSurfaceWgsl: `\n  let _fx_out = _fx_legacy_fs(mat_uv, normalize(in.world_n), in.world_pos, in.pos, in.world_t);\n  base = _fx_out.rgb;\n  alpha = clamp(_fx_out.a, 0.0, 1.0);\n`,
  });
}

export function prepareLegacyModulePlan(params: {
  readonly asset: MaterialAsset;
  readonly moduleName: string;
  readonly cookedArtifactKey: string | undefined;
  readonly passIndex: number;
  readonly definesKey: string;
  readonly cleanedWgsl: string;
  readonly explicitSlots: readonly LegacyPackedParamSlot[];
  readonly extraTex: LegacyExtraTextureLayout | undefined;
}):
  | {
      readonly sig: string;
      readonly slots: readonly LegacyPackedParamSlot[];
      readonly shaderOpts: KernelStandardCustomShaderOptions;
      readonly buildFullWgsl: () => string;
      readonly hasBlend: boolean;
    }
  | undefined {
  const pass = 'passes' in params.asset ? params.asset.passes?.[params.passIndex] : undefined;
  const vertexEntry = pass?.program?.vertexEntry ?? 'vs_main';
  const fragmentEntry = pass?.program?.fragmentEntry ?? 'fs_main';
  const escapedFs = fragmentEntry.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const fsMatch = new RegExp(`@fragment\\s+fn\\s+${escapedFs}\\s*\\(([^)]*)\\)\\s*->[^{]*\\{`).exec(
    params.cleanedWgsl,
  );
  if (!fsMatch) return undefined;
  const fsBlock = extractBalanced(
    params.cleanedWgsl,
    fsMatch.index + fsMatch[0].length - 1,
    '{',
    '}',
  );
  if (!fsBlock) return undefined;
  const strippedBody = stripNagaOilParamSuffixes(fsBlock.body, params.extraTex);
  if (
    /\b(?:evalDirectionalShadowFactor|shadowMap|shadowSampler|shadowCasterCascade|frontFacing)\b|\.(?:paintPos|viewZ)\b/.test(
      strippedBody,
    )
  ) {
    return undefined;
  }
  const strippedHelpers = stripNagaOilParamSuffixes(
    extractLegacyHelperFunctions(params.cleanedWgsl),
    params.extraTex,
  );
  const slots = inferLegacySlots(
    params.asset,
    params.explicitSlots,
    `${strippedHelpers}\n${strippedBody}`,
  );
  const customVertex = extractCustomClipVertex(params.cleanedWgsl, slots, vertexEntry);
  const renderState = pass?.renderState;
  const { options: baseOpts, stateSig } = buildLegacyShaderRenderOptions(
    renderState,
    vertexEntry,
    fragmentEntry,
  );
  const shaderOpts = params.extraTex
    ? { ...baseOpts, customMaterialLayout: params.extraTex.layout }
    : baseOpts;
  const extraVec4Count = Math.max(1, slots.length);
  const slotSig = slots.map((s) => `${s.name}:${s.wgslType}`).join(',');
  const sig = `legacy:${params.moduleName}|c:${params.cookedArtifactKey ?? ''}|p:${params.passIndex}|d:${params.definesKey}|s:${slotSig}|t:${params.extraTex?.sig ?? ''}|r:${stateSig}`;
  const fsParamName = extractFirstParamName(fsMatch[1] ?? '');
  return {
    sig,
    slots,
    shaderOpts,
    hasBlend: renderState?.blend !== undefined && renderState.blend !== null,
    buildFullWgsl: () =>
      buildLegacyFullWgsl({
        strippedHelpers,
        strippedBody,
        slots,
        fsParamName,
        extraVec4Count,
        extraTex: params.extraTex,
        customVertex,
        vertexEntry,
        fragmentEntry,
      }),
  };
}
