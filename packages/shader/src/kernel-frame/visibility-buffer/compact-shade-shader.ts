import { STANDARD_MATERIAL_LOBES_WGSL_ASSETS } from '../../kernel/wgsl-slices/standard-material-lobes.js';
// Single-source Compact GBuffer compute shading generator (@compute @workgroup_size(64)).
// Shares the exact Standard surface evaluation and encodeCompactStandardGBuffer logic with
// fs_gbuffer_compact, emitted into a single @group(0) layout compatible with dispatchIndirect.

import {
  STANDARD_GBUFFER_OUTPUT_WGSL,
  STANDARD_GBUFFER_WGSL,
  TBN_FULL_WGSL,
  TEXTURE_COORDINATES_WGSL,
} from '../../embedded-wgsl.js';
import {
  analyzeSurfaceV1Module,
  buildFragmentMaterialSamplingWgsl,
  buildSharedCompactGbufferAssignWgsl,
} from '../../kernel/standard-material-lobes-wgsl.js';
import { getPhysicalMaterialWgsl } from '../../physical-material-registry.js';
import {
  KERNEL_SCENE_OBJECT,
  KERNEL_STANDARD_VIEW_UNIFORM,
  KERNEL_VIEW_FLAG_EXTERNAL_OPAQUE_FOG,
  KERNEL_WGSL_HDR_GUARD,
  kernelWgslApplyFog,
} from '../shared-shaders.js';
import {
  resolveStandardMaterialSlotIndex,
  type StandardMaterialProgramKey,
  samplerDescDigestKey,
} from '../standard-material-contract.js';
import {
  deriveStandardMaterialProgramKey,
  isNonIdentityExtendedMapSlot,
  type ResolvedMaterialGroup1Plan,
  resolveMaterialGroup1Plan,
  WGSL_SLOT_TEXTURE_IDENT,
} from '../standard-material-shader-layout.js';
import { buildVisibilityBarycentricDerivativesWgsl } from './barycentric-derivatives-wgsl.js';
import {
  classifyVisibilityMaterialEligibility,
  type VisibilityDerivativePolicy,
  type VisibilityMaterialEligibilityInput,
  type VisibilityMaterialRejection,
  type VisibilityRequiredStageLimits,
} from './material-eligibility.js';

export const VISIBILITY_SHADE_WORKGROUP_SIZE = 64;
export const VISIBILITY_SHADE_DEFAULT_ENTRY_POINT = 'cs_shade_compact_gbuffer';

export const VISIBILITY_SHADE_BINDING_VIEW_UNIFORM = 0;
export const VISIBILITY_SHADE_BINDING_SHADE_UNIFORM = 1;
export const VISIBILITY_SHADE_BINDING_MATERIAL_UNIFORM = 2;
export const VISIBILITY_SHADE_BINDING_HIT_TEXTURE = 3;
export const VISIBILITY_SHADE_BINDING_BIN_META = 4;
export const VISIBILITY_SHADE_BINDING_WORK_ITEMS = 5;
export const VISIBILITY_SHADE_BINDING_DRAW_ROWS = 6;
export const VISIBILITY_SHADE_BINDING_MESH_SLICES = 7;
export const VISIBILITY_SHADE_BINDING_SCENE_OBJECTS = 8;
export const VISIBILITY_SHADE_BINDING_VERTEX_WORDS = 9;
export const VISIBILITY_SHADE_BINDING_INDEX_WORDS = 10;
export const VISIBILITY_SHADE_BINDING_OUT_HDR = 11;
export const VISIBILITY_SHADE_BINDING_OUT_GBUFFER_A = 12;
export const VISIBILITY_SHADE_BINDING_OUT_GBUFFER_B = 13;
export const VISIBILITY_SHADE_BINDING_OUT_GBUFFER_C = 14;
export const VISIBILITY_SHADE_BINDING_OUT_GBUFFER_D = 15;
export const VISIBILITY_SHADE_BINDING_MATERIAL_BASE = 16;

export type CompactShadeHdrStorageFormat = 'rgba16float' | 'rgba32float';

export type CompactShadeBindingKind =
  | 'uniform-buffer'
  | 'read-only-storage-buffer'
  | 'uint-texture-2d'
  | 'write-only-storage-texture'
  | 'material-texture'
  | 'material-sampler';

export interface CompactShadeBindingEntry {
  readonly binding: number;
  readonly name: string;
  readonly kind: CompactShadeBindingKind;
  readonly storageFormat?: GPUTextureFormat | undefined;
  readonly materialSlot?: number | undefined;
  readonly sourceGroup1Binding?: number | undefined;
}

export interface CompactShadeShaderBuildInput extends VisibilityMaterialEligibilityInput {
  readonly entryPoint?: string | undefined;
  readonly hdrStorageFormat?: CompactShadeHdrStorageFormat | undefined;
  readonly forceTier0Layout?: boolean | undefined;
  readonly extraParamVec4Count?: number | undefined;
}

export interface BuiltCompactShadeProgram {
  readonly wgsl: string;
  readonly entryPoint: string;
  readonly workgroupSize: 64;
  readonly tier: 0 | 1;
  readonly programKey: StandardMaterialProgramKey;
  readonly derivativePolicy: VisibilityDerivativePolicy;
  readonly includeIndexBuffer: boolean;
  readonly hdrStorageFormat: CompactShadeHdrStorageFormat;
  readonly totalUboFloats: number;
  readonly extraVec4Count: number;
  readonly activeSlots: readonly number[];
  readonly bindings: readonly CompactShadeBindingEntry[];
  readonly requiredLimits: VisibilityRequiredStageLimits;
}

export type CompactShadeProgramBuildResult =
  | {
      readonly ok: true;
      readonly program: BuiltCompactShadeProgram;
    }
  | {
      readonly ok: false;
      readonly rejection: VisibilityMaterialRejection;
    };

const CLEAN_STANDARD_GBUFFER_WGSL = STANDARD_GBUFFER_WGSL.replace(
  /^\s*#define_import_path\s+[^\n]*\n?/,
  '',
);

// Strip fragment-only perturbBumpNormal (which calls dpdx/dpdy) from TBN_FULL_WGSL;
// compute shading uses perturbBumpNormalAnalytic with explicit reconstructed position derivatives.
const COMPUTE_SAFE_TBN_WGSL = (() => {
  const start = TBN_FULL_WGSL.indexOf('fn perturbBumpNormal(');
  const end = TBN_FULL_WGSL.indexOf('fn safeNormalizeNormal(', start);
  if (start < 0 || end < 0) return TBN_FULL_WGSL;
  return `${TBN_FULL_WGSL.slice(0, start)}${TBN_FULL_WGSL.slice(end)}`;
})();

const COMPUTE_SPECULAR_AA_WGSL = /* wgsl */ `
fn specularAntiAliasedRoughness(roughness: f32, normalSpread: f32) -> f32 {
  return min(roughness + 0.5 * normalSpread, 1.0);
}
`;

function buildComputeMaterialUniformWgsl(
  plan: ResolvedMaterialGroup1Plan,
  extraParamVec4Count = 0,
): string {
  const extraVec4Count = Math.max(
    0,
    Math.ceil((plan.totalUboFloats - 80) / 4),
    Math.trunc(extraParamVec4Count),
  );
  const extraField = extraVec4Count > 0 ? `\n  extra: array<vec4<f32>, ${extraVec4Count}>,` : '';
  return /* wgsl */ `struct MaterialUniform {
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
  subsurface: vec4<f32>,${extraField}
};`;
}

function buildComputeMaterialResourceBindings(plan: ResolvedMaterialGroup1Plan): {
  readonly wgsl: string;
  readonly entries: readonly CompactShadeBindingEntry[];
} {
  const lines: string[] = [];
  const entries: CompactShadeBindingEntry[] = [];
  const base = VISIBILITY_SHADE_BINDING_MATERIAL_BASE;

  if (plan.tierIndex === 0) {
    const tier0List: readonly {
      readonly g1: number;
      readonly ident: string;
      readonly kind: 'material-texture' | 'material-sampler';
      readonly slot?: number;
    }[] = [
      { g1: 1, ident: 't_albedo', kind: 'material-texture', slot: 0 },
      { g1: 2, ident: 's_albedo', kind: 'material-sampler' },
      { g1: 3, ident: 't_normal', kind: 'material-texture', slot: 1 },
      { g1: 4, ident: 't_metallic_roughness', kind: 'material-texture', slot: 2 },
      { g1: 5, ident: 't_emissive', kind: 'material-texture', slot: 3 },
      { g1: 6, ident: 't_occlusion', kind: 'material-texture', slot: 4 },
    ];
    for (const item of tier0List) {
      const b = base + (item.g1 - 1);
      const wgslType = item.kind === 'material-sampler' ? 'sampler' : 'texture_2d<f32>';
      lines.push(`@group(0) @binding(${b}) var ${item.ident}: ${wgslType};`);
      entries.push({
        binding: b,
        name: item.ident,
        kind: item.kind,
        sourceGroup1Binding: item.g1,
        ...(item.slot !== undefined ? { materialSlot: item.slot } : {}),
      });
    }
    return { wgsl: lines.join('\n'), entries };
  }

  for (const slot of plan.activeSlots) {
    const g1Binding = plan.textureBindingBySlot.get(slot);
    const ident = WGSL_SLOT_TEXTURE_IDENT[slot];
    if (g1Binding !== undefined && ident !== undefined) {
      const b = base + (g1Binding - 1);
      lines.push(`@group(0) @binding(${b}) var ${ident}: texture_2d<f32>;`);
      entries.push({
        binding: b,
        name: ident,
        kind: 'material-texture',
        materialSlot: slot,
        sourceGroup1Binding: g1Binding,
      });
    }
  }
  const seenSamplers = new Set<number>();
  for (const slot of plan.activeSlots) {
    const g1Smp = plan.samplerBindingBySlot.get(slot);
    const smpIdent = plan.samplerIdentBySlot.get(slot);
    if (g1Smp !== undefined && smpIdent !== undefined && !seenSamplers.has(g1Smp)) {
      seenSamplers.add(g1Smp);
      const b = base + (g1Smp - 1);
      lines.push(`@group(0) @binding(${b}) var ${smpIdent}: sampler;`);
      entries.push({
        binding: b,
        name: smpIdent,
        kind: 'material-sampler',
        sourceGroup1Binding: g1Smp,
      });
    }
  }
  return { wgsl: lines.join('\n'), entries };
}

function buildCoreGroup0Bindings(
  includeIndexBuffer: boolean,
  hdrFormat: CompactShadeHdrStorageFormat,
  matEntries: readonly CompactShadeBindingEntry[],
): {
  readonly wgsl: string;
  readonly allBindings: readonly CompactShadeBindingEntry[];
} {
  const coreEntries: CompactShadeBindingEntry[] = [
    { binding: VISIBILITY_SHADE_BINDING_VIEW_UNIFORM, name: 'u_view', kind: 'uniform-buffer' },
    { binding: VISIBILITY_SHADE_BINDING_SHADE_UNIFORM, name: 'u_shade', kind: 'uniform-buffer' },
    { binding: VISIBILITY_SHADE_BINDING_MATERIAL_UNIFORM, name: 'u_mat', kind: 'uniform-buffer' },
    {
      binding: VISIBILITY_SHADE_BINDING_HIT_TEXTURE,
      name: 't_visibility_hit',
      kind: 'uint-texture-2d',
    },
    {
      binding: VISIBILITY_SHADE_BINDING_BIN_META,
      name: 's_bin_meta',
      kind: 'read-only-storage-buffer',
    },
    {
      binding: VISIBILITY_SHADE_BINDING_WORK_ITEMS,
      name: 's_work',
      kind: 'read-only-storage-buffer',
    },
    {
      binding: VISIBILITY_SHADE_BINDING_DRAW_ROWS,
      name: 's_draw_rows',
      kind: 'read-only-storage-buffer',
    },
    {
      binding: VISIBILITY_SHADE_BINDING_MESH_SLICES,
      name: 's_mesh_slices',
      kind: 'read-only-storage-buffer',
    },
    {
      binding: VISIBILITY_SHADE_BINDING_SCENE_OBJECTS,
      name: 's_objects',
      kind: 'read-only-storage-buffer',
    },
    {
      binding: VISIBILITY_SHADE_BINDING_VERTEX_WORDS,
      name: 's_vertex_words',
      kind: 'read-only-storage-buffer',
    },
  ];
  if (includeIndexBuffer) {
    coreEntries.push({
      binding: VISIBILITY_SHADE_BINDING_INDEX_WORDS,
      name: 's_index_words',
      kind: 'read-only-storage-buffer',
    });
  }
  coreEntries.push(
    {
      binding: VISIBILITY_SHADE_BINDING_OUT_HDR,
      name: 'out_hdr_color',
      kind: 'write-only-storage-texture',
      storageFormat: hdrFormat,
    },
    {
      binding: VISIBILITY_SHADE_BINDING_OUT_GBUFFER_A,
      name: 'out_gbuffer_a',
      kind: 'write-only-storage-texture',
      storageFormat: 'r32uint',
    },
    {
      binding: VISIBILITY_SHADE_BINDING_OUT_GBUFFER_B,
      name: 'out_gbuffer_b',
      kind: 'write-only-storage-texture',
      storageFormat: 'r32uint',
    },
    {
      binding: VISIBILITY_SHADE_BINDING_OUT_GBUFFER_C,
      name: 'out_gbuffer_c',
      kind: 'write-only-storage-texture',
      storageFormat: 'r32uint',
    },
    {
      binding: VISIBILITY_SHADE_BINDING_OUT_GBUFFER_D,
      name: 'out_gbuffer_d',
      kind: 'write-only-storage-texture',
      storageFormat: 'r32uint',
    },
  );

  const indexLine = includeIndexBuffer
    ? `\n@group(0) @binding(${VISIBILITY_SHADE_BINDING_INDEX_WORDS}) var<storage, read> s_index_words: array<u32>;`
    : '';
  const wgsl = /* wgsl */ `
@group(0) @binding(${VISIBILITY_SHADE_BINDING_VIEW_UNIFORM}) var<uniform> u_view: ViewUniform;
@group(0) @binding(${VISIBILITY_SHADE_BINDING_SHADE_UNIFORM}) var<uniform> u_shade: VisibilityShadeUniform;
@group(0) @binding(${VISIBILITY_SHADE_BINDING_MATERIAL_UNIFORM}) var<uniform> u_mat: MaterialUniform;
@group(0) @binding(${VISIBILITY_SHADE_BINDING_HIT_TEXTURE}) var t_visibility_hit: texture_2d<u32>;
@group(0) @binding(${VISIBILITY_SHADE_BINDING_BIN_META}) var<storage, read> s_bin_meta: array<VisibilityBinMeta>;
@group(0) @binding(${VISIBILITY_SHADE_BINDING_WORK_ITEMS}) var<storage, read> s_work: array<u32>;
@group(0) @binding(${VISIBILITY_SHADE_BINDING_DRAW_ROWS}) var<storage, read> s_draw_rows: array<DrawRow>;
@group(0) @binding(${VISIBILITY_SHADE_BINDING_MESH_SLICES}) var<storage, read> s_mesh_slices: array<MeshSlice>;
@group(0) @binding(${VISIBILITY_SHADE_BINDING_SCENE_OBJECTS}) var<storage, read> s_objects: array<SceneObjectGpu>;
@group(0) @binding(${VISIBILITY_SHADE_BINDING_VERTEX_WORDS}) var<storage, read> s_vertex_words: array<u32>;${indexLine}
@group(0) @binding(${VISIBILITY_SHADE_BINDING_OUT_HDR}) var out_hdr_color: texture_storage_2d<${hdrFormat}, write>;
@group(0) @binding(${VISIBILITY_SHADE_BINDING_OUT_GBUFFER_A}) var out_gbuffer_a: texture_storage_2d<r32uint, write>;
@group(0) @binding(${VISIBILITY_SHADE_BINDING_OUT_GBUFFER_B}) var out_gbuffer_b: texture_storage_2d<r32uint, write>;
@group(0) @binding(${VISIBILITY_SHADE_BINDING_OUT_GBUFFER_C}) var out_gbuffer_c: texture_storage_2d<r32uint, write>;
@group(0) @binding(${VISIBILITY_SHADE_BINDING_OUT_GBUFFER_D}) var out_gbuffer_d: texture_storage_2d<r32uint, write>;`;

  return { wgsl, allBindings: [...coreEntries, ...matEntries] };
}

function buildComputeUvHelperChunkWgsl(plan: ResolvedMaterialGroup1Plan): string {
  if (plan.tierIndex === 0) {
    return STANDARD_MATERIAL_LOBES_WGSL_ASSETS['material/standard/lobes/plan'];
  }
  return STANDARD_MATERIAL_LOBES_WGSL_ASSETS[
    'material/standard/lobes/triplanar-eval-tier1-slot-uv'
  ];
}

const COMPACT_SHADE_STRUCTURAL_KEY_COVERED_FIELDS = {
  entryPoint: true,
  hdrStorageFormat: true,
  forceTier0Layout: true,
  extraParamVec4Count: true,
  transparent: true,
  additive: true,
  multiplicativeBlend: true,
  premultipliedAlpha: true,
  blendMode: true,
  unlit: true,
  forwardOnlyInDeferred: true,
  hasMorphTargets: true,
  includeIndexBuffer: true,
  depthWrite: true,
  depthTest: true,
  depthCompare: true,
  stencilRef: true,
  customFragmentWgsl: true,
  customEntryPoint: true,
  view: true,
  pass: true,
  shadingModel: true,
  extendedMapSlots: true,
  extendedMaps: true,
  textureMask: true,
  explicitTextureMaskOnly: true,
  slotSamplers: true,
  standardReusesOcclusionFromMR: true,
  displacementMode: true,
  directMultiscattering: true,
  directMultiscatteringLut: true,
  environmentBrdfApprox: true,
  maxSampledTexturesPerShaderStage: true,
  group2SceneTextureCount: true,
  maxSamplersPerShaderStage: true,
  group2SceneSamplerCount: true,
  hasLocalClippingPlanes: true,
  localClipPlaneCount: true,
  alphaMode: true,
  alphaHash: true,
  alphaToCoverage: true,
  thinTranslucentStage: true,
  clearcoat: true,
  clearcoatEnabled: true,
  sheen: true,
  sheenColor: true,
  clothWeight: true,
  anisotropy: true,
  iridescence: true,
  transmission: true,
  diffuseTransmission: true,
  twoSidedFoliage: true,
  twoSidedNormalFlip: true,
  subsurfaceScatterMask: true,
  skinned: true,
  tangentFrame32: true,
  vertexColors: true,
  maxUvChannel: true,
  vertexStreamMask: true,
  msaaCentroid: true,
  triplanar: true,
  parallax: true,
  normalMapSpace: true,
  shadowAlphaMode: true,
  hasLodTransition: true,
  surfaceModuleWgsl: true,
  surfaceSwitches: true,
  forwardExtras: true,
  pointShadow: true,
  ltcManualBilinear: true,
  unfoggedOpaque: true,
  compactChannels: true,
  withTemporal: true,
} as const satisfies Record<keyof Required<CompactShadeShaderBuildInput>, true>;
void COMPACT_SHADE_STRUCTURAL_KEY_COVERED_FIELDS;

function encodeOptBool(v: boolean | undefined): string {
  return v === undefined ? '-' : v ? '1' : '0';
}

function encodeOptNum(v: number | undefined): string {
  if (v === undefined) return '-';
  return Object.is(v, -0) ? '-0' : String(v);
}

function encodeLenStr(v: string | undefined): string {
  return v === undefined ? '-' : `${v.length}:${v}`;
}

function encodeExtendedMapSlotsKey(slots: readonly (string | number)[] | undefined): string {
  if (slots === undefined || slots.length === 0) return '0';
  let mask = 0;
  for (const raw of slots) {
    const idx = resolveStandardMaterialSlotIndex(raw);
    if (idx !== undefined) mask = (mask | (1 << idx)) >>> 0;
  }
  return mask.toString(16);
}

function encodeSlotSamplersKey(entries: CompactShadeShaderBuildInput['slotSamplers']): string {
  if (entries === undefined || entries.length === 0) return '0';
  const parts: string[] = [String(entries.length)];
  for (const entry of entries) {
    parts.push(`${encodeLenStr(entry.slot)}=${samplerDescDigestKey(entry.sampler)}`);
  }
  return parts.join(';');
}

function encodeExtendedMapsKey(maps: CompactShadeShaderBuildInput['extendedMaps']): string {
  if (maps === undefined) return '-';
  const keys = Object.keys(maps).sort();
  const parts: string[] = [];
  for (const k of keys) {
    const v = maps[k];
    if (v === undefined) continue;
    const slotIdx = resolveStandardMaterialSlotIndex(k) ?? -1;
    const nonId = isNonIdentityExtendedMapSlot(v) ? '1' : '0';
    const smp = v.sampler !== undefined ? samplerDescDigestKey(v.sampler) : '-';
    parts.push(`${encodeLenStr(k)}:${slotIdx}:${encodeOptNum(v.uvChannel)}:${nonId}:${smp}`);
  }
  return `${parts.length}[${parts.join(';')}]`;
}

function encodeViewEligibilityKey(view: CompactShadeShaderBuildInput['view']): string {
  if (view === undefined) return '-';
  return [
    encodeOptBool(view.compactGbuffer),
    encodeOptBool(view.compactChannels),
    encodeOptBool(view.withTemporal),
    encodeOptNum(view.sampleCount),
    encodeOptNum(view.viewCount),
    encodeOptNum(view.extraAttachmentCount),
  ].join(',');
}

function encodeSurfaceSwitchesKey(sw: CompactShadeShaderBuildInput['surfaceSwitches']): string {
  if (sw === undefined) return '-';
  return `${encodeOptBool(sw.eye)},${encodeOptBool(sw.hair)},${encodeOptBool(sw.thinTranslucent)},${encodeOptBool(sw.subsurface)}`;
}

function encodeUpperLobePresenceBits(input: CompactShadeShaderBuildInput): number {
  const sc = input.sheenColor;
  const hasSheenColor = sc !== undefined && sc[0] + sc[1] + sc[2] > 0;
  let bits = 0;
  if (input.clearcoat !== undefined && input.clearcoat > 0) bits |= 1;
  if (input.sheen !== undefined && input.sheen > 0) bits |= 2;
  if (hasSheenColor) bits |= 1024;
  if (input.clothWeight !== undefined && input.clothWeight > 0) bits |= 4;
  if (input.anisotropy !== undefined && Math.abs(input.anisotropy) > 0) bits |= 8;
  return bits;
}

function encodeTransmissionAndSpatialPresenceBits(input: CompactShadeShaderBuildInput): number {
  let bits = 0;
  if (input.iridescence !== undefined && input.iridescence > 0) bits |= 16;
  if (input.transmission !== undefined && input.transmission > 0) bits |= 32;
  if (input.diffuseTransmission !== undefined && input.diffuseTransmission > 0) bits |= 64;
  if (input.subsurfaceScatterMask !== undefined && input.subsurfaceScatterMask > 0.1) bits |= 128;
  if (input.triplanar) bits |= 256;
  if (input.parallax) bits |= 512;
  return bits;
}

function encodeLobePresenceBitsKey(input: CompactShadeShaderBuildInput): number {
  return encodeUpperLobePresenceBits(input) | encodeTransmissionAndSpatialPresenceBits(input);
}

function encodeExtraCustomBindingsKey(
  extraCustomBindings: readonly CompactShadeBindingEntry[] | undefined,
): string {
  if (extraCustomBindings === undefined || extraCustomBindings.length === 0) return '0';
  const parts: string[] = [String(extraCustomBindings.length)];
  for (const b of extraCustomBindings) {
    parts.push(
      `${b.binding}:${encodeLenStr(b.name)}:${b.kind}:${encodeLenStr(b.storageFormat)}:${encodeOptNum(b.materialSlot)}:${encodeOptNum(b.sourceGroup1Binding)}`,
    );
  }
  return parts.join(';');
}

/**
 * Derives a deterministic, collision-free pre-WGSL structural cache key covering every field of
 * `CompactShadeShaderBuildInput` and `extraCustomBindings` that determines compile-time eligibility,
 * bind-group layout, and generated Compact GBuffer compute WGSL.
 */
export function deriveVisibilityCompactShadeStructuralKey(
  input: CompactShadeShaderBuildInput,
  extraCustomBindings?: readonly CompactShadeBindingEntry[],
): string {
  const entryPoint = input.entryPoint ?? VISIBILITY_SHADE_DEFAULT_ENTRY_POINT;
  const hdrFormat = input.hdrStorageFormat ?? 'rgba16float';
  const extraVec4 = Math.max(0, Math.trunc(input.extraParamVec4Count ?? 0));
  return [
    encodeLenStr(entryPoint),
    hdrFormat,
    input.forceTier0Layout === true ? '1' : '0',
    String(extraVec4),
    input.includeIndexBuffer !== false ? '1' : '0',
    encodeOptBool(input.transparent),
    encodeOptBool(input.additive),
    encodeOptBool(input.multiplicativeBlend),
    encodeOptBool(input.premultipliedAlpha),
    encodeLenStr(input.blendMode),
    encodeOptBool(input.unlit),
    encodeOptBool(input.forwardOnlyInDeferred),
    encodeOptBool(input.hasMorphTargets),
    encodeOptBool(input.depthWrite),
    encodeOptBool(input.depthTest),
    encodeLenStr(input.depthCompare),
    encodeOptNum(input.stencilRef),
    encodeLenStr(input.customFragmentWgsl),
    encodeLenStr(input.customEntryPoint),
    encodeViewEligibilityKey(input.view),
    encodeLenStr(input.pass),
    encodeLenStr(input.shadingModel),
    encodeOptBool(input.explicitTextureMaskOnly),
    encodeOptNum(input.textureMask),
    encodeOptBool(input.standardReusesOcclusionFromMR),
    encodeOptNum(input.displacementMode),
    encodeLenStr(input.directMultiscattering),
    encodeOptBool(input.directMultiscatteringLut),
    encodeOptBool(input.environmentBrdfApprox),
    encodeOptNum(input.maxSampledTexturesPerShaderStage),
    encodeOptNum(input.group2SceneTextureCount),
    encodeOptNum(input.maxSamplersPerShaderStage),
    encodeOptNum(input.group2SceneSamplerCount),
    encodeOptBool(input.hasLocalClippingPlanes),
    encodeOptNum(input.localClipPlaneCount),
    encodeLenStr(input.alphaMode),
    encodeOptBool(input.alphaHash),
    encodeOptBool(input.alphaToCoverage),
    encodeLenStr(input.thinTranslucentStage),
    encodeOptBool(input.clearcoatEnabled),
    encodeLobePresenceBitsKey(input).toString(16),
    encodeOptBool(input.twoSidedFoliage),
    encodeOptBool(input.twoSidedNormalFlip),
    encodeOptBool(input.skinned),
    encodeOptBool(input.tangentFrame32),
    encodeOptBool(input.vertexColors),
    encodeOptNum(input.maxUvChannel),
    encodeOptNum(input.vertexStreamMask),
    encodeOptBool(input.msaaCentroid),
    encodeLenStr(input.normalMapSpace),
    encodeLenStr(input.shadowAlphaMode),
    encodeOptBool(input.hasLodTransition),
    encodeOptBool(input.forwardExtras),
    encodeOptBool(input.pointShadow),
    encodeOptBool(input.ltcManualBilinear),
    encodeOptBool(input.unfoggedOpaque),
    encodeOptBool(input.compactChannels),
    encodeOptBool(input.withTemporal),
    encodeExtendedMapSlotsKey(input.extendedMapSlots),
    encodeSlotSamplersKey(input.slotSamplers),
    encodeExtendedMapsKey(input.extendedMaps),
    encodeSurfaceSwitchesKey(input.surfaceSwitches),
    encodeLenStr(input.surfaceModuleWgsl),
    encodeExtraCustomBindingsKey(extraCustomBindings),
  ].join('|');
}

/**
 * Builds a single-source Visibility Buffer Compact GBuffer compute shader (`@workgroup_size(64)`)
 * after verifying compile-time material eligibility.
 */
export function buildVisibilityCompactShadeProgram(
  input: CompactShadeShaderBuildInput,
): CompactShadeProgramBuildResult {
  const eligibility = classifyVisibilityMaterialEligibility(input);
  if (!eligibility.eligible) {
    return { ok: false, rejection: eligibility.rejection };
  }

  const includeIndexBuffer = input.includeIndexBuffer !== false;
  const hdrFormat: CompactShadeHdrStorageFormat = input.hdrStorageFormat ?? 'rgba16float';
  const entryPoint = input.entryPoint ?? VISIBILITY_SHADE_DEFAULT_ENTRY_POINT;
  const effectiveInput: CompactShadeShaderBuildInput =
    eligibility.loweredSurfaceModuleWgsl !== undefined
      ? { ...input, surfaceModuleWgsl: eligibility.loweredSurfaceModuleWgsl }
      : input;

  const rawKey = deriveStandardMaterialProgramKey(effectiveInput);
  const key =
    effectiveInput.forceTier0Layout === true ? { ...rawKey, tier: 'tier0' as const } : rawKey;
  const plan =
    effectiveInput.forceTier0Layout === true
      ? resolveMaterialGroup1Plan(
          {
            ...effectiveInput,
            surfaceModuleWgsl: undefined,
            tangentFrame32: false,
            vertexColors: false,
          },
          key,
        )
      : resolveMaterialGroup1Plan(effectiveInput, key);
  const surface = analyzeSurfaceV1Module(effectiveInput.surfaceModuleWgsl, key.shadingModel, {
    ...effectiveInput.surfaceSwitches,
    instancePayload: false,
  });

  const hasTriplanar = plan.tierIndex === 1 && ((key.featureBits ?? 0) & 1) !== 0;
  const matUniformWgsl = buildComputeMaterialUniformWgsl(
    plan,
    effectiveInput.extraParamVec4Count ?? 0,
  );
  const matRes = buildComputeMaterialResourceBindings(plan);
  const coreRes = buildCoreGroup0Bindings(includeIndexBuffer, hdrFormat, matRes.entries);
  const baryAndReconWgsl = buildVisibilityBarycentricDerivativesWgsl({
    includeIndexBuffer,
    includeTier1UvHelpers: plan.tierIndex === 1,
    includeTriplanarHelpers: hasTriplanar,
  });
  const uvHelperWgsl = buildComputeUvHelperChunkWgsl(plan);
  const hasIridescence =
    (key.layerBits & 16) !== 0 && Boolean(getPhysicalMaterialWgsl().iridescence);
  const iridescenceChunk = hasIridescence ? (getPhysicalMaterialWgsl().iridescence ?? '') : '';
  const iridescenceEval = hasIridescence
    ? '\n  if (irid_strength > 0.0) { f0_dielectric = evaluateIridescenceIblF0(f0_dielectric, saturate(specular_intensity), irid_strength, irid_ior, irid_thickness_nm, max(dot(n, v_dir_early), 0.001)); }'
    : '';
  const surfaceModuleChunk = surface.hasModule
    ? `var<private> p_vis_duv_dx: array<vec2<f32>, 8>;\nvar<private> p_vis_duv_dy: array<vec2<f32>, 8>;\nvar<private> p_vis_surface_mip_bias: f32;\n${surface.preambleWgsl}\n${surface.cleanedWgsl}`
    : '';

  const materialSamplingWgsl = buildFragmentMaterialSamplingWgsl(
    effectiveInput,
    key,
    plan,
    surface,
    true,
  );
  const compactStoreWgsl = buildSharedCompactGbufferAssignWgsl(key, {
    assignA: (expr) => `textureStore(out_gbuffer_a, px_i, vec4<u32>(${expr}, 0u, 0u, 0u));`,
    assignB: (expr) => `textureStore(out_gbuffer_b, px_i, vec4<u32>(${expr}, 0u, 0u, 0u));`,
    assignC: (expr) => `textureStore(out_gbuffer_c, px_i, vec4<u32>(${expr}, 0u, 0u, 0u));`,
    assignD: (expr) => `textureStore(out_gbuffer_d, px_i, vec4<u32>(${expr}, 0u, 0u, 0u));`,
  });

  const wgsl = /* wgsl */ `const PI: f32 = 3.1415927;

${KERNEL_STANDARD_VIEW_UNIFORM}
${KERNEL_SCENE_OBJECT}
${matUniformWgsl}
${TEXTURE_COORDINATES_WGSL}
${COMPUTE_SAFE_TBN_WGSL}
${COMPUTE_SPECULAR_AA_WGSL}
${KERNEL_WGSL_HDR_GUARD}
${kernelWgslApplyFog('u_view', 'apply_view_fog', true)}
${CLEAN_STANDARD_GBUFFER_WGSL}
${STANDARD_GBUFFER_OUTPUT_WGSL}
${iridescenceChunk}
${baryAndReconWgsl}
${coreRes.wgsl}
${matRes.wgsl}
${uvHelperWgsl}
${surfaceModuleChunk}

@compute @workgroup_size(${VISIBILITY_SHADE_WORKGROUP_SIZE})
fn ${entryPoint}(
  @builtin(workgroup_id) workgroup_id: vec3<u32>,
  @builtin(local_invocation_index) local_invocation_index: u32,
) {
  let bin_idx = u_shade.binMeta.x;
  if (bin_idx >= arrayLength(&s_bin_meta)) {
    return;
  }
  let bin_meta = s_bin_meta[bin_idx];
  if (bin_meta.count == 0u || bin_meta.gx == 0u) {
    return;
  }
  let group_limit = (bin_meta.count + 63u) >> 6u;
  let group = workgroup_id.y * bin_meta.gx + workgroup_id.x;
  if (group >= group_limit) {
    return;
  }
  let item_index = group * 64u + local_invocation_index;
  if (item_index >= bin_meta.count) {
    return;
  }
  let work_slot = bin_meta.start + item_index;
  if (work_slot >= arrayLength(&s_work)) {
    return;
  }
  let q = s_work[work_slot];
  let work_width = max(u_shade.binMeta.z, 1u);
  let local_coord = vec2<u32>(q % work_width, q / work_width);
  let view_origin = vec2<u32>(
    u32(max(u_shade.viewportRect.x, 0.0)),
    u32(max(u_shade.viewportRect.y, 0.0)),
  );
  let pixel = view_origin + local_coord;
  let hit = textureLoad(t_visibility_hit, vec2<i32>(pixel), 0).xy;
  let recon = reconstructVisibilitySurface(hit, pixel);
  if (!recon.valid) {
    return;
  }

  let in = recon.in_varyings;
  let is_front = recon.is_front;
  let uv_arr = recon.uv_arr;
  let duv_arr_dx = recon.duv_arr_dx;
  let duv_arr_dy = recon.duv_arr_dy;
  let dpos_dx = recon.dpos_dx;
  let dpos_dy = recon.dpos_dy;
  let dlocal_pos_dx = recon.dlocal_pos_dx;
  let dlocal_pos_dy = recon.dlocal_pos_dy;
  let analytic_geom_spread = recon.analytic_geom_spread;

  let obj_w = s_objects[in.obj_meta.w].world;
  let obj_to_world = mat3x3<f32>(obj_w[0].xyz, obj_w[1].xyz, obj_w[2].xyz);
  let raw_mat_flags = u32(u_mat.pbr_params.w + 0.5);
  let use_flat = (raw_mat_flags & 128u) != 0u || dot(in.world_n, in.world_n) < 1e-6;
  let flat_cross = cross(dpos_dy, dpos_dx);
  let flat_len2 = dot(flat_cross, flat_cross);
  let flat_n = select(vec3<f32>(0.0, 1.0, 0.0), flat_cross * inverseSqrt(flat_len2), flat_len2 > 1e-16);
  let in_n_len2 = dot(in.world_n, in.world_n);
  let safe_in_n = select(flat_n, in.world_n * inverseSqrt(in_n_len2), in_n_len2 > 1e-12);
  let raw_n = select(safe_in_n, flat_n, use_flat);
  let eff_front = is_front != ((raw_mat_flags & 4096u) != 0u);
  let geom_n = select(select(-raw_n, raw_n, eff_front), raw_n, use_flat);
  let to_cam_early = u_view.camera_pos_exposure.xyz - in.world_pos;
  let cam_dist_early = length(to_cam_early);
  let v_dir_early = select(vec3<f32>(0.0, 0.0, 1.0), to_cam_early / cam_dist_early, cam_dist_early > 1e-6);
  let surface_mip_bias = bitcast<f32>(u_view.view_flags.z);
  let frame_time_fs = u_view.frame_time_viewport.x;${
    surface.hasModule
      ? '\n  p_vis_duv_dx = duv_arr_dx;\n  p_vis_duv_dy = duv_arr_dy;\n  p_vis_surface_mip_bias = surface_mip_bias;'
      : ''
  }
${materialSamplingWgsl}
  let skip_fog = (mat_flags & 64u) != 0u;
  let skip_inline_fog = skip_fog || ((u_view.view_flags.x & ${KERNEL_VIEW_FLAG_EXTERNAL_OPAQUE_FOG}u) != 0u);
  let ior = max(u_mat.physical0.w, 1.0);
  let ior_r = (ior - 1.0) / (ior + 1.0);
  var f0_dielectric = min(vec3<f32>(ior_r * ior_r) * specular_color, vec3<f32>(1.0)) * clamp(specular_intensity, 0.0, 2.0);${iridescenceEval}
  let spec_f90 = saturate(specular_intensity);
  let emissive_raw = (emissive + base * light_map_rgb * light_map_intensity) * u_view.camera_pos_exposure.w;
  let emissive_hdr = select(apply_view_fog(emissive_raw, in.world_pos, false), emissive_raw, skip_inline_fog);
  let px_i = vec2<i32>(pixel);
  textureStore(out_hdr_color, px_i, vec4<f32>(kernel_sanitize_hdr(emissive_hdr), alpha));
${compactStoreWgsl}
}
`;

  return {
    ok: true,
    program: {
      wgsl,
      entryPoint,
      workgroupSize: 64,
      tier: plan.tierIndex,
      programKey: key,
      derivativePolicy: eligibility.derivativePolicy,
      includeIndexBuffer,
      hdrStorageFormat: hdrFormat,
      totalUboFloats: plan.totalUboFloats,
      extraVec4Count: Math.max(0, Math.ceil((plan.totalUboFloats - 80) / 4)),
      activeSlots: plan.activeSlots,
      bindings: coreRes.allBindings,
      requiredLimits: eligibility.requiredLimits,
    },
  };
}
