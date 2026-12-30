// Device-agnostic compilation and parameter packing for authored WGSL surface_v1 materials,
// including @group(0) uniform-only WebGL2 uniformFallbackSurface synthesis (#6111).

import {
  buildSurfaceV1PreambleWgsl,
  PROCEDURAL_V1_WGSL,
  preprocessWgsl,
  type SurfaceV1PreambleSwitches,
  surfaceWgsl,
  tokenizeWgsl,
  type WgslToken,
} from '@forgeax/engine-shader';
import { RENDER_CORE_WGSL_ASSETS as RENDER_WGSL_ASSETS } from '@forgeax/engine-shader/internal/render-assets-core';

export type CustomSurfaceSceneVelocityWgslBuilder = (spec: {
  readonly mode: 'rigid' | 'instanced' | 'skinned';
  readonly useUniformPalette?: boolean | undefined;
  readonly extraVec4Count: number;
  readonly helperWgsl: string;
  readonly hasPreviousHook: boolean;
  readonly usesFrameTime: boolean;
}) => string;

let customSceneVelocityWgslBuilder: CustomSurfaceSceneVelocityWgslBuilder | undefined;

/** Register the custom-surface scene-velocity WGSL builder when `sceneVelocityPlugin` is installed. */
export function setCustomSceneVelocityWgslBuilder(
  builder: CustomSurfaceSceneVelocityWgslBuilder | undefined,
): void {
  customSceneVelocityWgslBuilder = builder;
}

import type {
  DynamicGiCustomHitExtraBinding,
  KernelResourceKey,
  KernelSceneSource,
  KernelStandardMaterialInput,
  KernelUniformFallbackSurfaceSpec,
} from '@forgeax/engine-shader/kernel-frame';
import { buildForwardDepthPrepassCustomWgsl } from '@forgeax/engine-shader/kernel-frame';
import type { MaterialAsset, MaterialParameter, MaterialValue } from '@forgeax/engine-types';
import type { KernelCustomMaterialLayoutEntry } from '../contract.js';
import type { CustomRtWgslBuilders } from '../graph/render-plugin-host.js';
import {
  buildKernel4BglCustomCardCaptureWgsl,
  buildKernel4BglCustomDeferredGbufferWgsl,
  buildKernel4BglCustomGBufferWgsl,
  buildKernel4BglCustomShadowCasterWgsl,
  buildKernel4BglCustomSurfaceProgram,
  linkForwardPass,
} from '../pipeline/shaders.js';
import { LAYOUT_FAMILY_DEFERRED_VISIBLE_SURFACE } from '../pso-key.js';
import { prepareLegacyModulePlan, readCustomPassModuleName } from './custom-surface-legacy.js';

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
  readonly wgsl?: string | undefined;
  readonly bytes?: Uint8Array | undefined;
  readonly program?: { readonly source?: string | undefined } | undefined;
  readonly metadata?:
    | {
        readonly templateIdentity?: string | undefined;
        readonly module?: string | undefined;
        readonly backend?: string | undefined;
        readonly capability?: string | undefined;
      }
    | undefined;
}

export interface ShaderSourceProviderLike {
  materialTemplateModuleSource?(moduleName: string): string | undefined;
  shaderTemplateSources?(): Readonly<Record<string, string>> | undefined;
  materialShaderManifestEntry?(identifier: string): MaterialManifestEntryLike | undefined;
  materialShaderIdentifiers?(): Iterable<string> | undefined;
  findMaterialArtifact?(
    identifier: string,
    mode?: 'optional' | 'required',
  ): { readonly ok: boolean; readonly value?: MaterialArtifactLike | undefined } | undefined;
  materialArtifact?(identifier: string): MaterialArtifactLike | undefined;
  entries?(): Iterable<{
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
  readonly wgslType?: string | undefined;
  readonly binding: number;
  readonly name: string;
  readonly cubeView?: boolean | undefined;
}

export interface CustomSamplerParamBinding {
  readonly binding: number;
  readonly name: string;
}

export interface CustomSurfaceModelResolveContext {
  readonly source: KernelSceneSource;
  readonly asset: MaterialAsset;
  readonly shaderRegistry: ShaderSourceProviderLike | undefined;
  readonly elapsedSeconds: number;
  readonly templateSources: MaterialTemplateSourcesLike | undefined;
  readonly values: Readonly<Record<string, MaterialValue | null | undefined>>;
}

export interface CustomSurfaceParamSlot {
  readonly name: string;
  readonly wgslType: string;
  readonly slotIndex: number;
  readonly components: number;
  readonly kind?: 'f32' | 'i32' | 'u32' | undefined;
  readonly defaultValue?: MaterialValue | undefined;
}

export interface CustomSurfaceModelProvider {
  readonly model: string;
  matches(asset: MaterialAsset): boolean;
  resolve(ctx: CustomSurfaceModelResolveContext): CustomSurfaceResolution | undefined;
  usesTimeSlot?(customShaderKey: KernelResourceKey): boolean;
  repackExtraParams?(
    customShaderKey: KernelResourceKey,
    values: Readonly<Record<string, MaterialValue | null | undefined>>,
    elapsedSeconds?: number,
  ): Float32Array | undefined;
}

export interface CustomSurfaceMediumCompileOptions {
  readonly isV2?: boolean | undefined;
  readonly extraVec4Count?: number | undefined;
  readonly timeExpr?: string | undefined;
  readonly paramsStructWgsl?: string | undefined;
  readonly extraGroup1BindingsWgsl?: string | undefined;
  readonly forwardExtras?: boolean | undefined;
}

export interface CustomSurfaceMediumHooks {
  readonly isSingleLayerMedium: (asset: MaterialAsset) => boolean;
  readonly readSingleLayerMediumModule: (asset: MaterialAsset) => string | undefined;
  readonly compileSingleLayerMedium: (
    asset: MaterialAsset,
    wgsl: string,
    opts?: CustomSurfaceMediumCompileOptions,
  ) => string;
  readonly mediumExtraGroup1Layout?: readonly KernelCustomMaterialLayoutEntry[] | undefined;
}

export interface CustomSurfaceResolution {
  readonly rigidOpaqueSurface?: true | undefined;
  readonly rigidAlphaClip?: true | undefined;
  readonly customShaderKey: KernelResourceKey;
  readonly customShadowShaderKey?: KernelResourceKey | undefined;
  readonly customDepthPrepassShaderKey?: KernelResourceKey | undefined;
  readonly customScreenShadowShaderKey?: KernelResourceKey | undefined;
  readonly customGBufferShaderKey?: KernelResourceKey | undefined;
  readonly customDeferredGbufferCompactShaderKey?: KernelResourceKey | undefined;
  readonly customDeferredGbufferShaderKey?: KernelResourceKey | undefined;
  readonly compactDeferredShaderKey?: KernelResourceKey | undefined;
  readonly customCardCaptureShaderKey?: KernelResourceKey | undefined;
  readonly customRtHitEvalShaderKey?: KernelResourceKey | undefined;
  readonly customRtHitEvalExtraBindings?: readonly DynamicGiCustomHitExtraBinding[] | undefined;
  readonly customRtWpoDeformShaderKey?: KernelResourceKey | undefined;
  readonly customVelocityShaderKey?: KernelResourceKey | undefined;
  readonly forwardOnlyInDeferred?: boolean | undefined;
  readonly extraParams: Float32Array;
  readonly paramSlots?: readonly CustomSurfaceParamSlot[] | undefined;
  readonly timeSlot?: number | undefined;
  readonly skinned?: boolean | undefined;
  readonly customTextureParams?: readonly CustomTextureParamBinding[] | undefined;
  readonly customSamplerParams?: readonly CustomSamplerParamBinding[] | undefined;
  readonly preserveAuthoredAlpha?: boolean | undefined;
  readonly requiresSceneBackdrop?: boolean | undefined;
  readonly isSingleLayerMedium?: boolean | undefined;
  readonly compiledWgsl?: string | undefined;
  readonly surfaceModule?: string | undefined;
  readonly surfaceModel?: string | undefined;
  readonly materialOverrides?:
    | Partial<
        Pick<
          KernelStandardMaterialInput,
          'transparent' | 'alphaMode' | 'blendMode' | 'noBlending' | 'depthWrite' | 'queue'
        >
      >
    | undefined;
  readonly visibilitySurfaceSpec?:
    | import('../pipeline/visibility-buffer/index.js').VisibilityCustomSurfaceExtraSpec
    | undefined;
}

const DEFAULT_STANDARD_SURFACE_MODULES = new Set([
  '',
  'forgeax::standard_surface',
  'forgeax_material::standard_surface',
  'forgeax::default_standard_surface',
  'forgeax_material::default_standard_surface',
  'forgeax::default-standard-pbr',
]);

const STANDARD_GROUP1_LAYOUT: readonly KernelCustomMaterialLayoutEntry[] = [
  { binding: 1, visibility: 'fragment', kind: 'texture-2d' },
  { binding: 2, visibility: 'fragment', kind: 'sampler-filtering' },
  { binding: 3, visibility: 'fragment', kind: 'texture-2d' },
  { binding: 4, visibility: 'fragment', kind: 'texture-2d' },
  { binding: 5, visibility: 'fragment', kind: 'texture-2d' },
  { binding: 6, visibility: 'fragment', kind: 'texture-2d' },
];

const BUILTIN_2D_TEXTURE_PARAMS = new Set(['baseColorTexture', 'normalTexture', 'heightTexture']);

interface PackedParamSlot extends CustomSurfaceParamSlot {
  readonly kind: 'f32' | 'i32' | 'u32';
}

interface ExtraTextureParamLayout {
  readonly params: readonly CustomTextureParamBinding[];
  readonly wgsl: string;
  readonly layout: readonly KernelCustomMaterialLayoutEntry[];
  readonly sig: string;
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

export function readCustomSurfaceModuleName(
  asset: MaterialAsset,
  passIndex = 0,
): string | undefined {
  const direct = (asset as { readonly surface?: { readonly module?: string } }).surface?.module;
  if (typeof direct === 'string' && !DEFAULT_STANDARD_SURFACE_MODULES.has(direct)) return direct;
  const passes = 'passes' in asset ? asset.passes : undefined;
  const pass = passes?.[passIndex] ?? passes?.[0];
  const surface = (
    pass?.program as { readonly moduleSlots?: Readonly<Record<string, string>> } | undefined
  )?.moduleSlots?.surface;
  return typeof surface === 'string' && !DEFAULT_STANDARD_SURFACE_MODULES.has(surface)
    ? surface
    : undefined;
}

function readInlineSurfaceWgsl(asset: MaterialAsset, passIndex = 0): string | undefined {
  const passes = 'passes' in asset ? asset.passes : undefined;
  const pass = passes?.[passIndex] ?? passes?.[0];
  const tags = pass?.renderState?.tags as Readonly<Record<string, unknown>> | undefined;
  const raw = tags?.SurfaceWgsl;
  return typeof raw === 'string' && raw.trim().length > 0 ? raw : undefined;
}

const PARAM_TYPES: Readonly<
  Record<
    string,
    { readonly wgslType: string; readonly components: number; readonly kind: 'f32' | 'i32' | 'u32' }
  >
> = {
  f32: { wgslType: 'f32', components: 1, kind: 'f32' },
  float: { wgslType: 'f32', components: 1, kind: 'f32' },
  i32: { wgslType: 'i32', components: 1, kind: 'i32' },
  int: { wgslType: 'i32', components: 1, kind: 'i32' },
  u32: { wgslType: 'u32', components: 1, kind: 'u32' },
  uint: { wgslType: 'u32', components: 1, kind: 'u32' },
  vec2: { wgslType: 'vec2<f32>', components: 2, kind: 'f32' },
  'vec2<f32>': { wgslType: 'vec2<f32>', components: 2, kind: 'f32' },
  vec3: { wgslType: 'vec3<f32>', components: 3, kind: 'f32' },
  'vec3<f32>': { wgslType: 'vec3<f32>', components: 3, kind: 'f32' },
  vec4: { wgslType: 'vec4<f32>', components: 4, kind: 'f32' },
  'vec4<f32>': { wgslType: 'vec4<f32>', components: 4, kind: 'f32' },
  color: { wgslType: 'vec4<f32>', components: 4, kind: 'f32' },
};

function buildParamSlots(
  parameters: readonly MaterialParameter[] | undefined,
  wgslSource?: string,
): readonly PackedParamSlot[] {
  if (!parameters?.length) return [];
  const referenced = new Set<string>();
  if (wgslSource !== undefined) {
    for (const m of wgslSource.matchAll(/(?<![.\w])material\.([A-Za-z_][A-Za-z0-9_]*)/g)) {
      if (m[1] !== undefined) referenced.add(m[1]);
    }
  }
  const slots: PackedParamSlot[] = [];
  for (const param of parameters) {
    if (referenced.size > 0 && !referenced.has(param.name)) continue;
    const info = PARAM_TYPES[param.type];
    if (!info) continue;
    slots.push({
      name: param.name,
      wgslType: info.wgslType,
      slotIndex: slots.length,
      components: info.components,
      kind: info.kind,
      defaultValue: (param as { readonly default?: MaterialValue }).default,
    });
  }
  return slots;
}

function packParamValues(
  slots: readonly CustomSurfaceParamSlot[],
  values: Readonly<Record<string, MaterialValue | null | undefined>>,
): Float32Array {
  const out = new Float32Array(Math.max(1, slots.length) * 4);
  for (const slot of slots) {
    const base = slot.slotIndex * 4;
    const raw = values[slot.name] ?? slot.defaultValue;
    if (typeof raw === 'number' && Number.isFinite(raw)) {
      out[base] = raw;
    } else if (raw !== null && raw !== undefined && typeof raw === 'object' && 'length' in raw) {
      const arr = raw as ArrayLike<number>;
      const count = Math.min(slot.components, arr.length);
      for (let i = 0; i < count; i++) out[base + i] = Number(arr[i] ?? 0);
      if (slot.components === 4 && arr.length === 3) out[base + 3] = 1;
    }
  }
  return out;
}

function buildDefinesKey(defines: Readonly<Record<string, unknown>> | undefined): string {
  if (!defines) return '';
  const keys = Object.keys(defines).sort();
  return keys.length === 0 ? '' : keys.map((k) => `${k}=${String(defines[k])}`).join(',');
}

function selectManifestVariantWgsl(
  entry: MaterialManifestEntryLike,
  definesKey: string,
): string | undefined {
  if (definesKey.length > 0 && entry.variants) {
    for (const v of entry.variants) {
      if (
        (v.definesKey === definesKey || buildDefinesKey(v.defines) === definesKey) &&
        v.composedWgsl
      ) {
        return v.composedWgsl;
      }
    }
  }
  return entry.composedWgsl || entry.variants?.[0]?.composedWgsl || undefined;
}

function readArtifactWgsl(art: MaterialArtifactLike | undefined): string | undefined {
  if (!art) return undefined;
  if (art.source) return art.source;
  if (art.wgsl) return art.wgsl;
  if (art.program?.source) return art.program.source;
  return art.bytes?.byteLength ? new TextDecoder().decode(art.bytes) : undefined;
}

function readNonLazyEntrySource(entry: {
  readonly wgsl?: string | undefined;
  readonly source?: string | undefined;
}): string | undefined {
  if (entry.source) return entry.source;
  const desc = Object.getOwnPropertyDescriptor(entry, 'wgsl');
  return desc && desc.get === undefined && typeof desc.value === 'string' ? desc.value : undefined;
}

function scanRegistryEntries(
  moduleName: string,
  entries: NonNullable<ShaderSourceProviderLike['entries']>,
): string | undefined {
  const escaped = moduleName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const importRe = new RegExp(`^\\s*#define_import_path\\s+${escaped}(?:\\s|$)`, 'm');
  for (const entry of entries()) {
    if (entry.identifier === moduleName || entry.name === moduleName) {
      const matched = entry.wgsl ?? entry.source;
      if (matched) return matched;
      continue;
    }
    const eager = readNonLazyEntrySource(entry);
    if (eager && importRe.test(eager)) return eager;
  }
  return undefined;
}

export function resolveSurfaceModuleWgsl(
  moduleName: string,
  reg: ShaderSourceProviderLike | undefined,
  definesKey = '',
): string | undefined {
  if (!reg) return undefined;
  const direct =
    reg.materialTemplateModuleSource?.(moduleName) || reg.shaderTemplateSources?.()?.[moduleName];
  if (direct) return direct;
  const manifest = reg.materialShaderManifestEntry?.(moduleName);
  if (manifest) {
    const wgsl = selectManifestVariantWgsl(manifest, definesKey);
    if (wgsl) return wgsl;
  }
  const found = reg.findMaterialArtifact?.(moduleName, 'optional');
  const artWgsl =
    (found?.ok ? readArtifactWgsl(found.value) : undefined) ??
    readArtifactWgsl(reg.materialArtifact?.(moduleName));
  if (artWgsl) return artWgsl;
  const entriesFn = reg.entries;
  return typeof entriesFn === 'function'
    ? scanRegistryEntries(moduleName, () => entriesFn.call(reg))
    : undefined;
}

function extractBalancedBlock(
  src: string,
  openIdx: number,
): { readonly body: string; readonly endIdx: number } | undefined {
  let depth = 0;
  for (let i = openIdx; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') {
      depth--;
      if (depth === 0) return { body: src.slice(openIdx + 1, i), endIdx: i + 1 };
    }
  }
  return undefined;
}

function collectSuffixedBlocks(composed: string, pattern: RegExp): string[] {
  const out: string[] = [];
  for (const m of composed.matchAll(pattern)) {
    const start = m.index ?? 0;
    const brace = composed.indexOf('{', start);
    const block = brace >= 0 ? extractBalancedBlock(composed, brace) : undefined;
    if (block) out.push(composed.slice(start, block.endIdx));
  }
  return out;
}

function cleanNagaOilSurfaceIdentifiers(extracted: string, modSuffix: string): string {
  const base = modSuffix ? extracted.replaceAll(modSuffix, '') : extracted;
  return base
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
    .replace(
      /\bSingleLayerMediumOutputV2X_naga_oil_mod_[A-Za-z0-9_]+\b/g,
      'SingleLayerMediumOutputV2',
    )
    .replace(/\bread_([A-Za-z0-9_]+)X_naga_oil_mod_[A-Za-z0-9_]+\b/g, 'read_$1')
    .replace(/\bsurfaceGeometryNormalX_naga_oil_mod_[A-Za-z0-9_]+\b/g, 'surfaceGeometryNormal')
    .replace(/\bsurfaceEmissionOnlyX_naga_oil_mod_[A-Za-z0-9_]+\b/g, 'surfaceEmissionOnly')
    .replace(/\bsurfaceTriplanarWeightsX_naga_oil_mod_[A-Za-z0-9_]+\b/g, 'surfaceTriplanarWeights')
    .replace(/\bsurfacePerturbNormalX_naga_oil_mod_[A-Za-z0-9_]+\b/g, 'surfacePerturbNormal')
    .replace(/\bsurfaceSampleNormalWSX_naga_oil_mod_[A-Za-z0-9_]+\b/g, 'surfaceSampleNormalWS')
    .replace(
      /\bsurfaceInstanceCustomDataX_naga_oil_mod_[A-Za-z0-9_]+\b/g,
      'surfaceInstanceCustomData',
    )
    .replace(
      /\bsurfaceInstanceCustomData3X_naga_oil_mod_[A-Za-z0-9_]+\b/g,
      'surfaceInstanceCustomData3',
    )
    .replace(
      /\bsurfaceVertexInstanceCustomDataX_naga_oil_mod_[A-Za-z0-9_]+\b/g,
      'surfaceVertexInstanceCustomData',
    )
    .replace(/\bmaterialX_naga_oil_mod_[A-Za-z0-9_]+\b/g, 'material');
}

function extractCookedSurfaceModuleWgsl(
  cookedArtifactKey: string | undefined,
  reg: ShaderSourceProviderLike | undefined,
): string | undefined {
  if (!cookedArtifactKey || !reg) return undefined;
  const composed = resolveSurfaceModuleWgsl(cookedArtifactKey, reg);
  if (!composed) return undefined;
  const evalMatch =
    /\bfn\s+evaluate_(?:single_layer_medium_)?surface(X_naga_oil_mod_[A-Za-z0-9_]+)?\s*\(/.exec(
      composed,
    );
  if (!evalMatch) return undefined;
  const modSuffix = evalMatch[1] ?? '';
  let chunks: string[];
  if (modSuffix) {
    const esc = modSuffix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const consts = [
      ...composed.matchAll(new RegExp(`^\\s*const\\s+[A-Za-z_][A-Za-z0-9_]*${esc}[^;]*;`, 'gm')),
    ].map((m) => m[0].trim());
    chunks = [
      ...consts,
      ...collectSuffixedBlocks(
        composed,
        new RegExp(`\\bstruct\\s+[A-Za-z_][A-Za-z0-9_]*${esc}\\s*\\{`, 'g'),
      ),
      ...collectSuffixedBlocks(
        composed,
        new RegExp(`\\bfn\\s+[A-Za-z_][A-Za-z0-9_]*${esc}\\s*\\(`, 'g'),
      ),
    ];
  } else {
    const brace = composed.indexOf('{', evalMatch.index);
    const block = brace >= 0 ? extractBalancedBlock(composed, brace) : undefined;
    chunks = block ? [composed.slice(evalMatch.index, block.endIdx)] : [];
  }
  return chunks.length ? cleanNagaOilSurfaceIdentifiers(chunks.join('\n'), modSuffix) : undefined;
}

interface PreprocessorBranchFrame {
  parentActive: boolean;
  branchTaken: boolean;
  active: boolean;
}

function isPreprocessorDefineTruthy(
  defines: Readonly<Record<string, unknown>> | undefined,
  name: string,
): boolean {
  if (defines === undefined || !(name in defines)) return false;
  const v = defines[name];
  return v !== false && v !== 0 && v !== undefined && v !== null && v !== '';
}

function evalPreprocessorIfExpr(
  expr: string,
  defines: Readonly<Record<string, unknown>> | undefined,
): boolean {
  const c = expr.trim();
  const eq = /^([A-Za-z_][A-Za-z0-9_]*)\s*(==|!=)\s*(true|false|1|0)$/.exec(c);
  if (eq !== null) {
    const same =
      isPreprocessorDefineTruthy(defines, eq[1] ?? '') === (eq[3] === 'true' || eq[3] === '1');
    return eq[2] === '==' ? same : !same;
  }
  return c.startsWith('!')
    ? !isPreprocessorDefineTruthy(defines, c.slice(1).trim())
    : isPreprocessorDefineTruthy(defines, c);
}

function stepPreprocessorDirective(
  trimmed: string,
  parentActive: boolean,
  stack: PreprocessorBranchFrame[],
  defines: Readonly<Record<string, unknown>> | undefined,
): boolean {
  if (
    trimmed.startsWith('#ifdef ') ||
    trimmed.startsWith('#ifndef ') ||
    trimmed.startsWith('#if ')
  ) {
    const raw = trimmed.startsWith('#ifdef ')
      ? isPreprocessorDefineTruthy(defines, trimmed.slice(7).trim())
      : trimmed.startsWith('#ifndef ')
        ? !isPreprocessorDefineTruthy(defines, trimmed.slice(8).trim())
        : evalPreprocessorIfExpr(trimmed.slice(4), defines);
    const cond = parentActive && raw;
    stack.push({ parentActive, branchTaken: cond, active: cond });
    return true;
  }
  if (trimmed.startsWith('#elif ')) {
    const top = stack[stack.length - 1];
    if (top) {
      const cond =
        top.parentActive && !top.branchTaken && evalPreprocessorIfExpr(trimmed.slice(6), defines);
      top.active = cond;
      if (cond) top.branchTaken = true;
    }
    return true;
  }
  if (trimmed === '#else' || trimmed.startsWith('#else ')) {
    const top = stack[stack.length - 1];
    if (top) {
      top.active = top.parentActive && !top.branchTaken;
      top.branchTaken = true;
    }
    return true;
  }
  if (trimmed === '#endif' || trimmed.startsWith('#endif ')) {
    stack.pop();
    return true;
  }
  return false;
}

function stripPreprocessorIfdefBlocks(
  src: string,
  defines?: Readonly<Record<string, unknown>>,
): string {
  const out: string[] = [];
  const stack: PreprocessorBranchFrame[] = [];
  for (const line of src.split('\n')) {
    const parentActive = stack.length === 0 ? true : (stack[stack.length - 1]?.active ?? true);
    if (!stepPreprocessorDirective(line.trim(), parentActive, stack, defines) && parentActive) {
      out.push(line);
    }
  }
  return out.join('\n');
}

function stripModuleDirectives(wgsl: string): string {
  return wgsl
    .split('\n')
    .filter((line) => {
      const t = line.trimStart();
      return !t.startsWith('#define_import_path') && !t.startsWith('#import');
    })
    .join('\n');
}

// Share linked bodies across material instances. Recheck the actual transitive
// sources, including unresolved ones, so registration and hot reload invalidate
// the result even if the selected entry and provider identity are unchanged.
interface LinkedSurface {
  entry: string;
  definesKey: string;
  dependencies: Map<string, string | undefined>;
  source: string;
}
const linkedSurfaces: LinkedSurface[] = [];

function linkRuntimeSurface(
  raw: string,
  defines: Readonly<Record<string, unknown>> | undefined,
  definesKey: string,
  sources: MaterialTemplateSourcesLike | undefined,
  provider: ShaderSourceProviderLike | undefined,
): string {
  if (!raw.includes('#import'))
    return stripPreprocessorIfdefBlocks(stripModuleDirectives(raw), defines);
  const lookup = (id: string) =>
    sources?.project?.[id] ?? sources?.engine?.[id] ?? resolveSurfaceModuleWgsl(id, provider);
  const cached = linkedSurfaces.find(
    (item) => item.entry === raw && item.definesKey === definesKey,
  );
  if (cached) {
    let valid = true;
    for (const [id, previous] of cached.dependencies) {
      if (lookup(id) !== previous) {
        valid = false;
        break;
      }
    }
    if (valid) return cached.source;
  }
  const dependencies = new Map<string, string | undefined>();
  const linked = surfaceWgsl.linkSurfaceModules(
    stripPreprocessorIfdefBlocks(raw, defines),
    (id) => {
      const source = lookup(id);
      dependencies.set(id, source);
      return source === undefined ? undefined : stripPreprocessorIfdefBlocks(source, defines);
    },
  );
  const source = stripModuleDirectives(linked);
  if (cached) {
    cached.dependencies = dependencies;
    cached.source = source;
  } else {
    if (linkedSurfaces.length >= 32) linkedSurfaces.shift();
    linkedSurfaces.push({ entry: raw, definesKey, dependencies, source });
  }
  return source;
}

function buildParamsStructAndUnpackerWgsl(slots: readonly PackedParamSlot[]): string {
  if (!slots.length)
    return RENDER_WGSL_ASSETS['ecs/custom-surface/fx-surface-params-forgeax-custom-surface-params'];
  const fields: string[] = [];
  const exprs: string[] = [];
  for (const slot of slots) {
    fields.push(`  ${slot.name}: ${slot.wgslType},`);
    const v = `u_mat.extra[${slot.slotIndex}]`;
    const expr =
      slot.components === 1
        ? slot.kind === 'i32'
          ? `i32(${v}.x)`
          : slot.kind === 'u32'
            ? `u32(max(${v}.x, 0.0))`
            : `${v}.x`
        : slot.components === 2
          ? `${v}.xy`
          : slot.components === 3
            ? `${v}.xyz`
            : v;
    exprs.push(expr);
  }
  return preprocessWgsl(
    RENDER_WGSL_ASSETS['ecs/custom-surface/fx-surface-params-build-params-struct-and-unpacker'],
    {
      macros: {
        SURFACE_PARAM_FIELDS: fields.join('\n'),
        SURFACE_PARAM_UNPACK_ARGS: exprs.join(',\n    '),
      },
    },
  );
}

function classifyExtraTextureParam(type: string, name: string) {
  if (type === 'texture' && !BUILTIN_2D_TEXTURE_PARAMS.has(name)) {
    return { wgslType: 'texture_2d<f32>', layoutKind: 'texture-2d' as const };
  }
  if (type === 'texture_3d')
    return { wgslType: 'texture_3d<f32>', layoutKind: 'texture-3d' as const };
  if (type === 'texture_2d_array') {
    return { wgslType: 'texture_2d_array<f32>', layoutKind: 'texture-2d-array' as const };
  }
  if (type === 'texture_cube') {
    return { wgslType: 'texture_cube<f32>', layoutKind: 'texture-cube' as const, cubeView: true };
  }
  return undefined;
}

function buildExtraTextureParamLayout(
  parameters: readonly MaterialParameter[] | undefined,
): ExtraTextureParamLayout | undefined {
  if (!parameters?.length) return undefined;
  const params: CustomTextureParamBinding[] = [];
  const wgslLines: string[] = [];
  const layout: KernelCustomMaterialLayoutEntry[] = [...STANDARD_GROUP1_LAYOUT];
  let nextBinding = 7;
  for (const param of parameters) {
    const info = classifyExtraTextureParam(param.type, param.name);
    if (!info) continue;
    const [texB, smpB] = [nextBinding++, nextBinding++];
    params.push({
      binding: texB,
      name: param.name,
      wgslType: info.wgslType,
      ...(info.cubeView ? { cubeView: true } : {}),
    });
    wgslLines.push(`@group(1) @binding(${texB}) var ${param.name}: ${info.wgslType};`);
    wgslLines.push(`@group(1) @binding(${smpB}) var ${param.name}_sampler: sampler;`);
    layout.push({ binding: texB, visibility: 'fragment', kind: info.layoutKind });
    layout.push({ binding: smpB, visibility: 'fragment', kind: 'sampler-filtering' });
  }
  return params.length
    ? {
        params,
        wgsl: wgslLines.join('\n'),
        layout,
        sig: params.map((p) => `${p.name}@${p.binding}:${p.wgslType}`).join(','),
      }
    : undefined;
}

function rewriteUniformFallbackParamRefs(wgsl: string): string {
  return wgsl
    .replace(/\bu_mat\.extra\b/g, 'u_custom_params.extra')
    .replace(/\bu_mat\.albedo\b/g, 'u_draw.albedo')
    .replace(/\bu_mat\.emissive_occ\b/g, 'u_draw.emissive_occ')
    .replace(/\bu_mat\.pbr_params\b/g, 'u_draw.pbr_params');
}

function buildSurfaceUvExprs(extraUvs: readonly number[]): string {
  const extraSet = new Set(extraUvs);
  const uvExprs = ['mat_uv'];
  for (let k = 1; k <= 7; k++) {
    uvExprs.push(extraSet.has(k) ? `in._fx_uv${k}` : 'mat_uv');
  }
  return uvExprs.join(',\n    ');
}

const SURFACE_EVAL_ASSIGN_WGSL = `  let _fx_surf = evaluate_surface(_fx_in);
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

function buildSurfaceV1FsHookWgsl(extraUvs: readonly number[], skinnedBasis: boolean): string {
  const basis = skinnedBasis
    ? '  let _fx_obj_to_world = mat3x3<f32>(in._fx_wc0, in._fx_wc1, in._fx_wc2);'
    : '  let _fx_obj_m = s_objects[in.obj_meta.w].world;\n  let _fx_obj_to_world = mat3x3<f32>(_fx_obj_m[0].xyz, _fx_obj_m[1].xyz, _fx_obj_m[2].xyz);';
  return `
  let _fx_view_dir = normalize(u_view.camera_pos_exposure.xyz - in.world_pos);
  let _fx_uv_fp = vec4<f32>(duv_dx, duv_dy);
  let _fx_mip_bias = clamp(bitcast<f32>(u_view.view_flags.z), -16.0, 15.99);
${basis}
  let _fx_inst_meta = _fx_instance_meta(in.obj_meta.w);
  let _fx_in = SurfaceInput(
    in.local_pos,
    in.world_pos,
    geom_n,
    raw_n,
    in.world_t,
    _fx_view_dir,
    ${buildSurfaceUvExprs(extraUvs)},
    vec4<f32>(in.v_color, in.v_alpha),
    is_front,
    _fx_uv_fp,
    _fx_uv_fp,
    _fx_obj_to_world,
    _fx_frame_time,
    _fx_mip_bias,
    bitcast<f32>(_fx_inst_meta.x),
    in.tint.rgb,
    _fx_inst_meta.z,
    _fx_inst_meta.y,
  );
${SURFACE_EVAL_ASSIGN_WGSL}
`;
}

function buildUniformSurfaceV1FsHookWgsl(
  extraUvs: readonly number[],
  skinnedBasis: boolean,
  timeExpr: string,
): string {
  const basis = skinnedBasis
    ? '  let _fx_obj_to_world = mat3x3<f32>(in._fx_wc0, in._fx_wc1, in._fx_wc2);'
    : '  let _fx_obj_to_world = mat3x3<f32>(u_draw.world[0].xyz, u_draw.world[1].xyz, u_draw.world[2].xyz);';
  return `  let _fx_frame_time = ${timeExpr};
  let _fx_view_dir = normalize(u_scene.camera_pos_exposure.xyz - in.world_pos);
  let _fx_uv_fp = vec4<f32>(duv_dx, duv_dy);
  let _fx_mip_bias = surface_mip_bias;
${basis}
  let _fx_in = SurfaceInput(
    in.local_pos,
    in.world_pos,
    geom_n,
    raw_n,
    in.world_t,
    _fx_view_dir,
    ${buildSurfaceUvExprs(extraUvs)},
    in.v_color,
    is_front,
    _fx_uv_fp,
    _fx_uv_fp,
    _fx_obj_to_world,
    _fx_frame_time,
    _fx_mip_bias,
    0.0,
    vec3<f32>(1.0),
    0u,
    0u,
  );
${SURFACE_EVAL_ASSIGN_WGSL}`;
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

const PROCEDURAL_V1_USAGE_RE = /\bproc[A-Z]\w*\b|\bProc(?:Voronoi|Tile)\b/;

function proceduralPreambleForWgsl(wgsl: string): string {
  return PROCEDURAL_V1_USAGE_RE.test(wgsl) ? `${PROCEDURAL_V1_WGSL}\n` : '';
}

function stripWgslCommentsLocal(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\n]*/g, ' ');
}

function stripNamedWgslFunctions(src: string, names: readonly string[]): string {
  let out = src;
  for (const name of names) {
    const re = new RegExp(`\\bfn\\s+${name}\\s*\\(`, 'g');
    let m = re.exec(out);
    while (m !== null) {
      const start = m.index;
      const brace = out.indexOf('{', start);
      if (brace < 0) break;
      let depth = 0;
      let end = brace;
      for (; end < out.length; end++) {
        const ch = out[end];
        if (ch === '{') depth++;
        else if (ch === '}') {
          depth--;
          if (depth === 0) {
            end++;
            break;
          }
        }
      }
      out = `${out.slice(0, start)} ${out.slice(end)}`;
      re.lastIndex = start;
      m = re.exec(out);
    }
  }
  return out;
}

interface CustomSurfaceVertexMotionAnalysis {
  readonly hasDeformVertex: boolean;
  readonly hasDeformVertexPrevious: boolean;
  readonly vertexUsesFrameTime: boolean;
  readonly hasAnimatedMotion: boolean;
}

function analyzeCustomSurfaceVertexMotion(preprocessed: string): CustomSurfaceVertexMotionAnalysis {
  const clean = stripWgslCommentsLocal(preprocessed);
  const hasDeformVertex = /\bfn\s+deform_vertex\s*\(/.test(clean);
  if (!hasDeformVertex) {
    return {
      hasDeformVertex: false,
      hasDeformVertexPrevious: false,
      vertexUsesFrameTime: false,
      hasAnimatedMotion: false,
    };
  }
  const hasDeformVertexPrevious = /\bfn\s+deform_vertex_previous\s*\(/.test(clean);
  const vertexOnly = stripNamedWgslFunctions(clean, ['evaluate_surface', 'finish_surface']);
  const vertexUsesFrameTime = /\bframeTime\b/.test(vertexOnly);
  return {
    hasDeformVertex,
    hasDeformVertexPrevious,
    vertexUsesFrameTime,
    hasAnimatedMotion: hasDeformVertexPrevious || vertexUsesFrameTime,
  };
}

export interface ResolvedCustomSurfaceVelocityProgram {
  readonly key: string;
  readonly hasAnimatedMotion: boolean;
  readonly slots: readonly PackedParamSlot[];
  buildCode(mode: 'rigid' | 'instanced' | 'skinned', useUniformPalette: boolean): string;
  packValues(values: Readonly<Record<string, MaterialValue | null | undefined>>): Float32Array;
}

export function customSurfaceDefinesFinishHook(
  asset: MaterialAsset | undefined,
  shaderRegistry: ShaderSourceProviderLike | undefined,
): boolean {
  if (asset === undefined) return false;
  const surfaceModule = readCustomSurfaceModuleName(asset);
  if (surfaceModule === undefined) return false;
  const rawWgsl = resolveSurfaceModuleWgsl(surfaceModule, shaderRegistry);
  if (rawWgsl === undefined) return false;
  return /\bfn\s+finish_surface\s*\(/.test(stripWgslCommentsLocal(rawWgsl));
}

export function resolveCustomSurfaceVelocityProgram(
  asset: MaterialAsset | undefined,
  shaderRegistry: ShaderSourceProviderLike | undefined,
  templateSources?: {
    readonly project?: Readonly<Record<string, string>> | undefined;
    readonly engine?: Readonly<Record<string, string>> | undefined;
  },
): ResolvedCustomSurfaceVelocityProgram | undefined {
  if (asset === undefined) return undefined;
  const surfaceModule = readCustomSurfaceModuleName(asset);
  if (surfaceModule === undefined) return undefined;
  const rawWgsl =
    templateSources?.project?.[surfaceModule] ??
    templateSources?.engine?.[surfaceModule] ??
    resolveSurfaceModuleWgsl(surfaceModule, shaderRegistry);
  if (rawWgsl === undefined) return undefined;
  const passes = 'passes' in asset ? asset.passes : undefined;
  const defines = (
    passes?.[0]?.program as { readonly defines?: Readonly<Record<string, unknown>> } | undefined
  )?.defines;
  const definesKey = buildDefinesKey(defines);
  const preprocessed = linkRuntimeSurface(
    rawWgsl,
    defines,
    definesKey,
    templateSources,
    shaderRegistry,
  );
  // Velocity collection asks for this once per visible row. The hook can
  // come from an import, but cannot exist without this literal in the linked
  // source. Only candidates need comment stripping and motion analysis.
  if (!preprocessed.includes('deform_vertex')) return undefined;
  const motion = analyzeCustomSurfaceVertexMotion(preprocessed);
  if (!motion.hasDeformVertex) return undefined;

  const vertexOnlyWgsl = stripNamedWgslFunctions(preprocessed, [
    'evaluate_surface',
    'finish_surface',
  ]);
  const slots = buildParamSlots(asset.parameters, vertexOnlyWgsl);
  const switches = { ...readSurfacePreambleSwitches(asset), instancePayload: false };
  const extraVec4Count = Math.max(1, slots.length);
  const paramsWgsl = buildParamsStructAndUnpackerWgsl(slots).replace(
    /\bu_mat\.extra\b/g,
    'u_custom_vel.extra',
  );
  const helperWgsl = `${buildSurfaceV1PreambleWgsl(switches)}\n${proceduralPreambleForWgsl(stripWgslCommentsLocal(vertexOnlyWgsl))}${paramsWgsl}\n${vertexOnlyWgsl.replace(/(?<![.\w])material\./g, '_fx_surface_params().')}`;
  const key = `vel:${surfaceModule}|h:${hashWgslSource(preprocessed)}|d:${definesKey}|p:${Number(motion.hasDeformVertexPrevious)}|t:${Number(motion.vertexUsesFrameTime)}|s:${slots.map((s) => `${s.name}:${s.wgslType}`).join(',')}`;
  return {
    key,
    hasAnimatedMotion: motion.hasAnimatedMotion,
    slots,
    buildCode(mode, useUniformPalette) {
      if (customSceneVelocityWgslBuilder === undefined) {
        throw new Error(
          'Custom surface scene-velocity WGSL requires forgeax.render.scene-velocity plugin.',
        );
      }
      return customSceneVelocityWgslBuilder({
        mode,
        useUniformPalette,
        extraVec4Count,
        helperWgsl,
        hasPreviousHook: motion.hasDeformVertexPrevious,
        usesFrameTime: motion.vertexUsesFrameTime,
      });
    },
    packValues(values) {
      return packParamValues(slots, values);
    },
  };
}

function buildSurfaceV1VaryingsAndDeform(
  extraUvs: readonly number[],
  motion: CustomSurfaceVertexMotionAnalysis,
  skinnedBasis: boolean,
  timeExpr: string,
) {
  const hasDeformVertex = motion.hasDeformVertex;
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
  } else {
    for (const k of extraUvs) vsExtraLines.push(`  out._fx_uv${k} = _fx_mesh_uv${k};`);
  }
  if (skinnedBasis)
    vsExtraLines.push('  out._fx_wc0 = c0;', '  out._fx_wc1 = c1;', '  out._fx_wc2 = c2;');
  const vsDeformWgsl = hasDeformVertex
    ? `  let _fx_vs_inst_meta = _fx_instance_meta(s_instance_rows[inst]);\n  let _fx_vs_in = SurfaceVertexInput(local_pos, local_n, uv, uv, uv, uv, uv, uv, uv, uv, ${timeExpr}, bitcast<f32>(_fx_vs_inst_meta.x), _fx_vs_inst_meta.z, _fx_vs_inst_meta.y);\n  let _fx_vs_out = deform_vertex(_fx_vs_in);\n  local_pos = _fx_vs_out.positionOS;\n  local_n = _fx_vs_out.normalOS;`
    : undefined;
  const vsPrevDeformWgsl = motion.hasDeformVertexPrevious
    ? `  let _fx_prev_inst_meta = _fx_instance_meta(s_instance_rows[inst]);\n  let _fx_prev_vs_in = SurfaceVertexInput(pos, normal, uv, uv, uv, uv, uv, uv, uv, uv, u_view.frame_time_viewport.y, bitcast<f32>(_fx_prev_inst_meta.x), _fx_prev_inst_meta.z, _fx_prev_inst_meta.y);\n  prev_local_pos = deform_vertex_previous(_fx_prev_vs_in);`
    : motion.vertexUsesFrameTime
      ? `  let _fx_prev_inst_meta = _fx_instance_meta(s_instance_rows[inst]);\n  let _fx_prev_vs_in = SurfaceVertexInput(pos, normal, uv, uv, uv, uv, uv, uv, uv, uv, u_view.frame_time_viewport.y, bitcast<f32>(_fx_prev_inst_meta.x), _fx_prev_inst_meta.z, _fx_prev_inst_meta.y);\n  prev_local_pos = deform_vertex(_fx_prev_vs_in).positionOS;`
      : undefined;
  return {
    extraVaryings,
    vsExtraWgsl: vsExtraLines.length > 0 ? vsExtraLines.join('\n') : undefined,
    vsDeformWgsl,
    vsPrevDeformWgsl,
  };
}

function readSurfacePreambleSwitches(asset: MaterialAsset): SurfaceV1PreambleSwitches {
  const sw = (asset as { readonly staticSwitches?: Record<string, unknown> }).staticSwitches;
  return {
    eye: sw?.eye === true,
    hair: sw?.hair === true,
    thinTranslucent: sw?.thinTranslucent === true,
    subsurface: sw?.subsurface === true || sw?.preintegratedSkin === true,
    instancePayload: true,
  };
}

function detectSurfaceAssetSkinned(asset: MaterialAsset): boolean {
  if ((asset as { readonly skinned?: boolean }).skinned === true) return true;
  const sw = (asset as { readonly staticSwitches?: Record<string, unknown> }).staticSwitches;
  if (sw?.skinned === true) return true;
  const passes = 'passes' in asset ? asset.passes : undefined;
  return (passes?.[0]?.program?.module ?? '').includes('skin');
}

// Only a complete constructor or a known value can prove an unrelated receiver.
// A chain such as Wrap(input).s can yield SurfaceInput again. Keep the stream
// for any expression whose result type is unknown.
function surfaceParentheses(tokens: readonly WgslToken[]) {
  const stack: number[] = [];
  const pairs = new Map<number, number>();
  for (const [i, token] of tokens.entries()) {
    if (token.text === '(') stack.push(i);
    if (token.text !== ')') continue;
    const open = stack.pop();
    if (open !== undefined) {
      pairs.set(open, i);
      pairs.set(i, open);
    }
  }
  return pairs;
}

function otherStructReceivers(tokens: readonly WgslToken[]) {
  const declarations = surfaceWgsl.topLevelDeclarations(tokens);
  const structs = new Set(
    declarations
      .filter((d) => d.keyword === 'struct' && d.name !== 'SurfaceInput')
      .map((d) => d.name),
  );
  const bindings = surfaceWgsl.analyzeWgslBindings(tokens, declarations);
  const groups = surfaceParentheses(tokens);
  const other = new Map<number, Set<string>>();
  const known = (index: number) => {
    const name = tokens[index]?.text;
    if (!name || tokens[index - 1]?.text === '.') return false;
    let scope = bindings.scopeAt[index] ?? 0;
    while (scope >= 0) {
      const visible = bindings.scopes[scope]?.locals.get(name);
      if (visible !== undefined && visible <= index) return other.get(scope)?.has(name) === true;
      scope = bindings.scopes[scope]?.parent ?? -1;
    }
    // Surface parameters compile to _fx_surface_params().field.
    return name === 'material';
  };
  const unrelated = (begin: number, end: number) => {
    while (begin < end && tokens[begin]?.text === '(' && groups.get(begin) === end) {
      begin++;
      end--;
    }
    if (begin === end) return known(begin);
    return (
      structs.has(tokens[begin]?.text ?? '') &&
      tokens[begin + 1]?.text === '(' &&
      groups.get(begin + 1) === end
    );
  };
  const inferred = (index: number) => {
    const op = tokens[index + 1]?.text;
    if (op === ':') return structs.has(tokens[index + 2]?.text ?? '');
    if (op !== '=') return false;
    let end = index + 2;
    while (end < tokens.length && tokens[end]?.text !== ';') end++;
    return unrelated(index + 2, end - 1);
  };
  // Function parameters precede their body but the binding pass collects
  // them after the locals. Resolve aliases in source order.
  for (const index of [...bindings.localDeclarations].sort((a, b) => a - b)) {
    const name = tokens[index]?.text;
    if (!name || !inferred(index)) continue;
    let scope = bindings.scopeAt[index] ?? 0;
    if (!scope) {
      let body = index;
      while (body < tokens.length && tokens[body]?.text !== '{') body++;
      scope = bindings.scopeAt[body + 1] ?? 0;
    }
    if (!other.has(scope)) other.set(scope, new Set());
    other.get(scope)?.add(name);
  }
  return (end: number) => {
    if (tokens[end]?.text !== ')') return known(end);
    const open = groups.get(end);
    if (open === undefined) return false;
    const callee = tokens[open - 1];
    if (callee?.kind === 'identifier' && callee.text !== 'return') return structs.has(callee.text);
    return unrelated(open, end);
  };
}

function detectReferencedExtraUvs(wgsl: string): readonly number[] {
  if (!/\.\s*uv[1-7]\b/.test(wgsl)) return [];
  const tokens = tokenizeWgsl(wgsl);
  const other = otherStructReceivers(tokens);
  const channels = new Set<number>();
  for (const [index, token] of tokens.entries()) {
    if (tokens[index - 1]?.text === '.' && /^uv[1-7]$/.test(token.text) && !other(index - 2))
      channels.add(Number(token.text.slice(2)));
  }
  return [...channels].sort((a, b) => a - b);
}

function buildUniformFallbackSurfaceSpec(
  sig: string,
  extraVec4Count: number,
  helperWgsl: string,
  extraUvs: readonly number[],
  skinnedBasis: boolean,
  uniformTimeExpr: string,
  vd: ReturnType<typeof buildSurfaceV1VaryingsAndDeform>,
  hasFinishSurface: boolean,
  extraTex: ExtraTextureParamLayout | undefined,
): KernelUniformFallbackSurfaceSpec {
  return {
    key: `ecs.uf.surface:${sig}`,
    extraVec4Count,
    helperWgsl: rewriteUniformFallbackParamRefs(helperWgsl),
    fsSurfaceWgsl: buildUniformSurfaceV1FsHookWgsl(extraUvs, skinnedBasis, uniformTimeExpr),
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
            wgslType: pt.wgslType,
            ...(pt.cubeView === true ? { cubeView: true } : {}),
          })),
        }),
  };
}

function buildEcsVisibilitySurfaceSpec(
  extraTex: ReturnType<typeof buildExtraTextureParamLayout>,
  slots: readonly PackedParamSlot[],
  preprocessed: string,
  hasFinishSurface: boolean,
  extraVec4Count: number,
): import('../pipeline/visibility-buffer/index.js').VisibilityCustomSurfaceExtraSpec | undefined {
  if (hasFinishSurface || /\bsurfacePerturbNormal\s*\(/.test(stripWgslCommentsLocal(preprocessed)))
    return undefined;
  const extraComputeBindings: import('../pipeline/visibility-buffer/index.js').CompactShadeBindingEntry[] =
    [];
  if (extraTex !== undefined) {
    for (const le of extraTex.layout) {
      if (le.binding < 7) continue;
      if (le.kind === 'texture-2d') {
        extraComputeBindings.push({
          binding: 16 + (le.binding - 1),
          name: `custom_tex_${le.binding}`,
          kind: 'material-texture',
          sourceGroup1Binding: le.binding,
        });
      } else if (le.kind === 'sampler-filtering' || le.kind === 'sampler-non-filtering') {
        extraComputeBindings.push({
          binding: 16 + (le.binding - 1),
          name: `custom_smp_${le.binding}`,
          kind: 'material-sampler',
          sourceGroup1Binding: le.binding,
        });
      } else {
        return undefined;
      }
    }
  }
  const extraComputeWgsl =
    extraTex === undefined
      ? ''
      : `${extraTex.wgsl.replace(/@group\(1\)\s*@binding\((\d+)\)/g, (_m, g1) => `@group(0) @binding(${16 + (Number(g1) - 1)})`)}\n`;
  const proceduralWgsl = proceduralPreambleForWgsl(stripWgslCommentsLocal(preprocessed));
  const rewritten = preprocessed.replace(/(?<![.\w])material\./g, '_fx_surface_params().');
  return {
    surfaceModuleWgsl: `${extraComputeWgsl}${proceduralWgsl}${buildParamsStructAndUnpackerWgsl(slots)}\n${rewritten}`,
    forceTier0Layout: true,
    extraParamVec4Count: extraVec4Count,
    ...(extraComputeBindings.length > 0 ? { extraBindings: extraComputeBindings } : {}),
  };
}

function buildDefaultSurfaceDataHelperWgsl(switches: SurfaceV1PreambleSwitches): string {
  const extraInit: string[] = [];
  if (switches.eye) extraInit.push('vec4<f32>(0.0, 0.0, 1.0, 0.0)');
  if (switches.hair) extraInit.push('input.tangentWS.xyz');
  if (switches.thinTranslucent) extraInit.push('vec4<f32>(1.0)');
  if (switches.subsurface) extraInit.push('vec4<f32>(1.0)');
  if (switches.diffuseTransmission) extraInit.push('vec4<f32>(0.0)');
  const extraFieldsStr = extraInit.length > 0 ? `, ${extraInit.join(', ')}` : '';
  return `fn default_surface_data(input: SurfaceInput) -> SurfaceData {
  return SurfaceData(
    u_mat.albedo.rgb * input.vertexColor.rgb,
    input.vertexNormalWS,
    saturate(u_mat.pbr_params.y),
    clamp(u_mat.pbr_params.x, 0.045, 1.0),
    u_mat.emissive_occ.rgb,
    1.0,
    saturate(u_mat.albedo.a * input.vertexColor.a),
    u_mat.pbr_params.z,
    0.0${extraFieldsStr}
  );
}`;
}

function hasOpaqueCoverage(cleanPreprocessed: string, hasOwnDefaultSurfaceData: boolean) {
  // Classify the active authored module before the shared fragment template
  // adds conditional clip, hash and LOD-fade code. Keep unknown constructors
  // conservative: the positional SurfaceData constructor can set a cutoff.
  return (
    !hasOwnDefaultSurfaceData &&
    /\bdefault_surface_data\s*\(/.test(cleanPreprocessed) &&
    !/\b(?:alias|discard|alphaClipThreshold)\b|\bSurfaceData\s*\(/.test(cleanPreprocessed)
  );
}

function supportsMaskCoverage(asset: MaterialAsset) {
  const passes = 'passes' in asset ? asset.passes : undefined;
  // The same authored module can be shared by clipped and opaque materials.
  // Only the rigid deferred ABI has matching coverage inputs in all three passes.
  return (
    asset.staticSwitches?.alphaClipping === true &&
    asset.staticSwitches.alphaHash !== true &&
    passes?.some(
      ({ name, renderState }) =>
        name === 'deferred' &&
        renderState?.blend === undefined &&
        renderState?.depthWriteEnabled !== false &&
        renderState?.alphaToCoverageEnabled !== true &&
        !(typeof renderState?.queue === 'number' && renderState.queue >= 3000),
    ) === true
  );
}

function surfaceSwitches(asset: MaterialAsset, rigidAlphaClip: boolean) {
  const passes = 'passes' in asset ? asset.passes : undefined;
  const model = readSurfacePreambleSwitches(asset);
  // The compact custom word has a single owner. Keep the scalar layer and
  // specialized shading models on their existing material paths.
  const diffuseTransmission =
    rigidAlphaClip &&
    asset.staticSwitches?.diffuseTransmission === true &&
    !model.subsurface &&
    !model.thinTranslucent &&
    !model.eye &&
    !model.hair &&
    passes?.some(
      ({ name, renderState }) => name === 'deferred' && renderState?.cullMode === 'none',
    ) === true &&
    !asset.parameters?.some((p) => p.name === 'diffuseTransmission' && p.optional !== true);
  const switches = { ...model, diffuseTransmission };
  const switchSig = `${Number(Boolean(switches.eye))}${Number(Boolean(switches.hair))}${Number(Boolean(switches.thinTranslucent))}${Number(Boolean(switches.subsurface))}${rigidAlphaClip ? ':mask' : ''}${diffuseTransmission ? ':dt' : ''}`;
  return { diffuseTransmission, switches, switchSig };
}

function rigidCoverageFlags(
  plan: ReturnType<typeof buildSurfaceV1Plan>,
  companions: Pick<
    CustomSurfaceResolution,
    'customDeferredGbufferShaderKey' | 'customDepthPrepassShaderKey' | 'customShadowShaderKey'
  >,
  hasAlphaOrClip: boolean,
) {
  if (
    plan.rigidAlphaClip &&
    companions.customDeferredGbufferShaderKey !== undefined &&
    companions.customDepthPrepassShaderKey !== undefined &&
    companions.customShadowShaderKey !== undefined
  )
    return { rigidAlphaClip: true as const };
  return plan.rigidOpaqueSurface && !hasAlphaOrClip ? { rigidOpaqueSurface: true as const } : {};
}

function usesCustomCoverage(
  plan: ReturnType<typeof buildSurfaceV1Plan>,
  vals: Readonly<Record<string, MaterialValue | null | undefined>>,
) {
  return (
    plan.rigidAlphaClip ||
    plan.mentionsAlphaClip ||
    (typeof vals.alphaCutoff === 'number' && vals.alphaCutoff > 0) ||
    (typeof vals.clippingControl === 'object' && vals.clippingControl !== null)
  );
}

function surfaceCoveragePlan(
  asset: MaterialAsset,
  rigid: boolean,
  referencedUvs: readonly number[],
) {
  // Rigid depth and shadow passes only carry UV0. Extra UVs require
  // mesh-specific inputs and must stay on the ordinary Surface path.
  const eligibleCutout = rigid && supportsMaskCoverage(asset);
  const rigidAlphaClip = eligibleCutout && referencedUvs.length === 0;
  // Preserve the declared SurfaceData field when a cutout takes the ordinary path.
  // Only the matched coverage path may encode the compact transmission word.
  const { switches, switchSig } = surfaceSwitches(asset, eligibleCutout);
  const diffuseTransmission = rigidAlphaClip && switches.diffuseTransmission;
  return { rigidAlphaClip, switches, switchSig, diffuseTransmission };
}

function buildSurfaceV1Plan(
  asset: MaterialAsset,
  surfaceModule: string,
  rawWgsl: string,
  templateSources: MaterialTemplateSourcesLike | undefined,
  provider: ShaderSourceProviderLike | undefined,
  forwardExtras = true,
) {
  const passes = 'passes' in asset ? asset.passes : undefined;
  const defines = (
    passes?.[0]?.program as { readonly defines?: Readonly<Record<string, unknown>> } | undefined
  )?.defines;
  const definesKey = buildDefinesKey(defines);
  const preprocessed = linkRuntimeSurface(rawWgsl, defines, definesKey, templateSources, provider);
  const slots = buildParamSlots(asset.parameters, preprocessed);
  const extraTex = buildExtraTextureParamLayout(asset.parameters);
  const usesTime = /\bframeTime\b/.test(preprocessed);
  const motion = analyzeCustomSurfaceVertexMotion(preprocessed);
  const hasDeformVertex = motion.hasDeformVertex;
  const cleanPreprocessed = stripWgslCommentsLocal(preprocessed);
  const hasFinishSurface = /\bfn\s+finish_surface\s*\(/.test(cleanPreprocessed);
  const hasOwnDefaultSurfaceData = /\bfn\s+default_surface_data\s*\(/.test(cleanPreprocessed);
  const isSkinned = detectSurfaceAssetSkinned(asset);
  const rigid = !isSkinned && !hasDeformVertex && !hasFinishSurface;
  const referencedUvs = detectReferencedExtraUvs(cleanPreprocessed);
  const { rigidAlphaClip, switches, switchSig, diffuseTransmission } = surfaceCoveragePlan(
    asset,
    rigid,
    referencedUvs,
  );
  const meshUvMask = hasDeformVertex ? 0 : referencedUvs.reduce((mask, k) => mask | (1 << k), 0);
  const extraUvs = hasDeformVertex ? referencedUvs : [];
  const skinnedBasis = isSkinned && /\bobjectToWorld\b/.test(preprocessed);
  const timeSlot = usesTime ? slots.length : undefined;
  const extraVec4Count = Math.max(1, slots.length + (usesTime ? 1 : 0));
  const sig = `${surfaceModule}|h:${hashWgslSource(preprocessed)}|d:${definesKey}|sk:${Number(isSkinned)}|sw:${switchSig}|fn:${Number(hasFinishSurface)}|${slots.map((s) => `${s.name}:${s.wgslType}`).join(',')}|${extraTex?.sig ?? ''}|${Number(usesTime)}|vp:${Number(motion.hasDeformVertexPrevious)}|${Number(forwardExtras)}`;
  const timeExpr = timeSlot !== undefined ? `u_mat.extra[${timeSlot}].x` : '0.0';
  const vd = buildSurfaceV1VaryingsAndDeform(extraUvs, motion, skinnedBasis, timeExpr);
  const rewritten = preprocessed.replace(/(?<![.\w])material\./g, '_fx_surface_params().');
  const defaultHelperWgsl = hasOwnDefaultSurfaceData
    ? ''
    : `${buildDefaultSurfaceDataHelperWgsl(switches)}\n`;
  const proceduralFragmentWgsl = proceduralPreambleForWgsl(cleanPreprocessed);
  const fragmentSwitches: SurfaceV1PreambleSwitches = { ...switches, fragmentDerivatives: true };
  const fragmentBody = `${proceduralFragmentWgsl}${defaultHelperWgsl}${buildParamsStructAndUnpackerWgsl(slots)}\n${rewritten}`;
  const helperWgsl = `${buildSurfaceV1PreambleWgsl(fragmentSwitches, 'scene')}\n${fragmentBody}`;
  const rtSwitches: SurfaceV1PreambleSwitches = {
    ...switches,
    instancePayload: false,
    fragmentDerivatives: false,
  };
  const rtHelperWgsl = `${buildSurfaceV1PreambleWgsl(rtSwitches)}\n${fragmentBody}`;
  const vertexOnlyPreprocessed = hasDeformVertex
    ? stripNamedWgslFunctions(preprocessed, ['evaluate_surface', 'finish_surface'])
    : '';
  const vertexHelperWgsl = hasDeformVertex
    ? `${buildSurfaceV1PreambleWgsl(rtSwitches)}\n${proceduralPreambleForWgsl(stripWgslCommentsLocal(vertexOnlyPreprocessed))}${buildParamsStructAndUnpackerWgsl(slots)}\n${vertexOnlyPreprocessed.replace(/(?<![.\w])material\./g, '_fx_surface_params().')}`
    : undefined;
  const uniformTimeExpr = timeSlot !== undefined ? `u_custom_params.extra[${timeSlot}].x` : '0.0';
  const uniformSwitches: SurfaceV1PreambleSwitches = {
    ...switches,
    instancePayload: false,
    fragmentDerivatives: true,
  };
  const uniformHelperWgsl = `${buildSurfaceV1PreambleWgsl(uniformSwitches, 'uniform')}\n${fragmentBody}`;
  const uniformVsDeformWgsl = hasDeformVertex
    ? `  let _fx_vs_in = SurfaceVertexInput(local_pos, local_n, uv, uv, uv, uv, uv, uv, uv, uv, ${uniformTimeExpr}, 0.0, 0u, 0u);\n  let _fx_vs_out = deform_vertex(_fx_vs_in);\n  local_pos = _fx_vs_out.positionOS;\n  local_n = _fx_vs_out.normalOS;`
    : undefined;
  const visibilitySurfaceSpec = switches.diffuseTransmission
    ? undefined
    : buildEcsVisibilitySurfaceSpec(
        extraTex,
        slots,
        preprocessed,
        hasFinishSurface,
        extraVec4Count,
      );
  return {
    sig,
    key: `ecs.surface:${sig}`,
    meshUvMask,
    meshUvChannels: [] as readonly number[],
    uniformTimeExpr,
    motion,
    timeExpr,
    skinnedBasis,
    rigidAlphaClip,
    diffuseTransmission,
    visibilitySurfaceSpec,
    slots,
    extraTex,
    hasDeformVertex,
    hasFinishSurface,
    hasSubsurfaceField: switches.subsurface === true,
    isSkinned,
    timeSlot,
    extraVec4Count,
    rigidOpaqueSurface: rigid && hasOpaqueCoverage(cleanPreprocessed, hasOwnDefaultSurfaceData),
    mentionsAlphaClip: /alphaClipThreshold/.test(preprocessed),
    helperWgsl,
    get shadowHelperWgsl() {
      return `${buildSurfaceV1PreambleWgsl(fragmentSwitches, 'shadow')}\n${fragmentBody}`;
    },
    rtHelperWgsl,
    vertexHelperWgsl,
    fsHookWgsl: `  let _fx_frame_time = ${timeExpr};\n${buildSurfaceV1FsHookWgsl(extraUvs, skinnedBasis)}`,
    uniformFallbackSurface: buildUniformFallbackSurfaceSpec(
      sig,
      extraVec4Count,
      uniformHelperWgsl,
      extraUvs,
      skinnedBasis,
      uniformTimeExpr,
      { ...vd, vsDeformWgsl: uniformVsDeformWgsl },
      hasFinishSurface,
      extraTex,
    ),
    ...vd,
  };
}

export function isSingleLayerWaterMaterialAsset(asset: MaterialAsset): boolean {
  return (
    asset.surface?.model === 'single-layer-water' ||
    ('passes' in asset &&
      Array.isArray(asset.passes) &&
      asset.passes.some((pass) => pass.program?.module === 'forgeax::single-layer-water'))
  );
}

export class KernelCustomSurfaceSync {
  private readonly uvPlans = new Map<KernelResourceKey, ReturnType<typeof buildSurfaceV1Plan>>();
  private readonly compiledShaders = new Map<string, KernelResourceKey>();
  private readonly shaderSlots = new Map<KernelResourceKey, readonly CustomSurfaceParamSlot[]>();
  private customRtBuilders: CustomRtWgslBuilders | undefined;

  setCustomRtWgslBuilders(builders: CustomRtWgslBuilders | undefined): void {
    this.customRtBuilders = builders;
  }
  private readonly shaderTimeSlots = new Map<KernelResourceKey, number>();
  private readonly shaderWgslByKey = new Map<KernelResourceKey, string>();
  private readonly surfaceModelProviders: CustomSurfaceModelProvider[] = [];

  registerSurfaceModelProvider(provider: CustomSurfaceModelProvider): void {
    const idx = this.surfaceModelProviders.findIndex((p) => p.model === provider.model);
    if (idx >= 0) this.surfaceModelProviders[idx] = provider;
    else this.surfaceModelProviders.push(provider);
  }

  private registerProviderResolutionSlots(resolved: CustomSurfaceResolution): void {
    const hasParamSlots = resolved.paramSlots !== undefined && resolved.paramSlots.length > 0;
    const hasTimeSlot = resolved.timeSlot !== undefined;
    if (!hasParamSlots && !hasTimeSlot) return;
    const keys: readonly (KernelResourceKey | undefined)[] = [
      resolved.customShaderKey,
      resolved.customShadowShaderKey,
      resolved.customDepthPrepassShaderKey,
      resolved.customScreenShadowShaderKey,
      resolved.customGBufferShaderKey,
      resolved.customDeferredGbufferCompactShaderKey,
      resolved.customDeferredGbufferShaderKey,
      resolved.compactDeferredShaderKey,
      resolved.customCardCaptureShaderKey,
      resolved.customVelocityShaderKey,
    ];
    for (const shaderKey of keys) {
      if (shaderKey === undefined) continue;
      if (hasParamSlots && resolved.paramSlots !== undefined) {
        this.shaderSlots.set(shaderKey, resolved.paramSlots);
      }
      if (hasTimeSlot && resolved.timeSlot !== undefined) {
        this.shaderTimeSlots.set(shaderKey, resolved.timeSlot);
      }
    }
  }

  getTimeSlot = (k: KernelResourceKey): number | undefined => this.shaderTimeSlots.get(k);

  clear(): void {
    this.uvPlans.clear();
    this.compiledShaders.clear();
    this.shaderSlots.clear();
    this.shaderTimeSlots.clear();
    this.shaderWgslByKey.clear();
  }

  repackExtraParams(
    customShaderKey: KernelResourceKey,
    values: Readonly<Record<string, MaterialValue | null | undefined>>,
    elapsedSeconds = 0,
  ): Float32Array | undefined {
    const slots = this.shaderSlots.get(customShaderKey);
    const timeSlot = this.shaderTimeSlots.get(customShaderKey);
    if (!slots?.length && timeSlot === undefined) {
      for (const provider of this.surfaceModelProviders) {
        const repacked = provider.repackExtraParams?.(customShaderKey, values, elapsedSeconds);
        if (repacked !== undefined) return repacked;
      }
      return undefined;
    }
    const base = slots ?? [];
    const packed = packParamValues(base, values);
    if (timeSlot === undefined) return packed;
    const vec4Count = Math.max(base.length, timeSlot + 1);
    const out = new Float32Array(vec4Count * 4);
    out.set(packed.subarray(0, Math.min(packed.length, out.length)));
    out[timeSlot * 4] = elapsedSeconds;
    return out;
  }

  private registerDepthCompanion(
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
        lazy: true,
        ...(customLayout === undefined ? {} : { customMaterialLayout: customLayout }),
        depthStencil: isPrepass
          ? { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'greater' }
          : {
              format: 'depth32float',
              depthWriteEnabled: true,
              depthCompare: 'greater-equal',
              depthBias: 0,
              depthBiasSlopeScale: 0,
              depthBiasClamp: 0,
            },
      });
      if (r.ok) this.compiledShaders.set(key, key);
    }
    return this.compiledShaders.has(key) ? key : undefined;
  }

  private registerSurfaceCardCompanion(
    source: KernelSceneSource,
    baseKey: string,
    plan: ReturnType<typeof buildSurfaceV1Plan>,
    opts: Parameters<typeof buildKernel4BglCustomCardCaptureWgsl>[0],
  ): KernelResourceKey | undefined {
    if (plan.isSkinned) return undefined;
    const ck = `${baseKey}:card`;
    if (!this.compiledShaders.has(ck)) {
      const r = source.registerCustomShader(ck, buildKernel4BglCustomCardCaptureWgsl(opts), {
        colorFormats: ['rgba8unorm', 'rgba8unorm', 'rgba16float'],
        colorTargets: [
          { format: 'rgba8unorm', blendMode: 'none' },
          { format: 'rgba8unorm', blendMode: 'none' },
          { format: 'rgba16float', blendMode: 'none' },
        ],
        depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'greater' },
        sampleCount: 1,
        lazy: true,
        ...(plan.extraTex === undefined ? {} : { customMaterialLayout: plan.extraTex.layout }),
      });
      if (r.ok) this.compiledShaders.set(ck, ck);
    }
    return this.compiledShaders.has(ck) ? ck : undefined;
  }

  private registerDeferredGbufferVariant(
    source: KernelSceneSource,
    shaderKey: string,
    plan: ReturnType<typeof buildSurfaceV1Plan>,
    opts: Parameters<typeof buildKernel4BglCustomDeferredGbufferWgsl>[0],
    compact: boolean,
  ): string {
    if (this.compiledShaders.has(shaderKey)) return shaderKey;
    const wgsl = buildKernel4BglCustomDeferredGbufferWgsl(opts, compact);
    const temporalOpts = {
      ...opts,
      ...(plan.vsPrevDeformWgsl === undefined ? {} : { vsPrevDeformWgsl: plan.vsPrevDeformWgsl }),
    };
    const fragmentEntryPoint = compact ? 'fs_gbuffer_compact' : 'fs_gbuffer';
    const baseColors: readonly GPUTextureFormat[] = compact
      ? ['rgba16float', 'r32uint', 'r32uint', 'r32uint', 'r32uint']
      : ['rgba16float', 'rg32uint', 'r32uint', 'r32uint', 'r32uint', 'rg32uint'];
    const r = source.registerCustomShader(shaderKey, wgsl, {
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint,
      ...(plan.isSkinned ? { skinned: true } : {}),
      colorFormats: [...baseColors],
      lazy: true,
      ...(plan.extraTex === undefined ? {} : { customMaterialLayout: plan.extraTex.layout }),
      temporalVariant: {
        key: `${shaderKey}:temporal`,
        build: () => ({
          code: buildKernel4BglCustomDeferredGbufferWgsl(temporalOpts, compact, true),
          options: {
            vertexEntryPoint: 'vs_main',
            fragmentEntryPoint,
            layoutFamilyId: LAYOUT_FAMILY_DEFERRED_VISIBLE_SURFACE,
            ...(plan.isSkinned ? { skinned: true } : {}),
            colorFormats: [...baseColors, 'rgba16float'],
            ...(plan.extraTex === undefined ? {} : { customMaterialLayout: plan.extraTex.layout }),
          },
        }),
      },
    });
    if (r.ok) this.compiledShaders.set(shaderKey, shaderKey);
    return shaderKey;
  }

  private registerGbufferCompanions(
    source: KernelSceneSource,
    baseKey: string,
    plan: ReturnType<typeof buildSurfaceV1Plan>,
  ): {
    readonly customGBufferShaderKey?: KernelResourceKey;
    readonly customDeferredGbufferCompactShaderKey?: KernelResourceKey | undefined;
    readonly customDeferredGbufferShaderKey?: KernelResourceKey;
    readonly customCardCaptureShaderKey?: KernelResourceKey;
  } {
    const opts = {
      skinned: plan.isSkinned,
      meshUvChannels: plan.meshUvChannels,
      opaqueAfterCoverage: plan.rigidAlphaClip,
      surfaceDiffuseTransmission: plan.diffuseTransmission,
      extraVec4Count: plan.extraVec4Count,
      ...(plan.extraTex === undefined ? {} : { extraGroup1BindingsWgsl: plan.extraTex.wgsl }),
      helperWgsl: plan.helperWgsl,
      ...(plan.extraVaryings.length > 0 ? { extraVaryings: plan.extraVaryings } : {}),
      ...(plan.vsDeformWgsl === undefined ? {} : { vsDeformWgsl: plan.vsDeformWgsl }),
      ...(plan.vsExtraWgsl === undefined ? {} : { vsExtraVaryingsWgsl: plan.vsExtraWgsl }),
      fsSurfaceWgsl: plan.fsHookWgsl,
    };
    const cardKey = this.registerSurfaceCardCompanion(source, baseKey, plan, opts);
    if (plan.hasFinishSurface) {
      return cardKey === undefined ? {} : { customCardCaptureShaderKey: cardKey };
    }
    const fgk = `${baseKey}:fgbuf`;
    if (!this.compiledShaders.has(fgk)) {
      const r = source.registerCustomShader(fgk, buildKernel4BglCustomGBufferWgsl(opts), {
        ...(plan.isSkinned ? { skinned: true } : {}),
        colorFormats: ['rgba16float', 'rgba8unorm', 'rgba8unorm', 'rgba8unorm'],
        sampleCount: 1,
        lazy: true,
        ...(plan.extraTex === undefined ? {} : { customMaterialLayout: plan.extraTex.layout }),
      });
      if (r.ok) this.compiledShaders.set(fgk, fgk);
    }
    const dgk = this.registerDeferredGbufferVariant(source, `${baseKey}:gbuf`, plan, opts, false);
    const dgkCompact = this.registerDeferredGbufferVariant(
      source,
      `${baseKey}:gbuf:compact`,
      plan,
      opts,
      true,
    );
    return {
      ...(this.compiledShaders.has(fgk) ? { customGBufferShaderKey: fgk } : {}),
      ...(this.compiledShaders.has(dgk) ? { customDeferredGbufferShaderKey: dgk } : {}),
      ...(this.compiledShaders.has(dgkCompact)
        ? { customDeferredGbufferCompactShaderKey: dgkCompact }
        : {}),
      ...(cardKey === undefined ? {} : { customCardCaptureShaderKey: cardKey }),
    };
  }

  private registerRtHitEvalCompanion(
    source: KernelSceneSource,
    baseKey: string,
    plan: ReturnType<typeof buildSurfaceV1Plan>,
  ): {
    readonly customRtHitEvalShaderKey?: KernelResourceKey;
    readonly customRtHitEvalExtraBindings?: readonly DynamicGiCustomHitExtraBinding[];
    readonly customRtWpoDeformShaderKey?: KernelResourceKey;
  } {
    const hk = `${baseKey}:rt-hit-eval`;
    const extraBindings: DynamicGiCustomHitExtraBinding[] = [];
    if (plan.extraTex !== undefined) {
      for (const le of plan.extraTex.layout) {
        if (le.binding >= 7) {
          extraBindings.push({ binding: 7 + le.binding, sourceGroup1Binding: le.binding });
        }
      }
    }
    if (!this.compiledShaders.has(hk) && this.customRtBuilders !== undefined) {
      const wgsl = this.customRtBuilders.buildHitEval({
        helperWgsl: plan.rtHelperWgsl,
        extraTexWgsl: plan.extraTex?.wgsl,
        extraVec4Count: plan.extraVec4Count,
        timeSlot: plan.timeSlot,
        hasFinishSurface: plan.hasFinishSurface,
        hasSubsurfaceField: plan.hasSubsurfaceField,
      });
      if (wgsl !== undefined) {
        const r = source.registerCustomShader(hk, wgsl, {
          computeEntryPoint: 'cs_eval_hit_surface',
          layoutFamilyId: 0,
          lazy: true,
          label: `rt-hit-eval:${baseKey}`,
        });
        if (r.ok) this.compiledShaders.set(hk, hk);
      }
    }
    let wpoKey: KernelResourceKey | undefined;
    if (plan.hasDeformVertex && !plan.isSkinned && plan.vertexHelperWgsl !== undefined) {
      const wk = `${baseKey}:rt-wpo-deform`;
      if (!this.compiledShaders.has(wk) && this.customRtBuilders !== undefined) {
        const wpoWgsl = this.customRtBuilders.buildWpoDeform({
          vertexHelperWgsl: plan.vertexHelperWgsl,
          extraVec4Count: plan.extraVec4Count,
          timeSlot: plan.timeSlot,
        });
        if (wpoWgsl !== undefined) {
          const r = source.registerCustomShader(wk, wpoWgsl, {
            computeEntryPoint: 'cs_rt_wpo_deform',
            layoutFamilyId: 0,
            lazy: true,
            label: `rt-wpo-deform:${baseKey}`,
          });
          if (r.ok) this.compiledShaders.set(wk, wk);
        }
      }
      if (this.compiledShaders.has(wk)) wpoKey = wk;
    }
    return {
      ...(this.compiledShaders.has(hk) ? { customRtHitEvalShaderKey: hk } : {}),
      ...(this.compiledShaders.has(hk) && extraBindings.length > 0
        ? { customRtHitEvalExtraBindings: extraBindings }
        : {}),
      ...(wpoKey === undefined ? {} : { customRtWpoDeformShaderKey: wpoKey }),
    };
  }

  // Card capture and ray tracing are optional. A raster companion that
  // participates in this material must agree with the main shader.
  private hasGbufferPrograms(
    plan: ReturnType<typeof buildSurfaceV1Plan>,
    keys: ReturnType<KernelCustomSurfaceSync['registerGbufferCompanions']>,
  ): boolean {
    return (
      plan.hasFinishSurface ||
      (keys.customGBufferShaderKey !== undefined &&
        keys.customDeferredGbufferShaderKey !== undefined &&
        keys.customDeferredGbufferCompactShaderKey !== undefined)
    );
  }

  private registerCompanions(
    source: KernelSceneSource,
    baseKey: string,
    plan: ReturnType<typeof buildSurfaceV1Plan>,
    hasDeformOrClip: boolean,
  ) {
    if ((source as { readonly supportsScene4Bgl?: boolean }).supportsScene4Bgl === false) {
      return {};
    }
    let shadowKey: string | undefined;
    let prepassKey: string | undefined;
    if (hasDeformOrClip) {
      const depthOpts = {
        skinned: plan.isSkinned,
        extraVec4Count: plan.extraVec4Count,
        ...(plan.rigidAlphaClip ? { surfaceCoverage: { timeSlot: plan.timeSlot } } : {}),
        ...(plan.extraTex === undefined ? {} : { extraGroup1BindingsWgsl: plan.extraTex.wgsl }),
        ...(plan.vsDeformWgsl === undefined ? {} : { vsDeformWgsl: plan.vsDeformWgsl }),
      };
      shadowKey = this.registerDepthCompanion(
        source,
        `${baseKey}:shadow`,
        buildKernel4BglCustomShadowCasterWgsl({ ...depthOpts, helperWgsl: plan.shadowHelperWgsl }),
        plan.isSkinned,
        plan.extraTex?.layout,
        false,
      );
      prepassKey = this.registerDepthCompanion(
        source,
        `${baseKey}:prepass`,
        buildForwardDepthPrepassCustomWgsl({ ...depthOpts, helperWgsl: plan.helperWgsl }),
        plan.isSkinned,
        plan.extraTex?.layout,
        true,
      );
    }
    if (hasDeformOrClip && (shadowKey === undefined || prepassKey === undefined)) return undefined;
    const colors = this.registerGbufferCompanions(source, baseKey, plan);
    if (!this.hasGbufferPrograms(plan, colors)) return undefined;
    return {
      ...(shadowKey === undefined ? {} : { customShadowShaderKey: shadowKey }),
      ...(prepassKey === undefined ? {} : { customDepthPrepassShaderKey: prepassKey }),
      ...colors,
      ...this.registerRtHitEvalCompanion(source, baseKey, plan),
    };
  }

  private ensureMainRegistered(
    source: KernelSceneSource,
    plan: ReturnType<typeof buildSurfaceV1Plan>,
    forwardExtras: boolean,
  ): KernelResourceKey | undefined {
    const cached = this.compiledShaders.get(plan.sig);
    if (cached !== undefined) return cached;
    const fullWgsl = buildKernel4BglCustomSurfaceProgram({
      skinned: plan.isSkinned,
      meshUvChannels: plan.meshUvChannels,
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
    this.shaderWgslByKey.set(
      plan.key,
      source.getCustomShaderCode?.(plan.key) ?? linkForwardPass(fullWgsl, false).code,
    );
    if (plan.timeSlot !== undefined) this.shaderTimeSlots.set(plan.key, plan.timeSlot);
    return plan.key;
  }

  meshUvMask(key: KernelResourceKey): number {
    return this.uvPlans.get(key)?.meshUvMask ?? 0;
  }

  /** A Surface can be shared by meshes with different UV streams. Only require
   * attributes present in this draw. Missing channels retain the UV0 fallback. */
  resolveMeshUvs(source: KernelSceneSource, key: KernelResourceKey, mask: number) {
    const base = this.uvPlans.get(key);
    if (base === undefined || !(mask & base.meshUvMask)) return undefined;
    const active = mask & base.meshUvMask;
    const channels: number[] = [];
    for (let k = 1; k <= 7; ++k) if (active & (1 << k)) channels.push(k);
    const sig = `${base.sig}|uv:${active}`;
    const vd = buildSurfaceV1VaryingsAndDeform(
      channels,
      base.motion,
      base.skinnedBasis,
      base.timeExpr,
    );
    const plan = {
      ...base,
      sig,
      key: `ecs.surface:${sig}`,
      meshUvChannels: channels,
      ...vd,
      uniformFallbackSurface: {
        ...base.uniformFallbackSurface,
        key: `ecs.uf.surface:${sig}`,
        meshUvChannels: channels,
        extraVaryings: vd.extraVaryings,
        vsExtraVaryingsWgsl: vd.vsExtraWgsl,
        fsSurfaceWgsl: buildUniformSurfaceV1FsHookWgsl(
          channels,
          base.skinnedBasis,
          base.uniformTimeExpr,
        ),
      },
      fsHookWgsl: `  let _fx_frame_time = ${base.timeExpr};\n${buildSurfaceV1FsHookWgsl(channels, base.skinnedBasis)}`,
    };
    const forwardExtras =
      (source as { readonly supportsForwardExtras?: boolean }).supportsForwardExtras !== false;
    const customShaderKey = this.ensureMainRegistered(source, plan, forwardExtras);
    if (customShaderKey === undefined) return undefined;
    if (source.supportsScene4Bgl === false) return { customShaderKey };
    const colors = this.registerGbufferCompanions(source, plan.key, plan);
    if (!this.hasGbufferPrograms(plan, colors)) return undefined;
    return { customShaderKey, ...colors };
  }

  private resolveWithProvider(
    source: KernelSceneSource,
    asset: MaterialAsset,
    surfaceModule: string,
    provider: ShaderSourceProviderLike | undefined,
    elapsedSeconds: number,
    cookedArtifactKey: string | undefined,
    templateSources: MaterialTemplateSourcesLike | undefined,
    vals: Readonly<Record<string, MaterialValue | null | undefined>>,
    passIndex = 0,
  ): CustomSurfaceResolution | undefined | null {
    const rawWgsl =
      readInlineSurfaceWgsl(asset, passIndex) ??
      templateSources?.project?.[surfaceModule] ??
      templateSources?.engine?.[surfaceModule] ??
      resolveSurfaceModuleWgsl(surfaceModule, provider) ??
      extractCookedSurfaceModuleWgsl(cookedArtifactKey, provider);
    if (rawWgsl === undefined) return undefined;
    const forwardExtras =
      (source as { readonly supportsForwardExtras?: boolean }).supportsForwardExtras !== false;
    const plan = buildSurfaceV1Plan(
      asset,
      surfaceModule,
      rawWgsl,
      templateSources,
      provider,
      forwardExtras,
    );
    const shaderKey = this.ensureMainRegistered(source, plan, forwardExtras);
    if (shaderKey === undefined) return null;
    const hasAlphaOrClip = usesCustomCoverage(plan, vals);
    const companions = this.registerCompanions(
      source,
      plan.key,
      plan,
      plan.hasDeformVertex || hasAlphaOrClip,
    );
    if (companions === undefined) return null;
    if (plan.meshUvMask !== 0) this.uvPlans.set(shaderKey, plan);
    const extraParams =
      this.repackExtraParams(shaderKey, vals, elapsedSeconds) ?? packParamValues(plan.slots, vals);
    return {
      customShaderKey: shaderKey,
      ...rigidCoverageFlags(plan, companions, hasAlphaOrClip),
      ...companions,
      ...(plan.isSkinned ? { skinned: true } : {}),
      ...(plan.hasFinishSurface ? { forwardOnlyInDeferred: true } : {}),
      extraParams,
      compiledWgsl: source.getCustomShaderCode?.(shaderKey) ?? this.shaderWgslByKey.get(shaderKey),
      surfaceModule,
      ...(plan.visibilitySurfaceSpec === undefined
        ? {}
        : { visibilitySurfaceSpec: plan.visibilitySurfaceSpec }),
      ...(plan.extraTex === undefined ? {} : { customTextureParams: plan.extraTex.params }),
    };
  }

  private ensureMediumRegistered(
    source: KernelSceneSource,
    asset: MaterialAsset,
    surfaceModule: string,
    rawWgsl: string,
    mediumHooks: CustomSurfaceMediumHooks,
  ):
    | {
        readonly shaderKey: KernelResourceKey;
        readonly slots: readonly PackedParamSlot[];
        readonly extraTex: ExtraTextureParamLayout | undefined;
      }
    | undefined {
    const passes = 'passes' in asset ? asset.passes : undefined;
    const defines = (
      passes?.[0]?.program as { readonly defines?: Readonly<Record<string, unknown>> } | undefined
    )?.defines;
    const definesKey = buildDefinesKey(defines);
    const preprocessed = stripPreprocessorIfdefBlocks(stripModuleDirectives(rawWgsl), defines);
    const slots = buildParamSlots(asset.parameters, preprocessed);
    const extraTex = buildExtraTextureParamLayout(asset.parameters);
    const usesTime = /\bframeTime\b/.test(preprocessed);
    const timeSlot = usesTime ? slots.length : undefined;
    const isV2 =
      rawWgsl.includes('single_layer_medium_surface_v2') ||
      rawWgsl.includes('SingleLayerMediumOutputV2');
    const dynFields = (
      asset as {
        readonly surface?: {
          readonly dynamicInput?: {
            readonly name?: string;
            readonly fields?: readonly { readonly name: string; readonly type: string }[];
          };
        };
      }
    ).surface?.dynamicInput;
    const dynSig = dynFields?.name
      ? `${dynFields.name}:${(dynFields.fields ?? []).map((f) => `${f.name}@${f.type}`).join(',')}`
      : '';
    const forwardExtras =
      (source as { readonly supportsForwardExtras?: boolean }).supportsForwardExtras !== false;
    const sig = `medium:${surfaceModule}|h:${hashWgslSource(rawWgsl)}|df:${definesKey}|v:${isV2 ? 2 : 1}|s:${slots.map((s) => `${s.name}:${s.wgslType}`).join(',')}|t:${extraTex?.sig ?? ''}|d:${dynSig}|tm:${Number(usesTime)}|fe:${Number(forwardExtras)}`;
    const existing = this.compiledShaders.get(sig);
    if (existing !== undefined) return { shaderKey: existing, slots, extraTex };
    const cleaned = preprocessed.replace(/(?<![.\w])material\./g, '_fx_surface_params().');
    const fullWgsl = mediumHooks.compileSingleLayerMedium(asset, cleaned, {
      isV2,
      extraVec4Count: Math.max(1, slots.length + (usesTime ? 1 : 0)),
      timeExpr: timeSlot !== undefined ? `u_mat.extra[${timeSlot}].x` : '0.0',
      paramsStructWgsl: buildParamsStructAndUnpackerWgsl(slots),
      extraGroup1BindingsWgsl: extraTex?.wgsl,
      forwardExtras,
    });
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
      customMaterialLayout: [
        ...(extraTex?.layout ?? STANDARD_GROUP1_LAYOUT),
        ...(mediumHooks.mediumExtraGroup1Layout ?? []),
      ],
    });
    if (!reg.ok) return undefined;
    this.compiledShaders.set(sig, key);
    this.shaderSlots.set(key, slots);
    this.shaderWgslByKey.set(key, fullWgsl);
    if (timeSlot !== undefined) this.shaderTimeSlots.set(key, timeSlot);
    return { shaderKey: key, slots, extraTex };
  }

  private resolveMediumWithProvider(
    source: KernelSceneSource,
    asset: MaterialAsset,
    surfaceModule: string,
    provider: ShaderSourceProviderLike | undefined,
    elapsedSeconds: number,
    cookedArtifactKey: string | undefined,
    templateSources: MaterialTemplateSourcesLike | undefined,
    vals: Readonly<Record<string, MaterialValue | null | undefined>>,
    mediumHooks: CustomSurfaceMediumHooks,
  ): CustomSurfaceResolution | undefined | null {
    const rawWgsl =
      templateSources?.project?.[surfaceModule] ??
      templateSources?.engine?.[surfaceModule] ??
      resolveSurfaceModuleWgsl(surfaceModule, provider) ??
      extractCookedSurfaceModuleWgsl(cookedArtifactKey, provider);
    if (rawWgsl === undefined) return undefined;
    const reg = this.ensureMediumRegistered(source, asset, surfaceModule, rawWgsl, mediumHooks);
    if (!reg) return null;
    const extraParams =
      this.repackExtraParams(reg.shaderKey, vals, elapsedSeconds) ??
      packParamValues(reg.slots, vals);
    return {
      customShaderKey: reg.shaderKey,
      extraParams,
      requiresSceneBackdrop: true,
      isSingleLayerMedium: true,
      compiledWgsl:
        source.getCustomShaderCode?.(reg.shaderKey) ?? this.shaderWgslByKey.get(reg.shaderKey),
      surfaceModule,
      ...(reg.extraTex === undefined ? {} : { customTextureParams: reg.extraTex.params }),
    };
  }

  private resolveLegacyWithProvider(
    source: KernelSceneSource,
    asset: MaterialAsset,
    moduleName: string,
    provider: ShaderSourceProviderLike | undefined,
    cookedArtifactKey: string | undefined,
    passIndex: number,
    vals: Readonly<Record<string, MaterialValue | null | undefined>>,
  ): CustomSurfaceResolution | undefined | null {
    const passes = 'passes' in asset ? asset.passes : undefined;
    const defines = (
      passes?.[passIndex]?.program as
        | { readonly defines?: Readonly<Record<string, unknown>> }
        | undefined
    )?.defines;
    const definesKey = buildDefinesKey(defines);
    const rawWgsl =
      (cookedArtifactKey
        ? resolveSurfaceModuleWgsl(cookedArtifactKey, provider, definesKey)
        : undefined) ?? resolveSurfaceModuleWgsl(moduleName, provider, definesKey);
    if (rawWgsl === undefined) return undefined;
    const cleanedWgsl = stripPreprocessorIfdefBlocks(stripModuleDirectives(rawWgsl), defines);
    const extraTex = buildExtraTextureParamLayout(asset.parameters);
    const plan = prepareLegacyModulePlan({
      asset,
      moduleName,
      cookedArtifactKey,
      passIndex,
      definesKey,
      cleanedWgsl,
      explicitSlots: buildParamSlots(asset.parameters),
      extraTex,
    });
    if (!plan) return undefined;
    let shaderKey = this.compiledShaders.get(plan.sig);
    if (shaderKey === undefined) {
      const fullWgsl = plan.buildFullWgsl();
      const key = `ecs.legacy:${plan.sig}`;
      if (!source.registerCustomShader(key, fullWgsl, plan.shaderOpts).ok) return null;
      shaderKey = key;
      this.compiledShaders.set(plan.sig, shaderKey);
      this.shaderSlots.set(shaderKey, plan.slots);
      this.shaderWgslByKey.set(shaderKey, fullWgsl);
    }
    return {
      customShaderKey: shaderKey,
      extraParams: packParamValues(plan.slots, vals),
      ...(plan.hasBlend ? {} : { preserveAuthoredAlpha: true }),
      ...(extraTex === undefined ? {} : { customTextureParams: extraTex.params }),
    };
  }

  hasCustomPass(
    asset: MaterialAsset,
    passIndex: number,
    mediumHooks?: CustomSurfaceMediumHooks,
  ): boolean {
    if (passIndex === 0 && this.surfaceModelProviders.some((p) => p.matches(asset))) {
      return true;
    }
    // Single-Layer Water shaders target SingleLayerWaterSurfaceInput, not surface_v1.
    // When no SLW provider is registered (e.g. lightweight thumbnail host), skip custom
    // surface_v1 compilation so the bridge lowers a clean standalone water preview fallback.
    if (passIndex === 0 && isSingleLayerWaterMaterialAsset(asset)) {
      return false;
    }
    if (
      passIndex === 0 &&
      mediumHooks?.isSingleLayerMedium(asset) === true &&
      mediumHooks.readSingleLayerMediumModule(asset) !== undefined
    ) {
      return true;
    }
    if (readCustomSurfaceModuleName(asset, passIndex) !== undefined) return true;
    return readCustomPassModuleName(asset, passIndex) !== undefined;
  }

  usesTimeSlot(customShaderKey: KernelResourceKey): boolean {
    if (this.shaderTimeSlots.has(customShaderKey)) return true;
    return this.surfaceModelProviders.some((p) => p.usesTimeSlot?.(customShaderKey) === true);
  }

  private resolveViaSurfaceModelProvider(
    source: KernelSceneSource,
    asset: MaterialAsset,
    shaderRegistry: ShaderSourceProviderLike | undefined,
    fallbackShaderRegistry: ShaderSourceProviderLike | undefined,
    elapsedSeconds: number,
    templateSources: MaterialTemplateSourcesLike | undefined,
    resolvedValues: Readonly<Record<string, MaterialValue | null | undefined>>,
  ): CustomSurfaceResolution | undefined {
    const primary = shaderRegistry ?? fallbackShaderRegistry;
    for (const provider of this.surfaceModelProviders) {
      if (!provider.matches(asset)) continue;
      const invoke = (reg: ShaderSourceProviderLike | undefined) =>
        provider.resolve({
          source,
          asset,
          shaderRegistry: reg,
          elapsedSeconds,
          templateSources,
          values: resolvedValues,
        });
      const resolved =
        invoke(primary) ??
        (fallbackShaderRegistry !== undefined && fallbackShaderRegistry !== primary
          ? invoke(fallbackShaderRegistry)
          : undefined);
      if (resolved !== undefined) {
        this.registerProviderResolutionSlots(resolved);
        return resolved.surfaceModel === undefined
          ? { ...resolved, surfaceModel: provider.model }
          : resolved;
      }
    }
    return undefined;
  }

  /** Missing sources allow another provider. A rejected shader (null) must retry this exact pass. */
  resolvePass(
    source: KernelSceneSource,
    asset: MaterialAsset,
    passIndex: number,
    shaderRegistry: ShaderSourceProviderLike | undefined,
    fallbackShaderRegistry: ShaderSourceProviderLike | undefined,
    cookedArtifactKey: string | undefined,
    elapsedSeconds = 0,
    templateSources?: MaterialTemplateSourcesLike,
    linearValues?: Readonly<Record<string, MaterialValue | null | undefined>>,
    mediumHooks?: CustomSurfaceMediumHooks,
  ): CustomSurfaceResolution | undefined | null {
    const vals = linearValues ?? asset.values ?? {};
    if (passIndex === 0) {
      const provided = this.resolveViaSurfaceModelProvider(
        source,
        asset,
        shaderRegistry,
        fallbackShaderRegistry,
        elapsedSeconds,
        templateSources,
        vals,
      );
      if (provided !== undefined) return provided;
      if (isSingleLayerWaterMaterialAsset(asset)) return undefined;
    }
    const tryBoth = (
      fn: (p: ShaderSourceProviderLike | undefined) => CustomSurfaceResolution | undefined | null,
    ) => {
      const result = fn(shaderRegistry);
      return result === undefined && fallbackShaderRegistry ? fn(fallbackShaderRegistry) : result;
    };
    if (passIndex === 0 && mediumHooks?.isSingleLayerMedium(asset)) {
      const medMod = mediumHooks.readSingleLayerMediumModule(asset);
      if (medMod) {
        return tryBoth((p) =>
          this.resolveMediumWithProvider(
            source,
            asset,
            medMod,
            p,
            elapsedSeconds,
            cookedArtifactKey,
            templateSources,
            vals,
            mediumHooks,
          ),
        );
      }
    }
    const surfaceModule = readCustomSurfaceModuleName(asset, passIndex);
    if (surfaceModule !== undefined) {
      return tryBoth((p) =>
        this.resolveWithProvider(
          source,
          asset,
          surfaceModule,
          p,
          elapsedSeconds,
          cookedArtifactKey,
          templateSources,
          vals,
          passIndex,
        ),
      );
    }
    const legacyModule = readCustomPassModuleName(asset, passIndex);
    return legacyModule
      ? tryBoth((p) =>
          this.resolveLegacyWithProvider(
            source,
            asset,
            legacyModule,
            p,
            cookedArtifactKey,
            passIndex,
            vals,
          ),
        )
      : undefined;
  }

  resolveSurface(
    source: KernelSceneSource,
    asset: MaterialAsset,
    shaderRegistry: ShaderSourceProviderLike | undefined,
    fallbackShaderRegistry: ShaderSourceProviderLike | undefined,
    cookedArtifactKey: string | undefined,
    elapsedSeconds = 0,
    templateSources?: MaterialTemplateSourcesLike,
    linearValues?: Readonly<Record<string, MaterialValue | null | undefined>>,
    mediumHooks?: CustomSurfaceMediumHooks,
  ): CustomSurfaceResolution | undefined {
    return (
      this.resolvePass(
        source,
        asset,
        0,
        shaderRegistry,
        fallbackShaderRegistry,
        cookedArtifactKey,
        elapsedSeconds,
        templateSources,
        linearValues,
        mediumHooks,
      ) ?? undefined
    );
  }
}

const VEL_BUF_VERTEX_COPY_DST = 0x20 | 0x08;

function writeCustomVelNormalAndUv(
  out: Float32Array,
  d: number,
  i: number,
  nrmW: import('./vertex-streams.js').KernelMeshAttributeWindowLike | undefined,
  unpackedN: Float32Array | undefined,
  uvW: import('./vertex-streams.js').KernelMeshAttributeWindowLike | undefined,
): void {
  if (nrmW) {
    const ns = nrmW.offset + i * nrmW.stride;
    out[d + 3] = nrmW.data[ns] ?? 0;
    out[d + 4] = nrmW.data[ns + 1] ?? 0;
    out[d + 5] = nrmW.data[ns + 2] ?? 0;
  } else if (unpackedN) {
    out[d + 3] = unpackedN[i * 3] ?? 0;
    out[d + 4] = unpackedN[i * 3 + 1] ?? 0;
    out[d + 5] = unpackedN[i * 3 + 2] ?? 0;
  } else {
    out[d + 4] = 1;
  }
  if (uvW) {
    const us = uvW.offset + i * uvW.stride;
    out[d + 6] = uvW.data[us] ?? 0;
    out[d + 7] = uvW.data[us + 1] ?? 0;
  }
}

function writeCustomVelSkinWeights(
  out: Float32Array,
  d: number,
  i: number,
  jW: import('./vertex-streams.js').KernelMeshAttributeWindowLike,
  wW: import('./vertex-streams.js').KernelMeshAttributeWindowLike,
  wSc: number,
): void {
  const js = jW.offset + i * jW.stride;
  for (let k = 0; k < 4; k++) out[d + 12 + k] = jW.data[js + k] ?? 0;
  const ws = wW.offset + i * wW.stride;
  const [w0, w1, w2, w3] = [
    (wW.data[ws] ?? 0) * wSc,
    (wW.data[ws + 1] ?? 0) * wSc,
    (wW.data[ws + 2] ?? 0) * wSc,
    (wW.data[ws + 3] ?? 0) * wSc,
  ];
  const sum = w0 + w1 + w2 + w3;
  const inv = sum > 1e-6 ? 1 / sum : 0;
  out[d + 16] = inv > 0 ? w0 * inv : 1;
  out[d + 17] = w1 * inv;
  out[d + 18] = w2 * inv;
  out[d + 19] = w3 * inv;
}

export function buildKernelCustomVelocityVb(
  mesh: import('@forgeax/engine-types').MeshAsset,
  skinned: boolean,
  getAttrWin: (
    m: import('@forgeax/engine-types').MeshAsset,
    name: string,
  ) => import('./vertex-streams.js').KernelMeshAttributeWindowLike | undefined,
  unpackNormal?: (m: import('@forgeax/engine-types').MeshAsset) => Float32Array | undefined,
): Float32Array | undefined {
  const posW = getAttrWin(mesh, 'position');
  if (!posW || posW.count <= 0) return undefined;
  const n = posW.count;
  const nrmW = getAttrWin(mesh, 'normal');
  const uvW = getAttrWin(mesh, 'uv');
  const unpackedN = !nrmW && mesh.attributes.tangentFrame ? unpackNormal?.(mesh) : undefined;
  const jW = skinned ? getAttrWin(mesh, 'skinIndex') : undefined;
  const wW = skinned ? getAttrWin(mesh, 'skinWeight') : undefined;
  if (skinned && (!jW || !wW)) return undefined;
  const stride = skinned ? 20 : 8;
  const out = new Float32Array(n * stride);
  const wSc =
    wW?.data instanceof Uint8Array ? 1 / 255 : wW?.data instanceof Uint16Array ? 1 / 65535 : 1;
  for (let i = 0; i < n; i++) {
    const d = i * stride;
    const ps = posW.offset + i * posW.stride;
    out[d] = posW.data[ps] ?? 0;
    out[d + 1] = posW.data[ps + 1] ?? 0;
    out[d + 2] = posW.data[ps + 2] ?? 0;
    writeCustomVelNormalAndUv(out, d, i, nrmW, unpackedN, uvW);
    if (skinned && jW && wW) writeCustomVelSkinWeights(out, d, i, jW, wW, wSc);
  }
  return out;
}

export class KernelCustomVelocityTracker {
  private readonly vbs = new Map<string, { rev: number; buf: import('../handles.js').BufferId }>();
  private readonly codeCache = new Map<string, string>();
  private readonly entitySig = new Map<number, string>();
  private readonly pendingSig = new Map<number, string | null>();
  private retainedAssets: import('./skin-palette-manager.js').SkinVelBufferApi | undefined;

  finishVelocity(submitted: boolean): void {
    if (submitted) {
      for (const [eNum, sig] of this.pendingSig) {
        if (sig === null) this.entitySig.delete(eNum);
        else this.entitySig.set(eNum, sig);
      }
    }
    this.pendingSig.clear();
  }

  resetHistory(): void {
    this.entitySig.clear();
    this.pendingSig.clear();
  }

  dispose(): void {
    for (const v of this.vbs.values()) this.retainedAssets?.destroyBuffer(v.buf);
    this.vbs.clear();
    this.codeCache.clear();
    this.entitySig.clear();
    this.pendingSig.clear();
  }

  clearEntityProgram(eNum: number) {
    if (this.entitySig.has(eNum)) {
      this.pendingSig.set(eNum, null);
      return { materialReplaced: true, hasAnimatedMotion: false };
    }
    return undefined;
  }

  resolveEntity(params: {
    readonly eNum: number;
    readonly matHandle: number;
    readonly meshHandle: number;
    readonly mode: 'rigid' | 'skinned';
    readonly supportsCompute: boolean;
    readonly assets: import('./skin-palette-manager.js').SkinVelBufferApi;
    readonly prog: ResolvedCustomSurfaceVelocityProgram | undefined;
    readonly readMeshRevision: () => number;
    readonly buildPackedVb: () => Float32Array | undefined;
    readonly readLiveValues: () => Readonly<Record<string, MaterialValue | null | undefined>>;
  }): import('./skin-palette-manager.js').VelocityCustomSurfaceResolution | undefined {
    this.retainedAssets = params.assets;
    if (!params.prog) return this.clearEntityProgram(params.eNum);
    const prevSig = this.entitySig.get(params.eNum);
    const nextSig = `${params.matHandle}|${params.prog.key}`;
    const materialReplaced = prevSig !== undefined && prevSig !== nextSig;
    this.pendingSig.set(params.eNum, nextSig);

    const vbKey = `${params.meshHandle}:${params.mode}`;
    const curRev = params.readMeshRevision();
    let vbRec = this.vbs.get(vbKey);
    if (!vbRec || vbRec.rev !== curRev) {
      const packed = params.buildPackedVb();
      if (!packed) return { materialReplaced, hasAnimatedMotion: params.prog.hasAnimatedMotion };
      if (vbRec) params.assets.destroyBuffer(vbRec.buf);
      const cr = params.assets.createBuffer({
        size: Math.max(32, packed.byteLength),
        usage: VEL_BUF_VERTEX_COPY_DST,
        label: `vel.custom.${vbKey}`,
      });
      if (!cr.ok) return { materialReplaced, hasAnimatedMotion: params.prog.hasAnimatedMotion };
      params.assets.writeBuffer(
        cr.value,
        0,
        new Uint8Array(packed.buffer, packed.byteOffset, packed.byteLength),
      );
      vbRec = { rev: curRev, buf: cr.value };
      this.vbs.set(vbKey, vbRec);
    }

    const useUniform = !params.supportsCompute;
    const codeKey = `${params.prog.key}|${params.mode}|u:${Number(useUniform)}`;
    let code = this.codeCache.get(codeKey);
    if (code === undefined) {
      code = params.prog.buildCode(params.mode, useUniform);
      this.codeCache.set(codeKey, code);
    }
    return {
      spec: {
        key: codeKey,
        code,
        vertexBuf: vbRec.buf,
        extraParams: params.prog.packValues(params.readLiveValues()),
      },
      materialReplaced,
      hasAnimatedMotion: params.prog.hasAnimatedMotion,
    };
  }
}
