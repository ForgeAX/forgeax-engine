import { RENDER_WGSL_ASSETS } from '@forgeax/engine-shader';
// Automatic compilation and parameter packing for authored WGSL `surfaceModule` materials
// (e.g. `Materials.standard({ surfaceModule: 'game_3d::rusted_iron_surface', parameters, values })`)
// directly onto `KernelStandardSceneRenderer.registerCustomShader`.

import {
  buildForwardDepthPrepassCustomWgsl,
  buildKernel4BglCustomDeferredGbufferWgsl,
  buildKernel4BglCustomGBufferWgsl,
  buildKernel4BglCustomShadowCasterWgsl,
  buildKernel4BglCustomSurfaceWgsl,
  type KernelCustomMaterialLayoutEntry,
  type KernelResourceKey,
  type KernelSceneSource,
  type KernelStandardCustomShaderOptions,
  kernelLightWalkOpen,
} from '@forgeax/engine-render-kernel';
import { buildSurfaceV1PreambleWgsl, type SurfaceV1PreambleSwitches } from '@forgeax/engine-shader';
import type {
  MaterialAsset,
  MaterialParameter,
  MaterialRenderState,
  MaterialValue,
} from '@forgeax/engine-types';
import {
  buildMediumDynamicInputStubWgsl,
  buildSingleLayerMedium4BglOptions,
  isSingleLayerMediumMaterialAsset,
  MEDIUM_EXTRA_GROUP1_LAYOUT,
  readSingleLayerMediumModuleName,
} from './ecs-medium-surface-wgsl';

export interface MaterialManifestVariantLike {
  readonly definesKey?: string | undefined;
  readonly defines?: Readonly<Record<string, unknown>> | undefined;
  readonly composedWgsl?: string | undefined;
}

export interface MaterialManifestEntryLike {
  readonly composedWgsl?: string | undefined;
  readonly variants?: readonly MaterialManifestVariantLike[] | undefined;
}

export interface MaterialArtifactLike {
  readonly source?: string | undefined;
  readonly bytes?: Uint8Array | undefined;
  readonly digest?: string | undefined;
  readonly metadata?:
    | {
        readonly templateIdentity?: string | undefined;
        readonly module?: string | undefined;
        readonly backend?: string | undefined;
        readonly capability?: string | undefined;
      }
    | undefined;
  readonly program?: { readonly source?: string | undefined } | undefined;
}

export interface ShaderSourceProviderLike {
  shaderTemplateSources?(): Readonly<Record<string, string>> | undefined;
  materialTemplateModuleSource?(moduleName: string): string | undefined;
  materialShaderManifestEntry?(identifier: string): MaterialManifestEntryLike | undefined;
  materialShaderIdentifiers?(): Iterable<string>;
  findMaterialArtifact?(
    identifier: string,
    purpose?: 'optional',
  ): { readonly ok: boolean; readonly value?: MaterialArtifactLike | undefined } | undefined;
  materialArtifact?(identifier: string): MaterialArtifactLike | undefined;
  entries?(): IterableIterator<{
    readonly identifier?: string | undefined;
    readonly name?: string | undefined;
    readonly wgsl?: string | undefined;
    readonly source?: string | undefined;
  }>;
}

export interface MaterialTemplateSourcesLike {
  readonly engine?: Readonly<Record<string, string>> | undefined;
  readonly project?: Readonly<Record<string, string>> | undefined;
}

export interface CustomTextureParamBinding {
  readonly binding: number;
  readonly name: string;
  readonly cubeView?: boolean | undefined;
}

export interface CustomSamplerParamBinding {
  readonly binding: number;
  readonly name: string;
}

export interface CustomSurfaceResolution {
  readonly customShaderKey: KernelResourceKey;
  readonly customShadowShaderKey?: KernelResourceKey | undefined;
  readonly customDepthPrepassShaderKey?: KernelResourceKey | undefined;
  readonly customScreenShadowShaderKey?: KernelResourceKey | undefined;
  readonly customGBufferShaderKey?: KernelResourceKey | undefined;
  readonly customDeferredGbufferShaderKey?: KernelResourceKey | undefined;
  readonly customVelocityShaderKey?: KernelResourceKey | undefined;
  readonly forwardOnlyInDeferred?: boolean | undefined;
  readonly extraParams: Float32Array;
  readonly skinned?: boolean | undefined;
  readonly customTextureParams?: readonly CustomTextureParamBinding[] | undefined;
  readonly customSamplerParams?: readonly CustomSamplerParamBinding[] | undefined;
  readonly preserveAuthoredAlpha?: boolean | undefined;
  readonly requiresSceneBackdrop?: boolean | undefined;
  readonly isSingleLayerMedium?: boolean | undefined;
  readonly compiledWgsl?: string | undefined;
  readonly surfaceModule?: string | undefined;
}

function hashWgslSource(source: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < source.length; i++) {
    const ch = source.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ ((ch + i) & 0xffff), 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}

const DEFAULT_STANDARD_SURFACE_MODULES = new Set([
  '',
  'forgeax::standard_surface',
  'forgeax_material::standard_surface',
  'forgeax::default_standard_surface',
  'forgeax_material::default_standard_surface',
  'forgeax::default-standard-pbr',
]);

interface PackedParamSlot {
  readonly name: string;
  readonly wgslType: string;
  readonly slotIndex: number;
  readonly components: number;
  readonly kind: 'f32' | 'i32' | 'u32';
  readonly defaultValue?: MaterialValue | undefined;
}

function classifyParamType(type: string):
  | {
      readonly wgslType: string;
      readonly components: number;
      readonly kind: 'f32' | 'i32' | 'u32';
    }
  | undefined {
  switch (type) {
    case 'f32':
    case 'float':
      return { wgslType: 'f32', components: 1, kind: 'f32' };
    case 'i32':
    case 'int':
      return { wgslType: 'i32', components: 1, kind: 'i32' };
    case 'u32':
    case 'uint':
      return { wgslType: 'u32', components: 1, kind: 'u32' };
    case 'vec2':
    case 'vec2<f32>':
      return { wgslType: 'vec2<f32>', components: 2, kind: 'f32' };
    case 'vec3':
    case 'vec3<f32>':
      return { wgslType: 'vec3<f32>', components: 3, kind: 'f32' };
    case 'vec4':
    case 'vec4<f32>':
    case 'color':
      return { wgslType: 'vec4<f32>', components: 4, kind: 'f32' };
    default:
      return undefined;
  }
}

function buildParamSlots(
  parameters: readonly MaterialParameter[] | undefined,
  wgslSource?: string | undefined,
): readonly PackedParamSlot[] {
  if (parameters === undefined || parameters.length === 0) return [];
  let referenced: Set<string> | undefined;
  if (wgslSource !== undefined) {
    referenced = new Set<string>();
    const re = /(?<![.\w])material\.([A-Za-z_][A-Za-z0-9_]*)/g;
    for (const m of wgslSource.matchAll(re)) {
      if (m[1] !== undefined) referenced.add(m[1]);
    }
  }
  const slots: PackedParamSlot[] = [];
  for (const param of parameters) {
    if (referenced !== undefined && referenced.size > 0 && !referenced.has(param.name)) continue;
    const info = classifyParamType(param.type);
    if (info === undefined) continue;
    slots.push({
      name: param.name,
      wgslType: info.wgslType,
      slotIndex: slots.length,
      components: info.components,
      kind: info.kind,
      defaultValue: (param as { readonly default?: MaterialValue | undefined }).default,
    });
  }
  return slots;
}

function packParamValues(
  slots: readonly PackedParamSlot[],
  values: Readonly<Record<string, MaterialValue | null | undefined>>,
): Float32Array {
  const vec4Count = Math.max(1, slots.length);
  const out = new Float32Array(vec4Count * 4);
  for (const slot of slots) {
    const base = slot.slotIndex * 4;
    const raw = values[slot.name] ?? slot.defaultValue;
    if (typeof raw === 'number' && Number.isFinite(raw)) {
      out[base] = raw;
      continue;
    }
    if (raw !== null && raw !== undefined && typeof raw === 'object' && 'length' in raw) {
      const arr = raw as ArrayLike<number>;
      const count = Math.min(slot.components, arr.length);
      for (let i = 0; i < count; i++) {
        out[base + i] = Number(arr[i] ?? 0);
      }
      if (slot.components === 4 && arr.length === 3) {
        out[base + 3] = 1;
      }
    }
  }
  return out;
}

function buildDefinesKey(defines: Readonly<Record<string, unknown>> | undefined): string {
  if (defines === undefined) return '';
  const keys = Object.keys(defines).sort();
  if (keys.length === 0) return '';
  return keys.map((k) => `${k}=${String(defines[k])}`).join(',');
}

function readProgramDefines(
  asset: MaterialAsset,
  passIndex = 0,
): Readonly<Record<string, unknown>> | undefined {
  const passes = 'passes' in asset ? asset.passes : undefined;
  const program = passes?.[passIndex]?.program as
    | { readonly defines?: Readonly<Record<string, unknown>> | undefined }
    | undefined;
  return program?.defines;
}

function selectManifestVariantWgsl(
  entry: MaterialManifestEntryLike,
  definesKey: string,
): string | undefined {
  if (definesKey.length > 0 && entry.variants !== undefined) {
    for (const variant of entry.variants) {
      if (
        (variant.definesKey === definesKey || buildDefinesKey(variant.defines) === definesKey) &&
        typeof variant.composedWgsl === 'string' &&
        variant.composedWgsl.length > 0
      ) {
        return variant.composedWgsl;
      }
    }
  }
  if (typeof entry.composedWgsl === 'string' && entry.composedWgsl.length > 0) {
    return entry.composedWgsl;
  }
  const first = entry.variants?.[0]?.composedWgsl;
  return typeof first === 'string' && first.length > 0 ? first : undefined;
}

function readArtifactWgsl(art: MaterialArtifactLike | undefined): string | undefined {
  if (art === undefined) return undefined;
  if (typeof art.source === 'string' && art.source.length > 0) return art.source;
  const progSrc = art.program?.source;
  return typeof progSrc === 'string' && progSrc.length > 0 ? progSrc : undefined;
}

function hasExactImportPath(code: string, moduleName: string): boolean {
  const escaped = moduleName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^\\s*#define_import_path\\s+${escaped}(?:\\s|$)`, 'm').test(code);
}

function readNonLazyEntrySource(entry: {
  readonly wgsl?: string | undefined;
  readonly source?: string | undefined;
}): string | undefined {
  if (typeof entry.source === 'string' && entry.source.length > 0) return entry.source;
  const desc = Object.getOwnPropertyDescriptor(entry, 'wgsl');
  if (desc !== undefined && desc.get === undefined && typeof desc.value === 'string') {
    return desc.value;
  }
  return undefined;
}

function extractCookedSurfaceModuleWgsl(
  cookedArtifactKey: string | undefined,
  shaderRegistry: ShaderSourceProviderLike | undefined,
): string | undefined {
  if (cookedArtifactKey === undefined || shaderRegistry === undefined) return undefined;
  const composed = resolveSurfaceModuleWgsl(cookedArtifactKey, shaderRegistry);
  if (composed === undefined) return undefined;
  const evalMatch = /\bfn\s+evaluate_surface(X_naga_oil_mod_[A-Za-z0-9_]+)?\s*\(/.exec(composed);
  if (evalMatch === null) return undefined;
  const modSuffix = evalMatch[1] ?? '';
  const chunks: string[] = [];
  if (modSuffix.length > 0) {
    const escapedSuffix = modSuffix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const constRe = new RegExp(`^\\s*const\\s+[A-Za-z_][A-Za-z0-9_]*${escapedSuffix}[^;]*;`, 'gm');
    for (const m of composed.matchAll(constRe)) {
      chunks.push(m[0].trim());
    }
    const structRe = new RegExp(`\\bstruct\\s+[A-Za-z_][A-Za-z0-9_]*${escapedSuffix}\\s*\\{`, 'g');
    for (const m of composed.matchAll(structRe)) {
      const start = m.index ?? 0;
      const brace = composed.indexOf('{', start);
      const block = brace >= 0 ? extractBalancedBlock(composed, brace) : undefined;
      if (block !== undefined) chunks.push(composed.slice(start, block.endIdx));
    }
    const fnRe = new RegExp(`\\bfn\\s+[A-Za-z_][A-Za-z0-9_]*${escapedSuffix}\\s*\\(`, 'g');
    for (const m of composed.matchAll(fnRe)) {
      const start = m.index ?? 0;
      const brace = composed.indexOf('{', start);
      const block = brace >= 0 ? extractBalancedBlock(composed, brace) : undefined;
      if (block !== undefined) chunks.push(composed.slice(start, block.endIdx));
    }
  } else {
    const start = evalMatch.index;
    const brace = composed.indexOf('{', start);
    const block = brace >= 0 ? extractBalancedBlock(composed, brace) : undefined;
    if (block !== undefined) chunks.push(composed.slice(start, block.endIdx));
  }
  if (chunks.length === 0) return undefined;
  let extracted = chunks.join('\n');
  if (modSuffix.length > 0) {
    extracted = extracted.replaceAll(modSuffix, '');
  }
  extracted = extracted
    .replace(/\bSurfaceInputX_naga_oil_mod_[A-Za-z0-9_]+\b/g, 'SurfaceInput')
    .replace(/\bSurfaceDataX_naga_oil_mod_[A-Za-z0-9_]+\b/g, 'SurfaceData')
    .replace(/\bSurfaceVertexInputX_naga_oil_mod_[A-Za-z0-9_]+\b/g, 'SurfaceVertexInput')
    .replace(/\bSurfaceVertexX_naga_oil_mod_[A-Za-z0-9_]+\b/g, 'SurfaceVertex')
    .replace(/\bsurfaceVertexX_naga_oil_mod_[A-Za-z0-9_]+\b/g, 'surfaceVertex')
    .replace(
      /\bSingleLayerMediumSurfaceInputX_naga_oil_mod_[A-Za-z0-9_]+\b/g,
      'SingleLayerMediumSurfaceInput',
    )
    .replace(
      /\bSingleLayerMediumSurfaceDataX_naga_oil_mod_[A-Za-z0-9_]+\b/g,
      'SingleLayerMediumSurfaceData',
    )
    .replace(/\bread_([A-Za-z0-9_]+)X_naga_oil_mod_[A-Za-z0-9_]+\b/g, 'read_$1')
    .replace(/\bsurfaceGeometryNormalX_naga_oil_mod_[A-Za-z0-9_]+\b/g, 'surfaceGeometryNormal')
    .replace(/\bsurfaceEmissionOnlyX_naga_oil_mod_[A-Za-z0-9_]+\b/g, 'surfaceEmissionOnly')
    .replace(/\bmaterialX_naga_oil_mod_[A-Za-z0-9_]+\b/g, 'material');
  return extracted;
}

function resolveSurfaceModuleWgsl(
  moduleName: string,
  shaderRegistry: ShaderSourceProviderLike | undefined,
  definesKey = '',
): string | undefined {
  if (shaderRegistry === undefined) return undefined;
  const admittedSource = shaderRegistry.materialTemplateModuleSource?.(moduleName);
  if (typeof admittedSource === 'string' && admittedSource.length > 0) return admittedSource;
  const templates = shaderRegistry.shaderTemplateSources?.();
  if (templates !== undefined) {
    const direct = templates[moduleName];
    if (typeof direct === 'string' && direct.length > 0) return direct;
  }
  const manifestEntry = shaderRegistry.materialShaderManifestEntry?.(moduleName);
  if (manifestEntry !== undefined) {
    const wgsl = selectManifestVariantWgsl(manifestEntry, definesKey);
    if (wgsl !== undefined) return wgsl;
  }
  const artifactRes = shaderRegistry.findMaterialArtifact?.(moduleName, 'optional');
  if (artifactRes?.ok === true) {
    const wgsl = readArtifactWgsl(artifactRes.value);
    if (wgsl !== undefined) return wgsl;
  }
  const directArt = readArtifactWgsl(shaderRegistry.materialArtifact?.(moduleName));
  if (directArt !== undefined) return directArt;

  if (typeof shaderRegistry.entries === 'function') {
    for (const entry of shaderRegistry.entries()) {
      if (entry.identifier === moduleName || entry.name === moduleName) {
        const matched = entry.wgsl ?? entry.source;
        if (typeof matched === 'string' && matched.length > 0) return matched;
        continue;
      }
      // Never evaluate lazy ManifestEntry.wgsl getters on unmatched entries (triggers ~100ms
      // naga_oil compilation per entry across ~100 engine shaders = ~10s draw0 stall).
      const eager = readNonLazyEntrySource(entry);
      if (eager !== undefined && hasExactImportPath(eager, moduleName)) return eager;
    }
  }
  return undefined;
}

function stripModuleDirectives(wgsl: string): string {
  return wgsl
    .split('\n')
    .filter((line) => {
      const trimmed = line.trimStart();
      return !trimmed.startsWith('#define_import_path') && !trimmed.startsWith('#import');
    })
    .join('\n');
}

function rewriteMaterialParamAccess(wgsl: string): string {
  return wgsl.replace(/(?<![.\w])material\./g, '_fx_surface_params().');
}

function buildParamsStructAndUnpackerWgsl(slots: readonly PackedParamSlot[]): string {
  if (slots.length === 0) {
    return RENDER_WGSL_ASSETS['kernel__ecs_custom_surface_sync/001'];
  }
  const fields: string[] = [];
  const exprs: string[] = [];
  for (const slot of slots) {
    fields.push(`  ${slot.name}: ${slot.wgslType},`);
    const v = `u_mat.extra[${slot.slotIndex}]`;
    if (slot.components === 1) {
      exprs.push(
        slot.kind === 'i32'
          ? `i32(${v}.x)`
          : slot.kind === 'u32'
            ? `u32(max(${v}.x, 0.0))`
            : `${v}.x`,
      );
    } else if (slot.components === 2) {
      exprs.push(`${v}.xy`);
    } else if (slot.components === 3) {
      exprs.push(`${v}.xyz`);
    } else {
      exprs.push(v);
    }
  }
  return RENDER_WGSL_ASSETS['kernel__ecs_custom_surface_sync/002']
    .replaceAll('__FX_RTPL_0__', String(fields.join('\n')))
    .replaceAll('__FX_RTPL_1__', String(exprs.join(',\n    ')));
}

function detectSurfaceAssetSkinned(asset: MaterialAsset): boolean {
  if ((asset as { readonly skinned?: boolean }).skinned === true) return true;
  const sw = (asset as { readonly staticSwitches?: Record<string, unknown> }).staticSwitches;
  if (sw?.skinned === true) return true;
  const passes = 'passes' in asset ? asset.passes : undefined;
  return (passes?.[0]?.program?.module ?? '').includes('skin');
}

function readSurfacePreambleSwitches(asset: MaterialAsset): SurfaceV1PreambleSwitches {
  const sw = (asset as { readonly staticSwitches?: Record<string, unknown> }).staticSwitches;
  return {
    eye: sw?.eye === true,
    hair: sw?.hair === true,
    thinTranslucent: sw?.thinTranslucent === true,
    subsurface: sw?.subsurface === true || sw?.preintegratedSkin === true,
  };
}

function detectReferencedExtraUvs(wgsl: string): readonly number[] {
  const out: number[] = [];
  for (let k = 1; k <= 7; k++) {
    if (new RegExp(`\\binput\\.uv${k}\\b`).test(wgsl)) out.push(k);
  }
  return out;
}

function buildSurfaceV1FsHookWgsl(
  extraUvs: readonly number[],
  hasDeformVertex: boolean,
  skinnedBasisVaryings: boolean,
): string {
  const uvExprs: string[] = ['mat_uv'];
  const extraSet = new Set(extraUvs);
  for (let k = 1; k <= 7; k++) {
    uvExprs.push(hasDeformVertex && extraSet.has(k) ? `in._fx_uv${k}` : 'mat_uv');
  }
  const basisWgsl = skinnedBasisVaryings
    ? '  let _fx_obj_to_world = mat3x3<f32>(in._fx_wc0, in._fx_wc1, in._fx_wc2);'
    : '  let _fx_obj_m = s_objects[in.obj_meta.w].world;\n  let _fx_obj_to_world = mat3x3<f32>(_fx_obj_m[0].xyz, _fx_obj_m[1].xyz, _fx_obj_m[2].xyz);';
  return `
  let _fx_view_dir = normalize(u_view.camera_pos_exposure.xyz - in.world_pos);
  let _fx_uv_fp = vec4<f32>(duv_dx, duv_dy);
  let _fx_mip_bias = clamp(bitcast<f32>(u_view.view_flags.z), -16.0, 15.99);
${basisWgsl}
  let _fx_in = SurfaceInput(
    in.local_pos,
    in.world_pos,
    geom_n,
    raw_n,
    in.world_t,
    _fx_view_dir,
    ${uvExprs.join(',\n    ')},
    vec4<f32>(in.v_color, in.v_alpha),
    is_front,
    _fx_uv_fp,
    _fx_uv_fp,
    _fx_obj_to_world,
    _fx_frame_time,
    _fx_mip_bias,
  );
  let _fx_surf = evaluate_surface(_fx_in);
  base = max(_fx_surf.baseColor, vec3<f32>(0.0));
  let _fx_sn_len = length(_fx_surf.normalWS);
  n = select(n, _fx_surf.normalWS / _fx_sn_len, _fx_sn_len > 1e-5);
  metallic = clamp(_fx_surf.metallic, 0.0, 1.0);
  roughness = clamp(_fx_surf.roughness, 0.045, 1.0);
  emissive = max(_fx_surf.emissive, vec3<f32>(0.0));
  ao = clamp(_fx_surf.occlusion, 0.0, 1.0);
  alpha = clamp(_fx_surf.opacity, 0.0, 1.0);
  if (_fx_surf.alphaClipThreshold > 0.0) {
    alpha_cutoff = _fx_surf.alphaClipThreshold;
  }
`;
}

function rewriteUniformFallbackParamRefs(wgsl: string): string {
  return wgsl
    .replace(/\bu_mat\.extra\b/g, 'u_custom_params.extra')
    .replace(/\bu_mat\.albedo\b/g, 'u_draw.albedo')
    .replace(/\bu_mat\.emissive_occ\b/g, 'u_draw.emissive_occ')
    .replace(/\bu_mat\.pbr_params\b/g, 'u_draw.pbr_params');
}

function buildUniformSurfaceV1FsHookWgsl(
  extraUvs: readonly number[],
  hasDeformVertex: boolean,
  skinnedBasisVaryings: boolean,
  timeExpr: string,
): string {
  const uvExprs: string[] = ['mat_uv'];
  const extraSet = new Set(extraUvs);
  for (let k = 1; k <= 7; k++) {
    uvExprs.push(hasDeformVertex && extraSet.has(k) ? `in._fx_uv${k}` : 'mat_uv');
  }
  const basisWgsl = skinnedBasisVaryings
    ? '  let _fx_obj_to_world = mat3x3<f32>(in._fx_wc0, in._fx_wc1, in._fx_wc2);'
    : '  let _fx_obj_to_world = mat3x3<f32>(u_draw.world[0].xyz, u_draw.world[1].xyz, u_draw.world[2].xyz);';
  return `  let _fx_frame_time = ${timeExpr};
  let _fx_view_dir = normalize(u_scene.camera_pos_exposure.xyz - in.world_pos);
  let _fx_uv_fp = vec4<f32>(duv_dx, duv_dy);
  let _fx_mip_bias = surface_mip_bias;
${basisWgsl}
  let _fx_in = SurfaceInput(
    in.local_pos,
    in.world_pos,
    geom_n,
    raw_n,
    in.world_t,
    _fx_view_dir,
    ${uvExprs.join(',\n    ')},
    in.v_color,
    is_front,
    _fx_uv_fp,
    _fx_uv_fp,
    _fx_obj_to_world,
    _fx_frame_time,
    _fx_mip_bias,
  );
  let _fx_surf = evaluate_surface(_fx_in);
  base = max(_fx_surf.baseColor, vec3<f32>(0.0));
  let _fx_sn_len = length(_fx_surf.normalWS);
  n = select(n, _fx_surf.normalWS / _fx_sn_len, _fx_sn_len > 1e-5);
  metallic = clamp(_fx_surf.metallic, 0.0, 1.0);
  roughness = clamp(_fx_surf.roughness, 0.045, 1.0);
  emissive = max(_fx_surf.emissive, vec3<f32>(0.0));
  ao = clamp(_fx_surf.occlusion, 0.0, 1.0);
  alpha = clamp(_fx_surf.opacity, 0.0, 1.0);
  if (_fx_surf.alphaClipThreshold > 0.0) {
    alpha_cutoff = _fx_surf.alphaClipThreshold;
  }`;
}

const UNIFORM_SURFACE_V1_FINISH_HOOK_WGSL = `  let _fx_lighting = SurfaceLighting(
    ambient + direct + emissive_out,
    direct,
    vec3<f32>(0.0),
    ambient,
    vec3<f32>(0.0),
    emissive_out,
  );
  ambient = finish_surface(_fx_in, _fx_surf, _fx_lighting);
  direct = vec3<f32>(0.0);
  emissive_out = vec3<f32>(0.0);`;

const SURFACE_V1_FINISH_PRE_LOOP_WGSL = `  var _fx_direct_diffuse = vec3<f32>(0.0);
  var _fx_direct_specular = vec3<f32>(0.0);
  var _fx_prev_direct = vec3<f32>(0.0);`;

const SURFACE_V1_FINISH_DELTA_WGSL = `      let _fx_d_tot = max(direct - _fx_prev_direct, vec3<f32>(0.0));
      _fx_prev_direct = direct;
      let _fx_ndotl = max(dot(n, l), 0.0);
      let _fx_diff_est = (vec3<f32>(1.0) - f0_dielectric) * (1.0 - metallic) * (1.0 - transmission) * base * (1.0 / PI) * _fx_ndotl * radiance;
      let _fx_diff_step = min(_fx_d_tot, _fx_diff_est);
      _fx_direct_diffuse = _fx_direct_diffuse + _fx_diff_step;
      _fx_direct_specular = _fx_direct_specular + max(_fx_d_tot - _fx_diff_step, vec3<f32>(0.0));`;

const SURFACE_V1_FINISH_HOOK_WGSL = `  let _fx_full_color = outgoing_lit + sheen_direct + sheen_indirect + emissive_out;
  let _fx_lighting = SurfaceLighting(
    _fx_full_color,
    _fx_direct_diffuse,
    _fx_direct_specular + sheen_direct,
    indirect_diffuse,
    indirect_specular + sheen_indirect,
    emissive_out,
  );
  outgoing_lit = finish_surface(_fx_in, _fx_surf, _fx_lighting);
  sheen_direct = vec3<f32>(0.0);
  sheen_indirect = vec3<f32>(0.0);
  emissive_out = vec3<f32>(0.0);`;

export function readCustomSurfaceModuleName(asset: MaterialAsset): string | undefined {
  const directSurface = (
    asset as { readonly surface?: { readonly module?: string | undefined } | undefined }
  ).surface?.module;
  if (typeof directSurface === 'string' && !DEFAULT_STANDARD_SURFACE_MODULES.has(directSurface)) {
    return directSurface;
  }
  const passes = 'passes' in asset ? asset.passes : undefined;
  const slots = (
    passes?.[0]?.program as { readonly moduleSlots?: Readonly<Record<string, string>> } | undefined
  )?.moduleSlots;
  const surface = slots?.surface;
  if (typeof surface !== 'string' || DEFAULT_STANDARD_SURFACE_MODULES.has(surface)) {
    return undefined;
  }
  return surface;
}

const SPRITE_LIT_SHADER_KEY = 'ecs:sprite-lit';

const SPRITE_LIT_FS_WGSL = /* wgsl */ `
  var _sl_lit = vec3<f32>(0.0);
${kernelLightWalkOpen('_sl_i', '_sl_light', 'in.world_pos')}
    if ((in.obj_meta.y & _sl_light.flags_meta.w) == 0u) {
      continue;
    }
    let _sl_kind = _sl_light.flags_meta.x;
    var _sl_atten = 1.0;
    if (_sl_kind == 1u || _sl_kind == 2u) {
      let _sl_to = _sl_light.position_range.xyz - in.world_pos;
      let _sl_d2 = max(dot(_sl_to, _sl_to), 0.0025);
      let _sl_d = sqrt(_sl_d2);
      let _sl_l = _sl_to / _sl_d;
      let _sl_decay = _sl_light.extra.y;
      _sl_atten = select(1.0 / pow(_sl_d, _sl_decay), 1.0 / _sl_d2, abs(_sl_decay - 2.0) < 1e-4);
      let _sl_rng = _sl_light.position_range.w;
      if (_sl_rng > 0.0 && _sl_rng < 1e8) {
        let _sl_ratio = _sl_d / _sl_rng;
        let _sl_win = clamp(1.0 - _sl_ratio * _sl_ratio * _sl_ratio * _sl_ratio, 0.0, 1.0);
        _sl_atten = _sl_atten * _sl_win * _sl_win;
      }
      if (_sl_kind == 2u) {
        let _sl_sdir = normalize(_sl_light.direction_intensity.xyz);
        let _sl_cos = dot(-_sl_l, _sl_sdir);
        let _sl_outer = _sl_light.color_outer_cos.w;
        let _sl_inner = max(_sl_outer + 0.001, _sl_light.extra.x);
        let _sl_t = clamp((_sl_cos - _sl_outer) / max(_sl_inner - _sl_outer, 1e-4), 0.0, 1.0);
        _sl_atten = _sl_atten * _sl_t * _sl_t * (3.0 - 2.0 * _sl_t);
      }
    }
    _sl_lit = _sl_lit + base * _sl_light.color_outer_cos.rgb * _sl_light.direction_intensity.w * _sl_atten;
  }
  base = clamp(_sl_lit, vec3<f32>(0.0), vec3<f32>(1.0));
  alpha = clamp(tex.a * u_mat.albedo.a * in.tint.a, 0.0, 1.0);
`;

const LEGACY_FS_HELPERS_WGSL = RENDER_WGSL_ASSETS['kernel__ecs_custom_surface_sync/003'];

const LEGACY_TBN_HELPER_WGSL = RENDER_WGSL_ASSETS['kernel__ecs_custom_surface_sync/004'];

const LEGACY_SPHERICAL_MAP_HELPER_WGSL = RENDER_WGSL_ASSETS['kernel__ecs_custom_surface_sync/005'];

function readCustomPassModuleName(asset: MaterialAsset, passIndex = 0): string | undefined {
  const passes = 'passes' in asset ? asset.passes : undefined;
  const mod = passes?.[passIndex]?.program?.module;
  if (typeof mod !== 'string' || mod.length === 0) return undefined;
  if (mod.startsWith('forgeax::') || mod.startsWith('forgeax_material::')) return undefined;
  return mod;
}

function isDefineTruthy(
  defines: Readonly<Record<string, unknown>> | undefined,
  name: string,
): boolean {
  if (defines === undefined || !(name in defines)) return false;
  const val = defines[name];
  return val !== false && val !== 0 && val !== undefined && val !== null && val !== '';
}

function stripPreprocessorIfdefBlocks(
  src: string,
  defines?: Readonly<Record<string, unknown>>,
): string {
  const lines = src.split('\n');
  const out: string[] = [];
  const stack: boolean[] = [];
  for (const line of lines) {
    const t = line.trim();
    if (t.startsWith('#ifdef ')) {
      const active = isDefineTruthy(defines, t.slice(7).trim());
      stack.push((stack[stack.length - 1] ?? true) && active);
      continue;
    }
    if (t.startsWith('#ifndef ')) {
      const active = !isDefineTruthy(defines, t.slice(8).trim());
      stack.push((stack[stack.length - 1] ?? true) && active);
      continue;
    }
    if (t.startsWith('#else')) {
      if (stack.length > 0) {
        const parent = stack.length >= 2 ? (stack[stack.length - 2] ?? true) : true;
        stack[stack.length - 1] = parent && !(stack[stack.length - 1] ?? false);
      }
      continue;
    }
    if (t.startsWith('#endif')) {
      stack.pop();
      continue;
    }
    if (stack.length === 0 || stack[stack.length - 1] === true) out.push(line);
  }
  return out.join('\n');
}

function extractBalancedBlock(
  src: string,
  openIdx: number,
): { readonly body: string; readonly endIdx: number } | undefined {
  let depth = 0;
  for (let i = openIdx; i < src.length; i++) {
    const ch = src[i];
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return { body: src.slice(openIdx + 1, i), endIdx: i + 1 };
    }
  }
  return undefined;
}

const SKIPPED_LEGACY_STRUCTS = new Set([
  'Input',
  'VsIn',
  'VsOut',
  'VertexOut',
  'MaterialParameters',
]);

function extractLegacyHelperFunctions(src: string): string {
  const helpers: string[] = [];
  for (const m of src.matchAll(/^\s*const\s+([A-Za-z_][A-Za-z0-9_]*)[^;]*;/gm)) {
    if (m[1] === 'PI') continue;
    helpers.push(m[0].trim());
  }
  for (const m of src.matchAll(/\bstruct\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{/g)) {
    const name = m[1] ?? '';
    if (SKIPPED_LEGACY_STRUCTS.has(name) || name.includes('X_naga_oil_mod_')) continue;
    const start = m.index ?? 0;
    const brace = src.indexOf('{', start);
    if (brace < 0) continue;
    const block = extractBalancedBlock(src, brace);
    if (block === undefined) continue;
    if (/@(?:location|builtin)\s*\(/.test(block.body)) continue;
    helpers.push(src.slice(start, block.endIdx));
  }
  const fnRe = /\bfn\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/g;
  for (const m of src.matchAll(fnRe)) {
    const name = m[1];
    if (name === 'vs_main' || name === 'fs_main' || name === 'fs_main_hdr') continue;
    const start = m.index ?? 0;
    const prefix = src.slice(Math.max(0, start - 64), start);
    if (/@(?:vertex|fragment|compute)\b/.test(prefix)) continue;
    const brace = src.indexOf('{', start);
    if (brace < 0) continue;
    const block = extractBalancedBlock(src, brace);
    if (block === undefined) continue;
    const fnText = src.slice(start, block.endIdx);
    if (/\b(?:View|Mesh|view|meshes)X_naga_oil_mod_/.test(fnText)) continue;
    helpers.push(fnText);
  }
  return helpers.join('\n');
}

function inferSlotsFromValues(asset: MaterialAsset, body: string): readonly PackedParamSlot[] {
  const explicit = buildParamSlots(asset.parameters);
  if (explicit.length > 0) return explicit;
  const values = asset.values ?? {};
  const seen = new Set<string>();
  const slots: PackedParamSlot[] = [];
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

function rewriteMaterialSlotAccess(src: string, slots: readonly PackedParamSlot[]): string {
  let out = src.replace(/\bmaterial\.baseColor\b/g, 'u_mat.albedo');
  for (const slot of slots) {
    if (slot.name === 'baseColor') continue;
    const accessor =
      slot.components === 1
        ? `u_mat.extra[${slot.slotIndex}].x`
        : slot.components === 2
          ? `u_mat.extra[${slot.slotIndex}].xy`
          : slot.components === 3
            ? `u_mat.extra[${slot.slotIndex}].xyz`
            : `u_mat.extra[${slot.slotIndex}]`;
    out = out.replace(new RegExp(`\\bmaterial\\.${slot.name}\\b`, 'g'), accessor);
  }
  return out;
}

function extractFirstParamName(paramList: string): string {
  const match =
    /^\s*(?:@[A-Za-z_][A-Za-z0-9_]*(?:\([^)]*\))?\s+)*([A-Za-z_][A-Za-z0-9_]*)\s*:/.exec(paramList);
  return match?.[1] ?? 'in';
}

function rewriteLegacyFragmentBody(
  body: string,
  slots: readonly PackedParamSlot[],
  paramName = 'in',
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

function buildLegacyUvPrelude(rewrittenBody: string, slots: readonly PackedParamSlot[]): string {
  let prelude = '';
  if (/\b_fx_bc_uv\b/.test(rewrittenBody)) {
    const bcSlot = slots.find((s) => s.name === 'baseColorUvTransform');
    const expr =
      bcSlot !== undefined
        ? `_fx_uv * u_mat.extra[${bcSlot.slotIndex}].zw + u_mat.extra[${bcSlot.slotIndex}].xy`
        : '_fx_uv';
    prelude += `  let _fx_bc_uv = ${expr};\n`;
  }
  if (/\b_fx_n_uv\b/.test(rewrittenBody)) {
    const nSlot = slots.find((s) => s.name === 'normalUvTransform');
    const expr =
      nSlot !== undefined
        ? `_fx_uv * u_mat.extra[${nSlot.slotIndex}].zw + u_mat.extra[${nSlot.slotIndex}].xy`
        : '_fx_uv';
    prelude += `  let _fx_n_uv = ${expr};\n`;
  }
  return prelude;
}

interface LegacyCustomVertexInfo {
  readonly helperWgsl: string;
  readonly vsClipOverrideWgsl: string;
}

function rewriteCustomVertexParams(body: string, paramList: string): string {
  if (!paramList.includes('@location(')) {
    const paramName = extractFirstParamName(paramList);
    const p = paramName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return body
      .replace(new RegExp(`\\b${p}\\.pos\\b`, 'g'), '_fx_vs_pos')
      .replace(new RegExp(`\\b${p}\\.position\\b`, 'g'), '_fx_vs_pos')
      .replace(new RegExp(`\\b${p}\\.normal\\b`, 'g'), '_fx_vs_normal')
      .replace(new RegExp(`\\b${p}\\.uv\\b`, 'g'), '_fx_vs_uv');
  }
  let out = body;
  for (const m of paramList.matchAll(
    /@location\s*\(\s*(\d+)\s*\)\s*([A-Za-z_][A-Za-z0-9_]*)\s*:/g,
  )) {
    const loc = Number(m[1]);
    const name = m[2];
    if (name === undefined) continue;
    const replacement =
      loc === 0 ? '_fx_vs_pos' : loc === 1 ? '_fx_vs_normal' : loc === 2 ? '_fx_vs_uv' : undefined;
    if (replacement === undefined) continue;
    const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(`(?<!\\.)\\b${esc}\\b`, 'g'), replacement);
  }
  return out;
}

function extractBalancedParens(
  src: string,
  openIdx: number,
): { readonly body: string; readonly endIdx: number } | undefined {
  let depth = 0;
  for (let i = openIdx; i < src.length; i++) {
    const ch = src[i];
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) return { body: src.slice(openIdx + 1, i), endIdx: i + 1 };
    }
  }
  return undefined;
}

function extractCustomClipVertex(
  cleaned: string,
  slots: readonly PackedParamSlot[],
  vertexEntry = 'vs_main',
): LegacyCustomVertexInfo | undefined {
  const escapedVs = vertexEntry.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const vsHead = new RegExp(`@vertex\\s+fn\\s+${escapedVs}\\s*\\(`).exec(cleaned);
  if (vsHead === null) return undefined;
  const params = extractBalancedParens(cleaned, vsHead.index + vsHead[0].length - 1);
  if (params === undefined) return undefined;
  const tailSlice = cleaned.slice(params.endIdx);
  const directPosTail = /^\s*->\s*@builtin\s*\(\s*position\s*\)\s*vec4\s*<\s*f32\s*>\s*\{/.exec(
    tailSlice,
  );
  if (directPosTail !== null) {
    const braceIdx = params.endIdx + directPosTail[0].length - 1;
    const vsBlock = extractBalancedBlock(cleaned, braceIdx);
    if (vsBlock === undefined) return undefined;
    if (
      /\b(?:worldViewProj|viewProj|meshes(?:X_naga_oil_mod_[A-Za-z0-9_]+)?)\b/.test(vsBlock.body)
    ) {
      return undefined;
    }
    const rewrittenBody = rewriteCustomVertexParams(
      rewriteMaterialSlotAccess(vsBlock.body, slots),
      params.body,
    );
    return {
      helperWgsl: RENDER_WGSL_ASSETS['kernel__ecs_custom_surface_sync/006'].replaceAll(
        '__FX_RTPL_0__',
        String(rewrittenBody),
      ),
      vsClipOverrideWgsl: '  out.pos = _fx_legacy_vs(pos, normal, uv);',
    };
  }
  const tailMatch = /^\s*->\s*([A-Za-z_][A-Za-z0-9_]*)[^{]*\{/.exec(tailSlice);
  if (tailMatch === null) return undefined;
  const braceIdx = params.endIdx + tailMatch[0].length - 1;
  const vsBlock = extractBalancedBlock(cleaned, braceIdx);
  if (vsBlock === undefined) return undefined;
  // Standard camera-projected vertex shaders already match kernelPbrVertex; only override
  // clip-space / fullscreen vertex shaders that bypass view/mesh transforms.
  if (/\b(?:worldViewProj|viewProj|meshes(?:X_naga_oil_mod_[A-Za-z0-9_]+)?)\b/.test(vsBlock.body)) {
    return undefined;
  }
  const returnType = tailMatch[1] ?? 'VsOut';
  const positionOnly = returnType === 'VertexOut';
  const rewrittenBody = rewriteCustomVertexParams(
    rewriteMaterialSlotAccess(vsBlock.body, slots).replace(
      new RegExp(`\\b${returnType}\\b`, 'g'),
      '_FxLegacyVsOut',
    ),
    params.body,
  );
  if (positionOnly) {
    return {
      helperWgsl: RENDER_WGSL_ASSETS['kernel__ecs_custom_surface_sync/007'].replaceAll(
        '__FX_RTPL_0__',
        String(rewrittenBody),
      ),
      vsClipOverrideWgsl:
        '  let _fx_lvs = _fx_legacy_vs(pos, normal, uv);\n  out.pos = _fx_lvs.position;',
    };
  }
  return {
    helperWgsl: RENDER_WGSL_ASSETS['kernel__ecs_custom_surface_sync/008'].replaceAll(
      '__FX_RTPL_0__',
      String(rewrittenBody),
    ),
    vsClipOverrideWgsl:
      '  let _fx_lvs = _fx_legacy_vs(pos, normal, uv);\n  out.pos = _fx_lvs.clip;\n  out.uv = _fx_lvs.uv;',
  };
}

function buildLegacyShaderRenderOptions(
  renderState: MaterialRenderState | undefined,
  vertexEntry = 'vs_main',
  fragmentEntry = 'fs_main',
): {
  readonly options: KernelStandardCustomShaderOptions;
  readonly stateSig: string;
} {
  if (renderState === undefined) {
    return {
      options: { vertexEntryPoint: vertexEntry, fragmentEntryPoint: fragmentEntry },
      stateSig: `${vertexEntry}/${fragmentEntry}`,
    };
  }
  const cullMode = renderState.cullMode;
  const blendState = renderState.blend as GPUBlendState | undefined;
  const hasBlend = blendState !== undefined && blendState !== null;
  const effectiveDepthWrite =
    renderState.depthWriteEnabled !== undefined
      ? renderState.depthWriteEnabled
      : hasBlend
        ? false
        : undefined;
  const hasDepth = renderState.depthCompare !== undefined || effectiveDepthWrite !== undefined;
  const depthStencil = hasDepth
    ? {
        format: 'depth32float' as const,
        ...(renderState.depthCompare === undefined
          ? {}
          : {
              depthCompare:
                renderState.depthCompare === 'less'
                  ? 'greater'
                  : renderState.depthCompare === 'less-equal'
                    ? 'greater-equal'
                    : renderState.depthCompare,
            }),
        ...(effectiveDepthWrite === undefined ? {} : { depthWriteEnabled: effectiveDepthWrite }),
      }
    : undefined;
  const stateSig = [
    vertexEntry,
    fragmentEntry,
    cullMode ?? '',
    blendState !== undefined ? JSON.stringify(blendState) : '',
    renderState.depthCompare ?? '',
    effectiveDepthWrite === undefined ? '' : String(effectiveDepthWrite),
  ].join(':');
  return {
    options: {
      vertexEntryPoint: vertexEntry,
      fragmentEntryPoint: fragmentEntry,
      ...(cullMode === undefined ? {} : { cullMode }),
      ...(blendState === undefined ? {} : { blendState }),
      ...(depthStencil === undefined ? {} : { depthStencil }),
    },
    stateSig,
  };
}

const STANDARD_GROUP1_LAYOUT: readonly KernelCustomMaterialLayoutEntry[] = [
  { binding: 1, visibility: 'fragment', kind: 'texture-2d' },
  { binding: 2, visibility: 'fragment', kind: 'sampler-filtering' },
  { binding: 3, visibility: 'fragment', kind: 'texture-2d' },
  { binding: 4, visibility: 'fragment', kind: 'texture-2d' },
  { binding: 5, visibility: 'fragment', kind: 'texture-2d' },
  { binding: 6, visibility: 'fragment', kind: 'texture-2d' },
];

interface ExtraTextureParamLayout {
  readonly params: readonly CustomTextureParamBinding[];
  readonly wgsl: string;
  readonly layout: readonly KernelCustomMaterialLayoutEntry[];
  readonly sig: string;
}

const BUILTIN_2D_TEXTURE_PARAMS = new Set(['baseColorTexture', 'normalTexture', 'heightTexture']);

function classifyExtraTextureParam(
  type: string,
  name: string,
):
  | {
      readonly wgslType: string;
      readonly layoutKind: KernelCustomMaterialLayoutEntry['kind'];
      readonly cubeView?: boolean;
    }
  | undefined {
  if (type === 'texture' && !BUILTIN_2D_TEXTURE_PARAMS.has(name)) {
    return { wgslType: 'texture_2d<f32>', layoutKind: 'texture-2d' };
  }
  if (type === 'texture_3d') return { wgslType: 'texture_3d<f32>', layoutKind: 'texture-3d' };
  if (type === 'texture_2d_array') {
    return { wgslType: 'texture_2d_array<f32>', layoutKind: 'texture-2d-array' };
  }
  if (type === 'texture_cube') {
    return { wgslType: 'texture_cube<f32>', layoutKind: 'texture-cube', cubeView: true };
  }
  return undefined;
}

function buildExtraTextureParamLayout(
  parameters: readonly MaterialParameter[] | undefined,
): ExtraTextureParamLayout | undefined {
  if (parameters === undefined || parameters.length === 0) return undefined;
  const params: CustomTextureParamBinding[] = [];
  const wgslLines: string[] = [];
  const layout: KernelCustomMaterialLayoutEntry[] = [...STANDARD_GROUP1_LAYOUT];
  let nextBinding = 7;
  for (const param of parameters) {
    const info = classifyExtraTextureParam(param.type, param.name);
    if (info === undefined) continue;
    const texBinding = nextBinding++;
    const smpBinding = nextBinding++;
    params.push({
      binding: texBinding,
      name: param.name,
      ...(info.cubeView === true ? { cubeView: true } : {}),
    });
    wgslLines.push(`@group(1) @binding(${texBinding}) var ${param.name}: ${info.wgslType};`);
    wgslLines.push(`@group(1) @binding(${smpBinding}) var ${param.name}_sampler: sampler;`);
    layout.push({ binding: texBinding, visibility: 'fragment', kind: info.layoutKind });
    layout.push({ binding: smpBinding, visibility: 'fragment', kind: 'sampler-filtering' });
  }
  if (params.length === 0) return undefined;
  return {
    params,
    wgsl: wgslLines.join('\n'),
    layout,
    sig: params.map((p) => `${p.name}@${p.binding}`).join(','),
  };
}

function stripNagaOilParamSuffixes(
  src: string,
  extraTex: ExtraTextureParamLayout | undefined,
): string {
  let out = src.replace(/\bmaterialX_naga_oil_mod_[A-Za-z0-9_]+\b/g, 'material');
  if (extraTex !== undefined) {
    for (const p of extraTex.params) {
      const esc = p.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      out = out
        .replace(
          new RegExp(`\\b${esc}_samplerX_naga_oil_mod_[A-Za-z0-9_]+\\b`, 'g'),
          `${p.name}_sampler`,
        )
        .replace(new RegExp(`\\b${esc}X_naga_oil_mod_[A-Za-z0-9_]+\\b`, 'g'), p.name);
    }
  }
  return out;
}

function buildLegacyModuleFullWgsl(input: {
  readonly strippedHelpers: string;
  readonly strippedBody: string;
  readonly slots: readonly PackedParamSlot[];
  readonly fsParamName: string;
  readonly extraVec4Count: number;
  readonly extraTex: ExtraTextureParamLayout | undefined;
  readonly customVertex: LegacyCustomVertexInfo | undefined;
  readonly vertexEntryPoint?: string | undefined;
  readonly fragmentEntryPoint?: string | undefined;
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
  const needsSchlick = /\bf_schlick\b/.test(rewrittenBody);
  const needsTbn = /\bdecodeTangentSpaceNormalRg\b/.test(rewrittenBody);
  const needsSphericalMap =
    (/\bsampleSphericalMap\b/.test(rewrittenHelpers) ||
      /\bsampleSphericalMap\b/.test(rewrittenBody)) &&
    !/\bfn\s+sampleSphericalMap\b/.test(rewrittenHelpers);
  const needsTangentSpace = /\b_fx_tvp\b|\b_fx_tfp\b|\b_fx_tlp\b/.test(rewrittenBody);
  const tangentPrelude = needsTangentSpace
    ? `  let _fx_tn = normalize(_fx_wn);
  let _fx_tt = normalize(_fx_wt.xyz);
  let _fx_tb = cross(_fx_tn, _fx_tt) * _fx_wt.w;
  let _fx_w2t = transpose(mat3x3<f32>(_fx_tt, _fx_tb, _fx_tn));
  let _fx_tvp = _fx_w2t * u_view.camera_pos_exposure.xyz;
  let _fx_tfp = _fx_w2t * _fx_wp;
  let _fx_tlp = _fx_w2t * LIGHT_POS;\n`
    : '';
  const uvPrelude = buildLegacyUvPrelude(rewrittenBody, input.slots);
  const vsHelper = input.customVertex?.helperWgsl ?? '';
  const helperWgsl = RENDER_WGSL_ASSETS['kernel__ecs_custom_surface_sync/009']
    .replaceAll('__FX_RTPL_0__', String(needsSchlick ? LEGACY_FS_HELPERS_WGSL : ''))
    .replaceAll('__FX_RTPL_1__', String(needsTbn ? LEGACY_TBN_HELPER_WGSL : ''))
    .replaceAll('__FX_RTPL_2__', String(needsSphericalMap ? LEGACY_SPHERICAL_MAP_HELPER_WGSL : ''))
    .replaceAll('__FX_RTPL_3__', String(rewrittenHelpers))
    .replaceAll('__FX_RTPL_4__', String(vsHelper))
    .replaceAll('__FX_RTPL_5__', String(uvPrelude))
    .replaceAll('__FX_RTPL_6__', String(tangentPrelude))
    .replaceAll('__FX_RTPL_7__', String(rewrittenBody));
  return buildKernel4BglCustomSurfaceWgsl({
    skinned: false,
    extraVec4Count: input.extraVec4Count,
    unlit: true,
    ...(input.vertexEntryPoint === undefined ? {} : { vertexEntryPoint: input.vertexEntryPoint }),
    ...(input.fragmentEntryPoint === undefined
      ? {}
      : { fragmentEntryPoint: input.fragmentEntryPoint }),
    ...(input.extraTex === undefined ? {} : { extraGroup1BindingsWgsl: input.extraTex.wgsl }),
    helperWgsl,
    ...(input.customVertex === undefined
      ? {}
      : { vsClipOverrideWgsl: input.customVertex.vsClipOverrideWgsl }),
    fsSurfaceWgsl: `
  let _fx_out = _fx_legacy_fs(mat_uv, normalize(in.world_n), in.world_pos, in.pos, in.world_t);
  base = _fx_out.rgb;
  alpha = clamp(_fx_out.a, 0.0, 1.0);
`,
  });
}

function mapWgslVertexAttributeType(
  wgslType: string,
): { readonly format: GPUVertexFormat; readonly byteSize: number } | undefined {
  const clean = wgslType.replace(/\s+/g, '');
  switch (clean) {
    case 'vec4<f32>':
      return { format: 'float32x4', byteSize: 16 };
    case 'vec3<f32>':
      return { format: 'float32x3', byteSize: 12 };
    case 'vec2<f32>':
      return { format: 'float32x2', byteSize: 8 };
    case 'f32':
      return { format: 'float32', byteSize: 4 };
    case 'vec4<u32>':
      return { format: 'uint32x4', byteSize: 16 };
    case 'vec3<u32>':
      return { format: 'uint32x3', byteSize: 12 };
    case 'vec2<u32>':
      return { format: 'uint32x2', byteSize: 8 };
    case 'u32':
      return { format: 'uint32', byteSize: 4 };
    case 'vec4<i32>':
      return { format: 'sint32x4', byteSize: 16 };
    case 'vec3<i32>':
      return { format: 'sint32x3', byteSize: 12 };
    case 'vec2<i32>':
      return { format: 'sint32x2', byteSize: 8 };
    case 'i32':
      return { format: 'sint32', byteSize: 4 };
    default:
      return undefined;
  }
}

function deriveShadowVertexBufferLayouts(
  wgsl: string,
  vertexEntry: string,
): readonly GPUVertexBufferLayout[] {
  const escapedVs = vertexEntry.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const vsHead = new RegExp(`@vertex\\s+fn\\s+${escapedVs}\\s*\\(`).exec(wgsl);
  const found = new Map<number, { readonly format: GPUVertexFormat; readonly byteSize: number }>();
  if (vsHead !== null) {
    const params = extractBalancedParens(wgsl, vsHead.index + vsHead[0].length - 1);
    if (params !== undefined) {
      const scanLocations = (text: string): void => {
        for (const m of text.matchAll(
          /@location\s*\(\s*(\d+)\s*\)\s*[A-Za-z_][A-Za-z0-9_]*\s*:\s*([A-Za-z0-9_<> ]+)/g,
        )) {
          const loc = Number(m[1]);
          const mapped = mapWgslVertexAttributeType(m[2] ?? '');
          if (mapped !== undefined && !found.has(loc)) found.set(loc, mapped);
        }
      };
      scanLocations(params.body);
      for (const m of params.body.matchAll(
        /(?:^|,)\s*(?:@[A-Za-z_][A-Za-z0-9_]*(?:\([^)]*\))?\s+)*[A-Za-z_][A-Za-z0-9_]*\s*:\s*([A-Za-z_][A-Za-z0-9_]*)/g,
      )) {
        const typeName = m[1];
        if (typeName === undefined) continue;
        const escType = typeName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const stMatch = new RegExp(`\\bstruct\\s+${escType}\\s*\\{`).exec(wgsl);
        if (stMatch === null) continue;
        const block = extractBalancedBlock(wgsl, stMatch.index + stMatch[0].length - 1);
        if (block !== undefined) scanLocations(block.body);
      }
    }
  }
  if (found.size === 0) {
    return [
      {
        arrayStride: 12,
        stepMode: 'vertex',
        attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }],
      },
    ];
  }
  const ordered = [...found.entries()].sort((a, b) => a[0] - b[0]);
  const attributes: GPUVertexAttribute[] = [];
  let offset = 0;
  for (const [loc, info] of ordered) {
    attributes.push({ shaderLocation: loc, offset, format: info.format });
    offset += info.byteSize;
  }
  return [{ arrayStride: offset, stepMode: 'vertex', attributes }];
}

/**
 * Compiles and caches custom WGSL `surfaceModule` materials on `KernelSceneSource`.
 */
function buildSurfaceV1VaryingsAndDeform(
  extraUvs: readonly number[],
  hasDeformVertex: boolean,
  skinnedBasis: boolean,
  timeExpr: string,
) {
  const extraVaryings = [
    ...extraUvs.map((k) => ({ name: `_fx_uv${k}`, type: 'vec2<f32>' })),
    ...(skinnedBasis
      ? [
          { name: '_fx_wc0', type: 'vec3<f32>' },
          { name: '_fx_wc1', type: 'vec3<f32>' },
          { name: '_fx_wc2', type: 'vec3<f32>' },
        ]
      : []),
  ];
  const vsExtraLines: string[] = [];
  if (hasDeformVertex) {
    vsExtraLines.push('  out.uv = _fx_vs_out.uv0;');
    for (const k of extraUvs) vsExtraLines.push(`  out._fx_uv${k} = _fx_vs_out.uv${k};`);
  }
  if (skinnedBasis) {
    vsExtraLines.push('  out._fx_wc0 = c0;', '  out._fx_wc1 = c1;', '  out._fx_wc2 = c2;');
  }
  const vsDeformWgsl = hasDeformVertex
    ? `  let _fx_vs_in = SurfaceVertexInput(local_pos, local_n, uv, uv, uv, uv, uv, uv, uv, uv, ${timeExpr});\n  let _fx_vs_out = deform_vertex(_fx_vs_in);\n  local_pos = _fx_vs_out.positionOS;\n  local_n = _fx_vs_out.normalOS;`
    : undefined;
  return {
    extraVaryings,
    vsExtraWgsl: vsExtraLines.length > 0 ? vsExtraLines.join('\n') : undefined,
    vsDeformWgsl,
  };
}

function adaptDeferredGbufferCustomWgsl(rawWgsl: string): string {
  return rawWgsl
    .replace('  let alpha = clamp(', '  var alpha = clamp(')
    .replace(
      '  var ao = mix(1.0, occ_tex, clamp(u_mat.emissive_occ.w, 0.0, 1.0));',
      '  var alpha_cutoff = u_mat.pbr_params.z;\n  var emissive = u_mat.emissive_occ.rgb * emissive_tex;\n  var ao = mix(1.0, occ_tex, clamp(u_mat.emissive_occ.w, 0.0, 1.0));',
    )
    .replace('  let emissive = u_mat.emissive_occ.rgb * emissive_tex;\n', '');
}

function buildSurfaceV1Plan(
  asset: MaterialAsset,
  surfaceModule: string,
  rawWgsl: string,
  forwardExtras = true,
) {
  const defines = readProgramDefines(asset, 0);
  const definesKey = buildDefinesKey(defines);
  const preprocessed = stripPreprocessorIfdefBlocks(stripModuleDirectives(rawWgsl), defines);
  const slots = buildParamSlots(asset.parameters, preprocessed);
  const extraTex = buildExtraTextureParamLayout(asset.parameters);
  const usesTime = /\bframeTime\b/.test(preprocessed);
  const hasDeformVertex = /\bfn\s+deform_vertex\s*\(/.test(preprocessed);
  const hasFinishSurface = /\bfn\s+finish_surface\s*\(/.test(preprocessed);
  const isSkinned = detectSurfaceAssetSkinned(asset);
  const switches = readSurfacePreambleSwitches(asset);
  const switchSig = `${Number(Boolean(switches.eye))}${Number(Boolean(switches.hair))}${Number(Boolean(switches.thinTranslucent))}${Number(Boolean(switches.subsurface))}`;
  const extraUvs = hasDeformVertex ? detectReferencedExtraUvs(preprocessed) : [];
  const skinnedBasis = isSkinned && /\bobjectToWorld\b/.test(preprocessed);
  const timeSlot = usesTime ? slots.length : undefined;
  const extraVec4Count = Math.max(1, slots.length + (usesTime ? 1 : 0));
  const sig = `${surfaceModule}|h:${hashWgslSource(rawWgsl)}|d:${definesKey}|sk:${Number(isSkinned)}|sw:${switchSig}|fn:${Number(hasFinishSurface)}|${slots.map((s) => `${s.name}:${s.wgslType}`).join(',')}|t:${extraTex?.sig ?? ''}|tm:${Number(usesTime)}|fe:${Number(forwardExtras)}`;
  const timeExpr = timeSlot !== undefined ? `u_mat.extra[${timeSlot}].x` : '0.0';
  const vd = buildSurfaceV1VaryingsAndDeform(extraUvs, hasDeformVertex, skinnedBasis, timeExpr);
  const helperWgsl = `${buildSurfaceV1PreambleWgsl(switches)}\n${buildParamsStructAndUnpackerWgsl(slots)}\n${rewriteMaterialParamAccess(preprocessed)}`;
  const uniformTimeExpr = timeSlot !== undefined ? `u_custom_params.extra[${timeSlot}].x` : '0.0';
  const uniformFallbackSurface: import('@forgeax/engine-render-kernel').KernelUniformFallbackSurfaceSpec =
    {
      key: `ecs.uf.surface:${sig}`,
      extraVec4Count,
      helperWgsl: rewriteUniformFallbackParamRefs(helperWgsl),
      fsSurfaceWgsl: buildUniformSurfaceV1FsHookWgsl(
        extraUvs,
        hasDeformVertex,
        skinnedBasis,
        uniformTimeExpr,
      ),
      ...(vd.vsDeformWgsl === undefined
        ? {}
        : { vsDeformWgsl: rewriteUniformFallbackParamRefs(vd.vsDeformWgsl) }),
      ...(vd.vsExtraWgsl === undefined ? {} : { vsExtraVaryingsWgsl: vd.vsExtraWgsl }),
      ...(vd.extraVaryings.length > 0 ? { extraVaryings: vd.extraVaryings } : {}),
      ...(hasFinishSurface ? { fsFinishLightingWgsl: UNIFORM_SURFACE_V1_FINISH_HOOK_WGSL } : {}),
      ...(extraTex === undefined
        ? {}
        : {
            customTextures: extraTex.params.map((pt) => ({
              name: pt.name,
              ...(pt.cubeView === true ? { cubeView: true } : {}),
            })),
          }),
    };
  return {
    sig,
    key: `ecs.surface:${sig}`,
    slots,
    extraTex,
    hasDeformVertex,
    hasFinishSurface,
    isSkinned,
    timeSlot,
    extraVec4Count,
    mentionsAlphaClip: /alphaClipThreshold/.test(preprocessed),
    helperWgsl,
    fsHookWgsl: `  let _fx_frame_time = ${timeExpr};\n${buildSurfaceV1FsHookWgsl(extraUvs, hasDeformVertex, skinnedBasis)}`,
    uniformFallbackSurface,
    ...vd,
  };
}

export class EcsCustomSurfaceSync {
  private readonly compiledShaders = new Map<string, KernelResourceKey>();
  private readonly shaderSlots = new Map<KernelResourceKey, readonly PackedParamSlot[]>();
  private readonly shaderTimeSlots = new Map<KernelResourceKey, number>();
  private readonly prewarmedShadowCasters = new Set<string>();
  private readonly shaderWgslByKey = new Map<KernelResourceKey, string>();
  private spriteLitRegistered = false;

  prewarmCookedShadowCaster(
    source: KernelSceneSource,
    artifactKey: string,
    wgsl: string,
    vertexEntry: string,
  ): void {
    const dedupeKey = `${artifactKey}:${vertexEntry}`;
    if (this.prewarmedShadowCasters.has(dedupeKey)) return;
    const vertexBufferLayouts = deriveShadowVertexBufferLayouts(wgsl, vertexEntry);
    const reg = source.registerCustomShader(`ecs.shadow:${dedupeKey}`, wgsl, {
      vertexEntryPoint: vertexEntry,
      colorFormats: [],
      layoutFamilyId: 0,
      vertexBufferLayouts,
      prewarmDepthOnly: true,
      label: `cooked.shadow-caster.${artifactKey}`,
    });
    if (reg.ok) this.prewarmedShadowCasters.add(dedupeKey);
  }

  repackExtraParams(
    customShaderKey: KernelResourceKey,
    values: Readonly<Record<string, MaterialValue | null | undefined>>,
    elapsedSeconds = 0,
  ): Float32Array | undefined {
    const slots = this.shaderSlots.get(customShaderKey);
    const timeSlot = this.shaderTimeSlots.get(customShaderKey);
    if ((slots === undefined || slots.length === 0) && timeSlot === undefined) return undefined;
    const base = slots ?? [];
    const vec4Count =
      timeSlot !== undefined ? Math.max(base.length, timeSlot + 1) : Math.max(1, base.length);
    const packed = packParamValues(base, values);
    if (timeSlot === undefined) return packed;
    const out = new Float32Array(vec4Count * 4);
    out.set(packed.subarray(0, Math.min(packed.length, out.length)));
    out[timeSlot * 4] = elapsedSeconds;
    return out;
  }

  ensureSpriteLitShader(source: KernelSceneSource): KernelResourceKey | undefined {
    if (this.spriteLitRegistered) return SPRITE_LIT_SHADER_KEY;
    const wgsl = buildKernel4BglCustomSurfaceWgsl({
      skinned: false,
      extraVec4Count: 0,
      unlit: true,
      fsSurfaceWgsl: SPRITE_LIT_FS_WGSL,
    });
    const res = source.registerCustomShader(SPRITE_LIT_SHADER_KEY, wgsl, {
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_main',
      cullMode: 'none',
    });
    if (!res.ok) return undefined;
    this.spriteLitRegistered = true;
    return SPRITE_LIT_SHADER_KEY;
  }

  resolve(
    source: KernelSceneSource,
    asset: MaterialAsset,
    shaderRegistry: ShaderSourceProviderLike | undefined,
    fallbackShaderRegistry?: ShaderSourceProviderLike | undefined,
    cookedArtifactKey?: string | undefined,
    elapsedSeconds = 0,
    templateSources?: MaterialTemplateSourcesLike | undefined,
    linearValues?: Readonly<Record<string, MaterialValue | null | undefined>> | undefined,
  ): CustomSurfaceResolution | undefined {
    return this.resolvePass(
      source,
      asset,
      0,
      shaderRegistry,
      fallbackShaderRegistry,
      cookedArtifactKey,
      elapsedSeconds,
      templateSources,
      linearValues,
    );
  }

  resolvePass(
    source: KernelSceneSource,
    asset: MaterialAsset,
    passIndex: number,
    shaderRegistry: ShaderSourceProviderLike | undefined,
    fallbackShaderRegistry?: ShaderSourceProviderLike | undefined,
    cookedArtifactKey?: string | undefined,
    elapsedSeconds = 0,
    templateSources?: MaterialTemplateSourcesLike | undefined,
    linearValues?: Readonly<Record<string, MaterialValue | null | undefined>> | undefined,
  ): CustomSurfaceResolution | undefined {
    const resolvedValues = linearValues ?? asset.values ?? {};
    if (passIndex === 0 && isSingleLayerMediumMaterialAsset(asset)) {
      const mediumModule = readSingleLayerMediumModuleName(asset);
      if (mediumModule !== undefined) {
        return (
          this.resolveMediumSurfaceModule(
            source,
            asset,
            mediumModule,
            shaderRegistry,
            elapsedSeconds,
            cookedArtifactKey,
            templateSources,
            resolvedValues,
          ) ??
          (fallbackShaderRegistry === undefined
            ? undefined
            : this.resolveMediumSurfaceModule(
                source,
                asset,
                mediumModule,
                fallbackShaderRegistry,
                elapsedSeconds,
                cookedArtifactKey,
                templateSources,
                resolvedValues,
              ))
        );
      }
    }
    const surfaceModule = passIndex === 0 ? readCustomSurfaceModuleName(asset) : undefined;
    if (surfaceModule !== undefined) {
      return (
        this.resolveSurfaceModule(
          source,
          asset,
          surfaceModule,
          shaderRegistry,
          elapsedSeconds,
          cookedArtifactKey,
          templateSources,
          resolvedValues,
        ) ??
        (fallbackShaderRegistry === undefined
          ? undefined
          : this.resolveSurfaceModule(
              source,
              asset,
              surfaceModule,
              fallbackShaderRegistry,
              elapsedSeconds,
              cookedArtifactKey,
              templateSources,
              resolvedValues,
            ))
      );
    }
    const legacyModule = readCustomPassModuleName(asset, passIndex);
    if (legacyModule !== undefined) {
      return (
        this.resolveLegacyModule(
          source,
          asset,
          legacyModule,
          shaderRegistry,
          cookedArtifactKey,
          passIndex,
        ) ??
        (fallbackShaderRegistry === undefined
          ? undefined
          : this.resolveLegacyModule(
              source,
              asset,
              legacyModule,
              fallbackShaderRegistry,
              cookedArtifactKey,
              passIndex,
            ))
      );
    }
    return undefined;
  }

  private resolveMediumSurfaceModule(
    source: KernelSceneSource,
    asset: MaterialAsset,
    surfaceModule: string,
    shaderRegistry: ShaderSourceProviderLike | undefined,
    elapsedSeconds: number,
    cookedArtifactKey?: string | undefined,
    templateSources?: MaterialTemplateSourcesLike | undefined,
    resolvedValues?: Readonly<Record<string, MaterialValue | null | undefined>> | undefined,
  ): CustomSurfaceResolution | undefined {
    const rawWgsl =
      templateSources?.project?.[surfaceModule] ??
      templateSources?.engine?.[surfaceModule] ??
      resolveSurfaceModuleWgsl(surfaceModule, shaderRegistry) ??
      extractCookedSurfaceModuleWgsl(cookedArtifactKey, shaderRegistry);
    if (rawWgsl === undefined) return undefined;

    const defines = readProgramDefines(asset, 0);
    const definesKey = buildDefinesKey(defines);
    const preprocessed = stripPreprocessorIfdefBlocks(stripModuleDirectives(rawWgsl), defines);
    const slots = buildParamSlots(asset.parameters, preprocessed);
    const extraTex = buildExtraTextureParamLayout(asset.parameters);
    const usesTime = /\bframeTime\b/.test(preprocessed);
    const timeSlot = usesTime ? slots.length : undefined;
    const extraVec4Count = Math.max(1, slots.length + (usesTime ? 1 : 0));
    const isV2 = rawWgsl.includes('single_layer_medium_surface_v2');
    const dynFields = (
      asset as unknown as {
        readonly surface?: {
          readonly dynamicInput?: {
            readonly name?: string;
            readonly fields?: readonly { readonly name: string; readonly type: string }[];
          };
        };
      }
    ).surface?.dynamicInput;
    const dynSig =
      dynFields?.name === undefined
        ? ''
        : `${dynFields.name}:${(dynFields.fields ?? []).map((f) => `${f.name}@${f.type}`).join(',')}`;
    const forwardExtras =
      (source as { readonly supportsForwardExtras?: boolean }).supportsForwardExtras !== false;
    const rawHash = hashWgslSource(rawWgsl);
    const sig = `medium:${surfaceModule}|h:${rawHash}|df:${definesKey}|v:${isV2 ? 2 : 1}|s:${slots.map((s) => `${s.name}:${s.wgslType}`).join(',')}|t:${extraTex?.sig ?? ''}|d:${dynSig}|tm:${Number(usesTime)}|fe:${Number(forwardExtras)}`;
    let shaderKey = this.compiledShaders.get(sig);
    if (shaderKey === undefined) {
      const cleaned = rewriteMaterialParamAccess(preprocessed);
      const dynStub = buildMediumDynamicInputStubWgsl(asset, cleaned);
      const helperBodyWgsl = `${buildParamsStructAndUnpackerWgsl(slots)}\n${dynStub}${cleaned}`;
      const fullWgsl = buildKernel4BglCustomSurfaceWgsl(
        buildSingleLayerMedium4BglOptions({
          isV2,
          extraVec4Count,
          timeExpr: timeSlot !== undefined ? `u_mat.extra[${timeSlot}].x` : '0.0',
          helperBodyWgsl,
          extraGroup1BindingsWgsl: extraTex?.wgsl,
          forwardExtras,
        }),
      );
      const customMaterialLayout = [
        ...(extraTex?.layout ?? STANDARD_GROUP1_LAYOUT),
        ...MEDIUM_EXTRA_GROUP1_LAYOUT,
      ];
      const key = `ecs.medium:${sig}`;
      const reg = source.registerCustomShader(key, fullWgsl, {
        vertexEntryPoint: 'vs_main',
        fragmentEntryPoint: 'fs_main',
        blendMode: 'alpha',
        depthStencil: {
          format: 'depth32float',
          depthWriteEnabled: true,
          depthCompare: 'greater-equal',
        },
        customMaterialLayout,
      });
      if (!reg.ok) return undefined;
      shaderKey = key;
      this.compiledShaders.set(sig, shaderKey);
      this.shaderSlots.set(shaderKey, slots);
      this.shaderWgslByKey.set(shaderKey, fullWgsl);
      if (timeSlot !== undefined) this.shaderTimeSlots.set(shaderKey, timeSlot);
    }

    const vals = resolvedValues ?? asset.values ?? {};
    const extraParams =
      this.repackExtraParams(shaderKey, vals, elapsedSeconds) ?? packParamValues(slots, vals);
    return {
      customShaderKey: shaderKey,
      extraParams,
      requiresSceneBackdrop: true,
      isSingleLayerMedium: true,
      compiledWgsl: source.getCustomShaderCode?.(shaderKey) ?? this.shaderWgslByKey.get(shaderKey),
      surfaceModule,
      ...(extraTex === undefined ? {} : { customTextureParams: extraTex.params }),
    };
  }

  private registerSurfaceDepthCompanion(
    source: KernelSceneSource,
    key: string,
    wgsl: string,
    isSkinned: boolean,
    customLayout: readonly KernelCustomMaterialLayoutEntry[] | undefined,
    isPrepass: boolean,
  ): string | undefined {
    if (!this.compiledShaders.has(key)) {
      const r = source.registerCustomShader(key, wgsl, {
        vertexEntryPoint: isPrepass ? 'vs_depth_masked' : 'vs_shadow',
        fragmentEntryPoint: isPrepass ? 'fs_depth_masked' : 'fs_shadow',
        ...(isSkinned ? { skinned: true } : {}),
        colorFormats: [],
        ...(customLayout === undefined ? {} : { customMaterialLayout: customLayout }),
        depthStencil: isPrepass
          ? { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'greater' }
          : {
              format: 'depth32float',
              depthWriteEnabled: true,
              depthCompare: 'less-equal',
              depthBias: 0,
              depthBiasSlopeScale: 0,
              depthBiasClamp: 0,
            },
      });
      if (r.ok) this.compiledShaders.set(key, key);
    }
    return this.compiledShaders.has(key) ? key : undefined;
  }

  private registerSurfaceGbufferCompanions(
    source: KernelSceneSource,
    baseKey: string,
    plan: ReturnType<typeof buildSurfaceV1Plan>,
  ): {
    readonly customGBufferShaderKey?: KernelResourceKey;
    readonly customDeferredGbufferShaderKey?: KernelResourceKey;
  } {
    if (plan.hasFinishSurface) return {};
    const opts = {
      skinned: plan.isSkinned,
      extraVec4Count: plan.extraVec4Count,
      ...(plan.extraTex === undefined ? {} : { extraGroup1BindingsWgsl: plan.extraTex.wgsl }),
      helperWgsl: plan.helperWgsl,
      ...(plan.extraVaryings.length > 0 ? { extraVaryings: plan.extraVaryings } : {}),
      ...(plan.vsDeformWgsl === undefined ? {} : { vsDeformWgsl: plan.vsDeformWgsl }),
      ...(plan.vsExtraWgsl === undefined ? {} : { vsExtraVaryingsWgsl: plan.vsExtraWgsl }),
      fsSurfaceWgsl: plan.fsHookWgsl,
    };
    const fgk = `${baseKey}:fgbuf`;
    if (!this.compiledShaders.has(fgk)) {
      const r = source.registerCustomShader(fgk, buildKernel4BglCustomGBufferWgsl(opts), {
        ...(plan.isSkinned ? { skinned: true } : {}),
        colorFormats: ['rgba16float', 'rgba8unorm', 'rgba8unorm', 'rgba8unorm'],
        sampleCount: 1,
        ...(plan.extraTex === undefined ? {} : { customMaterialLayout: plan.extraTex.layout }),
      });
      if (r.ok) this.compiledShaders.set(fgk, fgk);
    }
    const dgk = `${baseKey}:gbuf`;
    if (!this.compiledShaders.has(dgk)) {
      const wgsl = adaptDeferredGbufferCustomWgsl(buildKernel4BglCustomDeferredGbufferWgsl(opts));
      const r = source.registerCustomShader(dgk, wgsl, {
        vertexEntryPoint: 'vs_main',
        fragmentEntryPoint: 'fs_gbuffer',
        ...(plan.isSkinned ? { skinned: true } : {}),
        colorFormats: ['rgba16float', 'rg32uint', 'r32uint', 'r32uint', 'r32uint', 'rg32uint'],
        ...(plan.extraTex === undefined ? {} : { customMaterialLayout: plan.extraTex.layout }),
      });
      if (r.ok) this.compiledShaders.set(dgk, dgk);
    }
    return {
      ...(this.compiledShaders.has(fgk) ? { customGBufferShaderKey: fgk } : {}),
      ...(this.compiledShaders.has(dgk) ? { customDeferredGbufferShaderKey: dgk } : {}),
    };
  }

  private registerSurfaceCompanions(
    source: KernelSceneSource,
    baseKey: string,
    plan: ReturnType<typeof buildSurfaceV1Plan>,
    hasDeformOrClip: boolean,
  ): {
    readonly customShadowShaderKey?: KernelResourceKey;
    readonly customDepthPrepassShaderKey?: KernelResourceKey;
    readonly customGBufferShaderKey?: KernelResourceKey;
    readonly customDeferredGbufferShaderKey?: KernelResourceKey;
  } {
    if ((source as { readonly supportsScene4Bgl?: boolean }).supportsScene4Bgl === false) {
      return {};
    }
    let shadowKey: string | undefined;
    let prepassKey: string | undefined;
    if (hasDeformOrClip) {
      const depthOpts = {
        skinned: plan.isSkinned,
        extraVec4Count: plan.extraVec4Count,
        ...(plan.extraTex === undefined ? {} : { extraGroup1BindingsWgsl: plan.extraTex.wgsl }),
        helperWgsl: plan.helperWgsl,
        ...(plan.vsDeformWgsl === undefined ? {} : { vsDeformWgsl: plan.vsDeformWgsl }),
      };
      shadowKey = this.registerSurfaceDepthCompanion(
        source,
        `${baseKey}:shadow`,
        buildKernel4BglCustomShadowCasterWgsl(depthOpts),
        plan.isSkinned,
        plan.extraTex?.layout,
        false,
      );
      prepassKey = this.registerSurfaceDepthCompanion(
        source,
        `${baseKey}:prepass`,
        buildForwardDepthPrepassCustomWgsl(depthOpts),
        plan.isSkinned,
        plan.extraTex?.layout,
        true,
      );
    }
    return {
      ...(shadowKey === undefined ? {} : { customShadowShaderKey: shadowKey }),
      ...(prepassKey === undefined ? {} : { customDepthPrepassShaderKey: prepassKey }),
      ...this.registerSurfaceGbufferCompanions(source, baseKey, plan),
    };
  }

  private ensureSurfaceMainRegistered(
    source: KernelSceneSource,
    plan: ReturnType<typeof buildSurfaceV1Plan>,
    forwardExtras = true,
  ): KernelResourceKey | undefined {
    const cached = this.compiledShaders.get(plan.sig);
    if (cached !== undefined) return cached;
    const fullWgsl = buildKernel4BglCustomSurfaceWgsl({
      skinned: plan.isSkinned,
      forwardExtras,
      extraVec4Count: plan.extraVec4Count,
      ...(plan.extraTex === undefined ? {} : { extraGroup1BindingsWgsl: plan.extraTex.wgsl }),
      helperWgsl: plan.helperWgsl,
      ...(plan.extraVaryings.length > 0 ? { extraVaryings: plan.extraVaryings } : {}),
      ...(plan.vsDeformWgsl === undefined ? {} : { vsDeformWgsl: plan.vsDeformWgsl }),
      ...(plan.vsExtraWgsl === undefined ? {} : { vsExtraVaryingsWgsl: plan.vsExtraWgsl }),
      fsSurfaceWgsl: plan.fsHookWgsl,
      ...(plan.hasFinishSurface
        ? {
            fsDirectLightingPreLoopWgsl: SURFACE_V1_FINISH_PRE_LOOP_WGSL,
            fsDirectLightingDeltaWgsl: SURFACE_V1_FINISH_DELTA_WGSL,
            fsIndirectLightingWgsl: '  let _fx_ind_ready = true;',
            fsFinishLightingWgsl: SURFACE_V1_FINISH_HOOK_WGSL,
          }
        : {}),
    });
    const reg = source.registerCustomShader(plan.key, fullWgsl, {
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_main',
      ...(plan.isSkinned ? { skinned: true } : {}),
      ...(plan.extraTex === undefined ? {} : { customMaterialLayout: plan.extraTex.layout }),
      uniformFallbackSurface: plan.uniformFallbackSurface,
    });
    if (!reg.ok) return undefined;
    this.compiledShaders.set(plan.sig, plan.key);
    this.shaderSlots.set(plan.key, plan.slots);
    this.shaderWgslByKey.set(plan.key, fullWgsl);
    if (plan.timeSlot !== undefined) this.shaderTimeSlots.set(plan.key, plan.timeSlot);
    return plan.key;
  }

  private resolveSurfaceModule(
    source: KernelSceneSource,
    asset: MaterialAsset,
    surfaceModule: string,
    shaderRegistry: ShaderSourceProviderLike | undefined,
    elapsedSeconds: number,
    cookedArtifactKey?: string | undefined,
    templateSources?: MaterialTemplateSourcesLike | undefined,
    resolvedValues?: Readonly<Record<string, MaterialValue | null | undefined>> | undefined,
  ): CustomSurfaceResolution | undefined {
    const rawWgsl =
      templateSources?.project?.[surfaceModule] ??
      templateSources?.engine?.[surfaceModule] ??
      resolveSurfaceModuleWgsl(surfaceModule, shaderRegistry) ??
      extractCookedSurfaceModuleWgsl(cookedArtifactKey, shaderRegistry);
    if (rawWgsl === undefined) return undefined;

    const forwardExtras =
      (source as { readonly supportsForwardExtras?: boolean }).supportsForwardExtras !== false;
    const plan = buildSurfaceV1Plan(asset, surfaceModule, rawWgsl, forwardExtras);
    const shaderKey = this.ensureSurfaceMainRegistered(source, plan, forwardExtras);
    if (shaderKey === undefined) return undefined;

    const vals = resolvedValues ?? asset.values ?? {};
    const hasAlphaOrLocalClip =
      plan.mentionsAlphaClip ||
      (typeof vals.alphaCutoff === 'number' && vals.alphaCutoff > 0) ||
      (typeof vals.clippingControl === 'object' && vals.clippingControl !== null);
    const companions = this.registerSurfaceCompanions(
      source,
      plan.key,
      plan,
      plan.hasDeformVertex || hasAlphaOrLocalClip,
    );
    const extraParams =
      this.repackExtraParams(shaderKey, vals, elapsedSeconds) ?? packParamValues(plan.slots, vals);
    return {
      customShaderKey: shaderKey,
      ...companions,
      ...(plan.isSkinned ? { skinned: true } : {}),
      ...(plan.hasFinishSurface ? { forwardOnlyInDeferred: true } : {}),
      extraParams,
      compiledWgsl: source.getCustomShaderCode?.(shaderKey) ?? this.shaderWgslByKey.get(shaderKey),
      surfaceModule,
      ...(plan.extraTex === undefined ? {} : { customTextureParams: plan.extraTex.params }),
    };
  }

  private resolveLegacyModule(
    source: KernelSceneSource,
    asset: MaterialAsset,
    moduleName: string,
    shaderRegistry: ShaderSourceProviderLike | undefined,
    cookedArtifactKey?: string | undefined,
    passIndex = 0,
  ): CustomSurfaceResolution | undefined {
    const defines = readProgramDefines(asset, passIndex);
    const definesKey = buildDefinesKey(defines);
    // Prefer the immutable cooked publication artifact key over the stable semantic module name
    // so hot-reloaded revisions and explicit copies keep distinct live GPU programs.
    const rawWgsl =
      (cookedArtifactKey === undefined
        ? undefined
        : resolveSurfaceModuleWgsl(cookedArtifactKey, shaderRegistry, definesKey)) ??
      resolveSurfaceModuleWgsl(moduleName, shaderRegistry, definesKey);
    if (rawWgsl === undefined) return undefined;
    const pass = 'passes' in asset ? asset.passes?.[passIndex] : undefined;
    const vertexEntry = pass?.program?.vertexEntry ?? 'vs_main';
    const fragmentEntry = pass?.program?.fragmentEntry ?? 'fs_main';
    const cleaned = stripPreprocessorIfdefBlocks(stripModuleDirectives(rawWgsl), defines);
    const escapedFs = fragmentEntry.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const fsMatch = new RegExp(
      `@fragment\\s+fn\\s+${escapedFs}\\s*\\(([^)]*)\\)\\s*->[^{]*\\{`,
    ).exec(cleaned);
    if (fsMatch === null) return undefined;
    const braceIdx = fsMatch.index + fsMatch[0].length - 1;
    const fsBlock = extractBalancedBlock(cleaned, braceIdx);
    if (fsBlock === undefined) return undefined;

    const fsParamName = extractFirstParamName(fsMatch[1] ?? '');
    const rawHelpers = extractLegacyHelperFunctions(cleaned);
    const extraTex = buildExtraTextureParamLayout(asset.parameters);
    const strippedBody = stripNagaOilParamSuffixes(fsBlock.body, extraTex);
    // Reject raw engine-internal PBR/shadow shaders that depend on non-4BGL symbols.
    if (
      /\b(?:evalDirectionalShadowFactor|shadowMap|shadowSampler|shadowCasterCascade|frontFacing)\b|\.(?:paintPos|viewZ)\b/.test(
        strippedBody,
      )
    ) {
      return undefined;
    }
    const strippedHelpers = stripNagaOilParamSuffixes(rawHelpers, extraTex);
    const slots = inferSlotsFromValues(asset, `${strippedHelpers}\n${strippedBody}`);
    const customVertex = extractCustomClipVertex(cleaned, slots, vertexEntry);
    const renderState = pass?.renderState;
    const { options: baseShaderOpts, stateSig } = buildLegacyShaderRenderOptions(
      renderState,
      vertexEntry,
      fragmentEntry,
    );
    const shaderOpts: KernelStandardCustomShaderOptions =
      extraTex === undefined
        ? baseShaderOpts
        : { ...baseShaderOpts, customMaterialLayout: extraTex.layout };
    const extraVec4Count = Math.max(1, slots.length);
    const sig = `legacy:${moduleName}|c:${cookedArtifactKey ?? ''}|p:${passIndex}|d:${definesKey}|s:${slots.map((s) => `${s.name}:${s.wgslType}`).join(',')}|t:${extraTex?.sig ?? ''}|r:${stateSig}`;
    let shaderKey = this.compiledShaders.get(sig);
    if (shaderKey === undefined) {
      const fullWgsl = buildLegacyModuleFullWgsl({
        strippedHelpers,
        strippedBody,
        slots,
        fsParamName,
        extraVec4Count,
        extraTex,
        customVertex,
        vertexEntryPoint: vertexEntry,
        fragmentEntryPoint: fragmentEntry,
      });
      const key = `ecs.legacy:${sig}`;
      const reg = source.registerCustomShader(key, fullWgsl, shaderOpts);
      if (!reg.ok) return undefined;
      shaderKey = key;
      this.compiledShaders.set(sig, shaderKey);
      this.shaderSlots.set(shaderKey, slots);
    }

    const extraParams = packParamValues(slots, asset.values ?? {});
    const hasBlend = renderState?.blend !== undefined && renderState.blend !== null;
    return {
      customShaderKey: shaderKey,
      extraParams,
      ...(hasBlend ? {} : { preserveAuthoredAlpha: true }),
      ...(extraTex === undefined ? {} : { customTextureParams: extraTex.params }),
    };
  }

  clear(): void {
    this.compiledShaders.clear();
    this.shaderSlots.clear();
    this.shaderTimeSlots.clear();
    this.prewarmedShadowCasters.clear();
    this.shaderWgslByKey.clear();
    this.spriteLitRegistered = false;
  }
}
