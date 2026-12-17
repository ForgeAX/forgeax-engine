// Wave E Step 0 Frozen Binary & Type Contracts (Contracts A, B, C, D).
import { PIPELINE_WGSL_ASSETS, TANGENT_FRAME32_WGSL } from '@forgeax/engine-shader';
import type {
  KernelCustomMaterialLayoutEntry,
  KernelMeshVertexStreamDesc,
  KernelSamplerDesc,
} from '../contract.js';
import { type KernelError, kernelErr, ok, type Result } from '../errors.js';
import { VIEW_UNIFORM_BYTES } from '../pso-key.js';

export type KernelVertexBufferLayoutDesc = GPUVertexBufferLayout;

import {
  VERTEX_LAYOUT_ID_DEPTH_MASKED_20,
  VERTEX_LAYOUT_ID_DEPTH_POS_12,
  VERTEX_LAYOUT_ID_SKINNED_DEPTH_24,
  VERTEX_LAYOUT_ID_SKINNED_PACKED_36,
  VERTEX_LAYOUT_ID_STATIC_PACKED_24,
  VERTEX_LAYOUT_ID_STATIC_PACKED_COLOR_40,
} from '../pso-key.js';

// --- Canonical WebGPU Buffer Usage Bitflags ---
export const GPU_BUF_COPY_SRC = 0x0004;
export const GPU_BUF_COPY_DST = 0x0008;
export const GPU_BUF_INDEX = 0x0010;
export const GPU_BUF_VERTEX = 0x0020;
export const GPU_BUF_UNIFORM = 0x0040;
export const GPU_BUF_STORAGE = 0x0080;
export const GPU_BUF_INDIRECT = 0x0100;

// --- Contract A: 26+4 Canonical Material Texture Slots & Tier-0 / Tier-1 Layout ---
export const STANDARD_MATERIAL_TEXTURE_SLOTS = [
  'baseColorTexture',
  'normalTexture',
  'metallicRoughnessTexture',
  'emissiveTexture',
  'occlusionTexture',
  'metallicTexture',
  'roughnessTexture',
  'alphaTexture',
  'bumpTexture',
  'displacementTexture',
  'lightMapTexture',
  'clearcoatTexture',
  'clearcoatRoughnessTexture',
  'clearcoatNormalTexture',
  'sheenColorTexture',
  'sheenRoughnessTexture',
  'iridescenceTexture',
  'iridescenceThicknessTexture',
  'anisotropyTexture',
  'specularTexture',
  'specularColorTexture',
  'transmissionTexture',
  'thicknessTexture',
  'diffuseTransmissionTexture',
  'diffuseTransmissionColorTexture',
  'scatterMaskTexture',
  'gradientMap',
  'matcapTexture',
  'brdfLut',
  'directDfgLut',
] as const;

export type CanonicalMaterialTextureSlotName = (typeof STANDARD_MATERIAL_TEXTURE_SLOTS)[number];
export type ExtendedTextureSlotName = CanonicalMaterialTextureSlotName;

export const StandardMaterialTextureSlot = {
  baseColor: 0,
  normal: 1,
  metallicRoughness: 2,
  emissive: 3,
  occlusion: 4,
  metallic: 5,
  roughness: 6,
  alpha: 7,
  bump: 8,
  displacement: 9,
  lightMap: 10,
  clearcoat: 11,
  clearcoatRoughness: 12,
  clearcoatNormal: 13,
  sheenColor: 14,
  sheenRoughness: 15,
  iridescence: 16,
  iridescenceThickness: 17,
  anisotropy: 18,
  specular: 19,
  specularIntensity: 19,
  specularColor: 20,
  transmission: 21,
  thickness: 22,
  diffuseTransmission: 23,
  diffuseTransmissionColor: 24,
  scatterMask: 25,
  gradientMap: 26,
  toonGradient: 26,
  matcap: 27,
  brdfLut: 28,
  envBrdfLut: 28,
  directDfgLut: 29,
} as const;
export type StandardMaterialTextureSlot =
  (typeof StandardMaterialTextureSlot)[keyof typeof StandardMaterialTextureSlot];

export type StandardMaterialTextureSlotId =
  (typeof StandardMaterialTextureSlot)[keyof typeof StandardMaterialTextureSlot];

const SLOT_INDEX_BY_NAME: ReadonlyMap<string, number> = (() => {
  const m = new Map<string, number>();
  for (let i = 0; i < STANDARD_MATERIAL_TEXTURE_SLOTS.length; i++) {
    const full = STANDARD_MATERIAL_TEXTURE_SLOTS[i] as string;
    m.set(full, i);
    if (full.endsWith('Texture')) {
      m.set(full.slice(0, -'Texture'.length), i);
    }
  }
  for (const [k, v] of Object.entries(StandardMaterialTextureSlot)) {
    m.set(k, v);
    m.set(`${k}Texture`, v);
  }
  m.set('specularIntensityMap', 19);
  m.set('specularIntensityTexture', 19);
  m.set('specularMap', 20);
  m.set('gradientMapTexture', 26);
  return m;
})();

export function resolveStandardMaterialSlotIndex(slot: string | number): number | undefined {
  if (typeof slot === 'number') {
    return Number.isInteger(slot) && slot >= 0 && slot < 30 ? slot : undefined;
  }
  return SLOT_INDEX_BY_NAME.get(slot);
}

export function canonicalStandardMaterialSlotName(
  slotIndex: number,
): CanonicalMaterialTextureSlotName {
  return STANDARD_MATERIAL_TEXTURE_SLOTS[slotIndex] ?? 'baseColorTexture';
}

export interface OrmReuseCandidate {
  readonly metallicRoughnessTexture?: unknown;
  readonly occlusionTexture?: unknown;
  readonly metallicRoughnessUvKey?: string | undefined;
  readonly occlusionUvKey?: string | undefined;
  readonly metallicRoughnessSamplerKey?: string | undefined;
  readonly occlusionSamplerKey?: string | undefined;
}

export function standardReusesOcclusionFromMR(candidate: OrmReuseCandidate): boolean {
  if (
    candidate.metallicRoughnessTexture === undefined ||
    candidate.occlusionTexture === undefined ||
    candidate.metallicRoughnessTexture !== candidate.occlusionTexture
  ) {
    return false;
  }
  return (
    (candidate.metallicRoughnessUvKey ?? '') === (candidate.occlusionUvKey ?? '') &&
    (candidate.metallicRoughnessSamplerKey ?? '') === (candidate.occlusionSamplerKey ?? '')
  );
}

export const STANDARD_MATERIAL_CORE_TIER0_MASK = 0b1_1111;
export const STANDARD_UV_TRANSFORM_STRIDE_FLOATS = 12;
export const STANDARD_UV_TRANSFORM_STRIDE_BYTES = 48;
export const DEFAULT_MATERIAL_SAMPLER_MAX_ANISOTROPY = 4;

export type StandardMaterialTier = 'tier0' | 'tier1';

export interface StandardMaterialTierResolution {
  readonly tier: StandardMaterialTier;
  readonly effectiveTextureMask: number;
  readonly activeMaterialSlots: readonly number[];
  readonly reusesOcclusionFromMetallicRoughness: boolean;
  readonly uvTransformTailBytes: number;
}

export function createDefaultMaterialSamplerDesc(
  maxAnisotropy = DEFAULT_MATERIAL_SAMPLER_MAX_ANISOTROPY,
): KernelSamplerDesc {
  return {
    magFilter: 'linear',
    minFilter: 'linear',
    mipmapFilter: 'linear',
    addressModeU: 'repeat',
    addressModeV: 'repeat',
    addressModeW: 'repeat',
    maxAnisotropy: Math.max(1, Math.min(16, maxAnisotropy | 0)),
  };
}

export interface MaterialSlotSamplerEntry {
  readonly slot: string;
  readonly sampler: KernelSamplerDesc;
}

export interface DeduplicatedSlotSamplersPlan {
  readonly uniqueSamplers: readonly KernelSamplerDesc[];
  readonly samplerIndexBySlot: ReadonlyMap<string, number>;
}

function samplerDescDigestKey(s: KernelSamplerDesc): string {
  return `${s.addressModeU ?? 'clamp-to-edge'}|${s.addressModeV ?? 'clamp-to-edge'}|${s.addressModeW ?? 'clamp-to-edge'}|${s.magFilter ?? 'linear'}|${s.minFilter ?? 'linear'}|${s.mipmapFilter ?? 'linear'}|${s.maxAnisotropy ?? 1}|${s.compare ?? ''}|${s.lodMinClamp ?? 0}|${s.lodMaxClamp ?? 32}`;
}

export function deduplicateMaterialSlotSamplers(
  entries: readonly MaterialSlotSamplerEntry[],
): DeduplicatedSlotSamplersPlan {
  const uniqueSamplers: KernelSamplerDesc[] = [];
  const indexByKey = new Map<string, number>();
  const samplerIndexBySlot = new Map<string, number>();
  for (const entry of entries) {
    const key = samplerDescDigestKey(entry.sampler);
    let idx = indexByKey.get(key);
    if (idx === undefined) {
      idx = uniqueSamplers.length;
      uniqueSamplers.push(entry.sampler);
      indexByKey.set(key, idx);
    }
    samplerIndexBySlot.set(entry.slot, idx);
  }
  return { uniqueSamplers, samplerIndexBySlot };
}

export function resolveStandardMaterialTextureTier(
  textureMask: number,
  reusesOcclusionFromMR = false,
): StandardMaterialTierResolution {
  const mask = textureMask >>> 0;
  const hasMr = (mask & (1 << StandardMaterialTextureSlot.metallicRoughness)) !== 0;
  const hasOcc = (mask & (1 << StandardMaterialTextureSlot.occlusion)) !== 0;
  const reuseOcc = reusesOcclusionFromMR && hasMr && hasOcc;
  const effective = reuseOcc ? (mask & ~(1 << StandardMaterialTextureSlot.occlusion)) >>> 0 : mask;
  const slots: number[] = [];
  for (let bit = 0; bit < 30; bit++) {
    if ((effective & (1 << bit)) !== 0) slots.push(bit);
  }
  const tier: StandardMaterialTier =
    (effective & ~STANDARD_MATERIAL_CORE_TIER0_MASK) === 0 ? 'tier0' : 'tier1';
  return {
    tier,
    effectiveTextureMask: effective,
    activeMaterialSlots: slots,
    reusesOcclusionFromMetallicRoughness: reuseOcc,
    uvTransformTailBytes: tier === 'tier0' ? 0 : slots.length * STANDARD_UV_TRANSFORM_STRIDE_BYTES,
  };
}

export function buildTier1CustomMaterialLayout(
  activeSlots: readonly number[],
  maxSampledTexturesPerStage = 16,
  reservedStageTextures = 4,
): readonly KernelCustomMaterialLayoutEntry[] {
  const budget = Math.max(1, maxSampledTexturesPerStage - reservedStageTextures);
  const capped = activeSlots.slice(0, budget);
  const entries: KernelCustomMaterialLayoutEntry[] = [];
  let binding = 1;
  for (let i = 0; i < capped.length; i++) {
    const slot = capped[i];
    const visibility =
      slot === StandardMaterialTextureSlot.displacement ? 'vertex-fragment' : 'fragment';
    entries.push({ binding: binding++, visibility, kind: 'texture-2d' });
    entries.push({ binding: binding++, visibility, kind: 'sampler-filtering' });
  }
  return entries;
}

export interface ExtendedSlotUvRecordInput {
  readonly texCoord?: number | undefined;
  readonly flipY?: boolean | undefined;
  readonly offset?: readonly [number, number] | undefined;
  readonly scale?: readonly [number, number] | undefined;
  readonly uvScale?: readonly [number, number] | undefined;
  readonly rotation?: number | undefined;
  readonly scroll?: readonly [number, number] | undefined;
}

/**
 * Packs a 12-float (48 B) per-slot UV coordinate record matching `TEXTURE_COORDINATES_WGSL`:
 * - `[0..3]` `uv_transform`: `(offset.x, offset.y, scale.x, scale.y)`
 * - `[4..7]` `uv_metadata`: `(texCoord [0..7], flipY [0|1], uvScale.x, uvScale.y)`
 * - `[8..11]` `uv_rotation`: `(cos(rot), sin(rot), scroll.x, scroll.y)`
 */
export function packExtendedSlotUvRecord(
  out: Float32Array,
  floatOffset: number,
  record: ExtendedSlotUvRecordInput | undefined,
): void {
  const ox = record?.offset?.[0] ?? 0;
  const oy = record?.offset?.[1] ?? 0;
  const sx = record?.scale?.[0] ?? 1;
  const sy = record?.scale?.[1] ?? 1;
  const texCoord = Math.max(0, Math.min(7, Math.trunc(record?.texCoord ?? 0)));
  const flipY = record?.flipY === true ? 1 : 0;
  const usx = record?.uvScale?.[0] ?? 1;
  const usy = record?.uvScale?.[1] ?? 1;
  const rot = record?.rotation ?? 0;
  const scx = record?.scroll?.[0] ?? 0;
  const scy = record?.scroll?.[1] ?? 0;
  out[floatOffset] = ox;
  out[floatOffset + 1] = oy;
  out[floatOffset + 2] = sx;
  out[floatOffset + 3] = sy;
  out[floatOffset + 4] = texCoord;
  out[floatOffset + 5] = flipY;
  out[floatOffset + 6] = usx;
  out[floatOffset + 7] = usy;
  out[floatOffset + 8] = Math.cos(rot);
  out[floatOffset + 9] = Math.sin(rot);
  out[floatOffset + 10] = scx;
  out[floatOffset + 11] = scy;
}

export function packTier1UvTransformSlot(
  out: Float32Array,
  floatOffset: number,
  matrix2x2: readonly [number, number, number, number] = [1, 0, 0, 1],
  offsetXy: readonly [number, number] = [0, 0],
  scrollRateXy: readonly [number, number] = [0, 0],
  texCoordIndex = 0,
  flipY = false,
): void {
  out[floatOffset] = matrix2x2[0];
  out[floatOffset + 1] = matrix2x2[1];
  out[floatOffset + 2] = matrix2x2[2];
  out[floatOffset + 3] = matrix2x2[3];
  out[floatOffset + 4] = offsetXy[0];
  out[floatOffset + 5] = offsetXy[1];
  out[floatOffset + 6] = scrollRateXy[0];
  out[floatOffset + 7] = scrollRateXy[1];
  out[floatOffset + 8] = texCoordIndex;
  out[floatOffset + 9] = flipY ? 1 : 0;
  out[floatOffset + 10] = 0;
  out[floatOffset + 11] = 0;
}

export type MaterialEarlyPassPrepassVariant =
  | 'none'
  | 'position-only-12b'
  | 'masked-20b'
  | 'masked-alpha-hash';

export interface MaterialEarlyPassRoutingInput {
  readonly alphaMode?: 'opaque' | 'mask' | 'blend' | undefined;
  readonly transparent?: boolean | undefined;
  readonly alphaHash?: boolean | undefined;
  readonly hasLocalClippingPlanes?: boolean | undefined;
  readonly hasLodTransition?: boolean | undefined;
}

export interface MaterialEarlyPassRoutingResult {
  readonly prepassVariant: MaterialEarlyPassPrepassVariant;
  readonly shadowVariant: MaterialEarlyPassPrepassVariant;
  readonly ezpmmEligible: boolean;
}

export function classifyMaterialEarlyPassRouting(
  input: MaterialEarlyPassRoutingInput,
): MaterialEarlyPassRoutingResult {
  if (input.transparent === true || input.alphaMode === 'blend') {
    return { prepassVariant: 'none', shadowVariant: 'none', ezpmmEligible: false };
  }
  const maskedHashVariant = 'masked-alpha-hash' as const;
  const posOnly12bVariant = 'position-only-12b' as const;
  if (input.alphaHash === true) {
    return {
      prepassVariant: maskedHashVariant,
      shadowVariant: maskedHashVariant,
      ezpmmEligible: true,
    };
  }
  if (
    input.alphaMode === 'mask' ||
    input.hasLocalClippingPlanes === true ||
    input.hasLodTransition === true
  ) {
    return { prepassVariant: 'masked-20b', shadowVariant: 'masked-20b', ezpmmEligible: true };
  }
  return {
    prepassVariant: posOnly12bVariant,
    shadowVariant: posOnly12bVariant,
    ezpmmEligible: false,
  };
}

// --- Contract B: ViewUniform 2048B Offsets, Zero-GC TypedArray Views & TranslatedWorld ---
export { VIEW_UNIFORM_BYTES };
export const VIEW_UNIFORM_FLOATS = 512;
export const VIEW_UNIFORM_CLIP_PLANES_EXT_FLOAT_OFFSET = 480;
export const VIEW_UNIFORM_SURFACE_MIP_BIAS_VEC_FLOAT_OFFSET = 496;
export const VIEW_UNIFORM_FRAME_TIME_VIEWPORT_FLOAT_OFFSET = 500;
export const VIEW_UNIFORM_TRANSLATED_WORLD_ORIGIN_FLOAT_OFFSET = 504;
export const VIEW_UNIFORM_SUBSURFACE_PROFILE_META_U32_OFFSET = 508;
export const KERNEL_VIEW_FLAG_IS_ORTHO = 32768;

const U32_VIEW_CACHE = new WeakMap<ArrayBufferLike, Map<string, Uint32Array>>();
const I32_VIEW_CACHE = new WeakMap<ArrayBufferLike, Map<string, Int32Array>>();

export function getCachedBufferU32View(f: Float32Array): Uint32Array {
  let byRange = U32_VIEW_CACHE.get(f.buffer);
  if (byRange === undefined) {
    byRange = new Map();
    U32_VIEW_CACHE.set(f.buffer, byRange);
  }
  const key = `${f.byteOffset}:${f.length}`;
  let view = byRange.get(key);
  if (view === undefined) {
    view = new Uint32Array(f.buffer, f.byteOffset, f.length);
    byRange.set(key, view);
  }
  return view;
}

export function getCachedBufferI32View(f: Float32Array): Int32Array {
  let byRange = I32_VIEW_CACHE.get(f.buffer);
  if (byRange === undefined) {
    byRange = new Map();
    I32_VIEW_CACHE.set(f.buffer, byRange);
  }
  const key = `${f.byteOffset}:${f.length}`;
  let view = byRange.get(key);
  if (view === undefined) {
    view = new Int32Array(f.buffer, f.byteOffset, f.length);
    byRange.set(key, view);
  }
  return view;
}

export function computePreViewTranslationF64(
  cameraPosition: readonly [number, number, number],
): readonly [number, number, number] {
  return [-cameraPosition[0], -cameraPosition[1], -cameraPosition[2]];
}

// --- Contract C: Canonical @location(0..14), Vertex Guard & 5-Stream TangentFrame32 / Skinning ---
export const STANDARD_VERTEX_LOCATIONS = {
  position: 0,
  normal: 1,
  uv0: 2,
  tangent: 3,
  skinIndex: 4,
  skinWeight: 5,
  uv1: 6,
  uv2: 7,
  uv3: 8,
  uv4: 9,
  uv5: 10,
  uv6: 11,
  uv7: 12,
  color: 13,
  tangentFrame: 14,
} as const;

function stripWgslCommentsForParse(wgsl: string): string {
  return wgsl.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
}

function collectEntryRequiredLocations(cleanWgsl: string, entryPoint: string): Set<number> {
  const required = new Set<number>();
  const structs = new Map<string, string>();
  const structRe = /struct\s+([A-Za-z_]\w*)\s*\{([^}]*)\}/g;
  for (const m of cleanWgsl.matchAll(structRe)) {
    structs.set(m[1] ?? '', m[2] ?? '');
  }
  const fnRe = new RegExp(`fn\\s+${entryPoint}\\s*\\(([\\s\\S]*?)\\)\\s*(?:->|\\{)`);
  const fnMatch = cleanWgsl.match(fnRe);
  const paramsSrc = fnMatch ? (fnMatch[1] ?? '') : cleanWgsl;
  for (const lm of paramsSrc.matchAll(/@location\(\s*(\d+)\s*\)/g)) {
    required.add(Number(lm[1]));
  }
  for (const pm of paramsSrc.matchAll(/:\s*([A-Za-z_]\w*)/g)) {
    const body = structs.get(pm[1] ?? '');
    if (body !== undefined) {
      for (const sm of body.matchAll(/@location\(\s*(\d+)\s*\)/g)) {
        required.add(Number(sm[1]));
      }
    }
  }
  return required;
}

export interface VertexInputValidationLimits {
  readonly maxVertexBuffers?: number | undefined;
  readonly maxVertexAttributes?: number | undefined;
}

export function validateKernelVertexInputLayout(
  wgslCode: string,
  vertexEntryPoint: string,
  layouts: readonly KernelVertexBufferLayoutDesc[],
  limits: VertexInputValidationLimits = {},
): Result<void, KernelError> {
  const maxBuffers = limits.maxVertexBuffers ?? 8;
  const maxAttrs = limits.maxVertexAttributes ?? 16;
  if (layouts.length > maxBuffers) {
    return kernelErr(
      'kernel-pipeline-create-failed',
      'validateKernelVertexInputLayout',
      `<= ${maxBuffers} vertex buffers`,
      `Vertex buffer count ${layouts.length} exceeds limit ${maxBuffers}`,
    );
  }
  const provided = new Set<number>();
  let attrCount = 0;
  for (const layout of layouts) {
    for (const attr of layout.attributes) {
      attrCount += 1;
      provided.add(attr.shaderLocation);
    }
  }
  if (attrCount > maxAttrs) {
    return kernelErr(
      'kernel-pipeline-create-failed',
      'validateKernelVertexInputLayout',
      `<= ${maxAttrs} vertex attributes`,
      `Vertex attribute count ${attrCount} exceeds limit ${maxAttrs}`,
    );
  }
  const clean = stripWgslCommentsForParse(wgslCode);
  const required = collectEntryRequiredLocations(clean, vertexEntryPoint);
  for (const loc of required) {
    if (!provided.has(loc)) {
      return kernelErr(
        'kernel-pipeline-create-failed',
        'validateKernelVertexInputLayout',
        PIPELINE_WGSL_ASSETS['standard_material_contract/001'].replaceAll(
          '__FX_TPL_0__',
          String(loc),
        ),
        PIPELINE_WGSL_ASSETS['standard_material_contract/002']
          .replaceAll('__FX_TPL_0__', String(loc))
          .replaceAll('__FX_TPL_1__', String(vertexEntryPoint)),
      );
    }
  }
  return ok(undefined);
}

export function decodeTangentFrame32Word(
  word: number,
  out: Float32Array | number[],
  offset = 0,
): void {
  const u = word >>> 0;
  let nx = ((u & 2047) / 2047) * 2 - 1;
  let ny = (((u >>> 11) & 2047) / 2047) * 2 - 1;
  let nz = 1 - Math.abs(nx) - Math.abs(ny);
  const fold = Math.max(-nz, 0);
  nx += nx >= 0 ? -fold : fold;
  ny += ny >= 0 ? -fold : fold;
  const inv = 1 / (Math.hypot(nx, ny, nz) || 1);
  nx *= inv;
  ny *= inv;
  nz *= inv;
  const sign = nz >= 0 ? 1 : -1;
  const a = -1 / (sign + nz);
  const b = nx * ny * a;
  const ax = 1 + sign * nx * nx * a;
  const ay = sign * b;
  const az = -sign * nx;
  const bx = b;
  const by = sign + ny * ny * a;
  const bz = -ny;
  const diamond = ((u >>> 22) & 511) / 512;
  const x = diamond < 0.5 ? 1 - 4 * diamond : 4 * diamond - 3;
  const y = (1 - Math.abs(x)) * (diamond < 0.5 ? 1 : -1);
  const scale = 1 / (Math.hypot(x, y) || 1);
  out[offset] = nx;
  out[offset + 1] = ny;
  out[offset + 2] = nz;
  out[offset + 3] = (ax * x + bx * y) * scale;
  out[offset + 4] = (ay * x + by * y) * scale;
  out[offset + 5] = (az * x + bz * y) * scale;
  out[offset + 6] = u >>> 31 ? -1 : 1;
}

export function encodeTangentFrame32Word(
  nxIn: number,
  nyIn: number,
  nzIn: number,
  txIn: number,
  tyIn: number,
  tzIn: number,
  handedness = 1,
): number {
  const nl = Math.hypot(nxIn, nyIn, nzIn) || 1;
  const nx = nxIn / nl;
  const ny = nyIn / nl;
  const nz = nzIn / nl;
  const invL1 = 1 / (Math.abs(nx) + Math.abs(ny) + Math.abs(nz) || 1);
  let ox = nx * invL1;
  let oy = ny * invL1;
  if (nz < 0) {
    const fx = (1 - Math.abs(oy)) * (ox >= 0 ? 1 : -1);
    const fy = (1 - Math.abs(ox)) * (oy >= 0 ? 1 : -1);
    ox = fx;
    oy = fy;
  }
  const uOct = Math.max(0, Math.min(2047, Math.round((ox * 0.5 + 0.5) * 2047)));
  const vOct = Math.max(0, Math.min(2047, Math.round((oy * 0.5 + 0.5) * 2047)));

  let qx = (uOct / 2047) * 2 - 1;
  let qy = (vOct / 2047) * 2 - 1;
  let qz = 1 - Math.abs(qx) - Math.abs(qy);
  const fold = Math.max(-qz, 0);
  qx += qx >= 0 ? -fold : fold;
  qy += qy >= 0 ? -fold : fold;
  const qInv = 1 / (Math.hypot(qx, qy, qz) || 1);
  qx *= qInv;
  qy *= qInv;
  qz *= qInv;

  const sign = qz >= 0 ? 1 : -1;
  const a = -1 / (sign + qz);
  const b = qx * qy * a;
  const ax = 1 + sign * qx * qx * a;
  const ay = sign * b;
  const az = -sign * qx;
  const bx = b;
  const by = sign + qy * qy * a;
  const bz = -qy;

  const tProj = nx * txIn + ny * tyIn + nz * tzIn;
  const txOrtho = txIn - nx * tProj;
  const tyOrtho = tyIn - ny * tProj;
  const tzOrtho = tzIn - nz * tProj;
  let dx = txOrtho * ax + tyOrtho * ay + tzOrtho * az;
  let dy = txOrtho * bx + tyOrtho * by + tzOrtho * bz;
  const dL1 = Math.abs(dx) + Math.abs(dy);
  if (dL1 > 1e-8) {
    dx /= dL1;
    dy /= dL1;
  } else {
    dx = 1;
    dy = 0;
  }
  const diamond = dy >= 0 ? 0.25 * (1 - dx) : 0.75 + 0.25 * dx;
  const angleBits = Math.round(diamond * 512) & 511;
  const handBit = handedness < 0 ? 0x8000_0000 : 0;
  return (uOct | (vOct << 11) | (angleBits << 22) | handBit) >>> 0;
}

export interface PackedSplitMeshResult {
  readonly bytes: Uint8Array;
  readonly vertexCount: number;
  readonly vertexLayoutId: number;
  readonly streams: readonly KernelMeshVertexStreamDesc[];
}

export function packFiveStreamStatic24B(
  interleaved48B: Float32Array,
  vertexCount: number,
  colorsRgbaF32?: Float32Array,
): PackedSplitMeshResult {
  const n = Math.max(0, vertexCount | 0);
  const hasColor = colorsRgbaF32 !== undefined && colorsRgbaF32.length >= n * 4;
  const totalBytes = n * (hasColor ? 40 : 24);
  const buf = new ArrayBuffer(totalBytes);
  const posOut = new Float32Array(buf, 0, n * 3);
  const uvOut = new Float32Array(buf, n * 12, n * 2);
  const tfOut = new Uint32Array(buf, n * 20, n);
  for (let i = 0; i < n; i++) {
    const src = i * 12;
    posOut[i * 3] = interleaved48B[src] ?? 0;
    posOut[i * 3 + 1] = interleaved48B[src + 1] ?? 0;
    posOut[i * 3 + 2] = interleaved48B[src + 2] ?? 0;
    uvOut[i * 2] = interleaved48B[src + 6] ?? 0;
    uvOut[i * 2 + 1] = interleaved48B[src + 7] ?? 0;
    tfOut[i] = encodeTangentFrame32Word(
      interleaved48B[src + 3] ?? 0,
      interleaved48B[src + 4] ?? 1,
      interleaved48B[src + 5] ?? 0,
      interleaved48B[src + 8] ?? 1,
      interleaved48B[src + 9] ?? 0,
      interleaved48B[src + 10] ?? 0,
      (interleaved48B[src + 11] ?? 1) < 0 ? -1 : 1,
    );
  }
  const streams: KernelMeshVertexStreamDesc[] = [
    {
      offset: 0,
      size: n * 12,
      arrayStride: 12,
      attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }],
    },
    {
      offset: n * 12,
      size: n * 8,
      arrayStride: 8,
      attributes: [{ shaderLocation: 2, offset: 0, format: 'float32x2' }],
    },
    {
      offset: n * 20,
      size: n * 4,
      arrayStride: 4,
      attributes: [{ shaderLocation: 14, offset: 0, format: 'uint32' }],
    },
  ];
  if (hasColor && colorsRgbaF32 !== undefined) {
    new Float32Array(buf, n * 24, n * 4).set(colorsRgbaF32.subarray(0, n * 4));
    streams.push({
      offset: n * 24,
      size: n * 16,
      arrayStride: 16,
      attributes: [{ shaderLocation: 13, offset: 0, format: 'float32x4' }],
    });
  }
  return {
    bytes: new Uint8Array(buf),
    vertexCount: n,
    vertexLayoutId: hasColor
      ? VERTEX_LAYOUT_ID_STATIC_PACKED_COLOR_40
      : VERTEX_LAYOUT_ID_STATIC_PACKED_24,
    streams,
  };
}

export function packDepthPositionStream12B(
  positions3F32: Float32Array,
  vertexCount: number,
): PackedSplitMeshResult {
  const n = Math.max(0, vertexCount | 0);
  const buf = new ArrayBuffer(n * 12);
  new Float32Array(buf, 0, n * 3).set(positions3F32.subarray(0, n * 3));
  return {
    bytes: new Uint8Array(buf),
    vertexCount: n,
    vertexLayoutId: VERTEX_LAYOUT_ID_DEPTH_POS_12,
    streams: [
      {
        offset: 0,
        size: n * 12,
        arrayStride: 12,
        attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }],
      },
    ],
  };
}

export function packMaskedDepthStream20B(
  positions3F32: Float32Array,
  uvs2F32: Float32Array,
  vertexCount: number,
): PackedSplitMeshResult {
  const n = Math.max(0, vertexCount | 0);
  const buf = new ArrayBuffer(n * 20);
  new Float32Array(buf, 0, n * 3).set(positions3F32.subarray(0, n * 3));
  new Float32Array(buf, n * 12, n * 2).set(uvs2F32.subarray(0, n * 2));
  return {
    bytes: new Uint8Array(buf),
    vertexCount: n,
    vertexLayoutId: VERTEX_LAYOUT_ID_DEPTH_MASKED_20,
    streams: [
      {
        offset: 0,
        size: n * 12,
        arrayStride: 12,
        attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }],
      },
      {
        offset: n * 12,
        size: n * 8,
        arrayStride: 8,
        attributes: [{ shaderLocation: 2, offset: 0, format: 'float32x2' }],
      },
    ],
  };
}

function writeSkinnedStream0_24B(
  buf: ArrayBuffer,
  interleaved: Float32Array,
  vertexCount: number,
  strideFloats: number,
): void {
  const dv = new DataView(buf);
  for (let i = 0; i < vertexCount; i++) {
    const src = i * strideFloats;
    const dst = i * 24;
    dv.setFloat32(dst, interleaved[src] ?? 0, true);
    dv.setFloat32(dst + 4, interleaved[src + 1] ?? 0, true);
    dv.setFloat32(dst + 8, interleaved[src + 2] ?? 0, true);
    for (let j = 0; j < 4; j++) {
      const joint = Math.max(0, Math.min(65535, Math.round(interleaved[src + 12 + j] ?? 0)));
      dv.setUint16(dst + 12 + j * 2, joint, true);
    }
    const w0 = Math.max(0, interleaved[src + 16] ?? 1);
    const w1 = Math.max(0, interleaved[src + 17] ?? 0);
    const w2 = Math.max(0, interleaved[src + 18] ?? 0);
    const w3 = Math.max(0, interleaved[src + 19] ?? 0);
    const wSum = w0 + w1 + w2 + w3 || 1;
    const b0 = Math.min(255, Math.round((w0 / wSum) * 255));
    const b1 = Math.min(255, Math.round((w1 / wSum) * 255));
    const b2 = Math.min(255, Math.round((w2 / wSum) * 255));
    const b3 = Math.max(0, Math.min(255, 255 - b0 - b1 - b2));
    dv.setUint8(dst + 20, b0);
    dv.setUint8(dst + 21, b1);
    dv.setUint8(dst + 22, b2);
    dv.setUint8(dst + 23, b3);
  }
}

export function packSkinnedDepthStream24B(
  interleaved80B: Float32Array,
  vertexCount: number,
): PackedSplitMeshResult {
  const n = Math.max(0, vertexCount | 0);
  const buf = new ArrayBuffer(n * 24);
  writeSkinnedStream0_24B(buf, interleaved80B, n, 20);
  return {
    bytes: new Uint8Array(buf),
    vertexCount: n,
    vertexLayoutId: VERTEX_LAYOUT_ID_SKINNED_DEPTH_24,
    streams: [
      {
        offset: 0,
        size: n * 24,
        arrayStride: 24,
        attributes: [
          { shaderLocation: 0, offset: 0, format: 'float32x3' },
          { shaderLocation: 4, offset: 12, format: 'uint16x4' },
          { shaderLocation: 5, offset: 20, format: 'unorm8x4' },
        ],
      },
    ],
  };
}

export function packFiveStreamSkinned36B(
  interleaved80B: Float32Array,
  vertexCount: number,
): PackedSplitMeshResult {
  const n = Math.max(0, vertexCount | 0);
  const buf = new ArrayBuffer(n * 36);
  writeSkinnedStream0_24B(buf, interleaved80B, n, 20);
  const uvOut = new Float32Array(buf, n * 24, n * 2);
  const tfOut = new Uint32Array(buf, n * 32, n);
  for (let i = 0; i < n; i++) {
    const src = i * 20;
    uvOut[i * 2] = interleaved80B[src + 6] ?? 0;
    uvOut[i * 2 + 1] = interleaved80B[src + 7] ?? 0;
    tfOut[i] = encodeTangentFrame32Word(
      interleaved80B[src + 3] ?? 0,
      interleaved80B[src + 4] ?? 1,
      interleaved80B[src + 5] ?? 0,
      interleaved80B[src + 8] ?? 1,
      interleaved80B[src + 9] ?? 0,
      interleaved80B[src + 10] ?? 0,
      (interleaved80B[src + 11] ?? 1) < 0 ? -1 : 1,
    );
  }
  return {
    bytes: new Uint8Array(buf),
    vertexCount: n,
    vertexLayoutId: VERTEX_LAYOUT_ID_SKINNED_PACKED_36,
    streams: [
      {
        offset: 0,
        size: n * 24,
        arrayStride: 24,
        attributes: [
          { shaderLocation: 0, offset: 0, format: 'float32x3' },
          { shaderLocation: 4, offset: 12, format: 'uint16x4' },
          { shaderLocation: 5, offset: 20, format: 'unorm8x4' },
        ],
      },
      {
        offset: n * 24,
        size: n * 8,
        arrayStride: 8,
        attributes: [{ shaderLocation: 2, offset: 0, format: 'float32x2' }],
      },
      {
        offset: n * 32,
        size: n * 4,
        arrayStride: 4,
        attributes: [{ shaderLocation: 14, offset: 0, format: 'uint32' }],
      },
    ],
  };
}

// --- Contract D: Shading Models, StandardMaterialProgramKey & Compact VsOut WGSL Builders ---
export type KernelShadingModel =
  | 'default-lit'
  | 'clear-coat'
  | 'unlit'
  | 'lambert'
  | 'phong'
  | 'toon'
  | 'matcap'
  | 'standard'
  | 'physical'
  | 'thin-translucent'
  | 'subsurface'
  | 'preintegrated-skin'
  | 'subsurface-profile'
  | 'two-sided-foliage'
  | 'cloth'
  | 'iridescence'
  | 'hair'
  | 'eye'
  | 'depth'
  | 'distance'
  | 'shadow-catcher'
  | 'single-layer-water';

const SHADING_MODEL_CODE_MAP: Readonly<Record<KernelShadingModel, number>> = {
  'default-lit': 0,
  standard: 0,
  physical: 0,
  unlit: 1,
  subsurface: 2,
  'preintegrated-skin': 3,
  'subsurface-profile': 5,
  'two-sided-foliage': 6,
  'single-layer-water': 10,
  'clear-coat': 11,
  cloth: 12,
  iridescence: 13,
  hair: 14,
  eye: 15,
  'thin-translucent': 16,
  lambert: 17,
  phong: 18,
  toon: 19,
  matcap: 20,
  depth: 21,
  distance: 22,
  'shadow-catcher': 23,
};

export const KERNEL_SHADING_MODELS = Object.keys(
  SHADING_MODEL_CODE_MAP,
) as readonly KernelShadingModel[];

export function encodeKernelShadingModelCode(model: KernelShadingModel | undefined): number {
  if (model === undefined) return 0;
  return SHADING_MODEL_CODE_MAP[model] ?? 0;
}

export interface StandardMaterialProgramKey {
  readonly pass?: string | undefined;
  readonly shadingModel: KernelShadingModel;
  readonly tier: StandardMaterialTier;
  readonly tierIndex?: 0 | 1 | undefined;
  readonly textureMask: number;
  readonly lobeFlags: number;
  readonly layerBits: number;
  readonly featureBits?: number | undefined;
  readonly alphaMode: 'opaque' | 'mask' | 'hash' | 'blend';
  readonly skinned: boolean;
  readonly hasVertexColor: boolean;
  readonly tangentFrame32: boolean;
  readonly uvPairCount: 1 | 2 | 3 | 4;
  readonly maxUvChannel?: number | undefined;
  readonly localClipPlaneCount: 0 | 1 | 2 | 3 | 4 | 5 | 6;
}

export interface CompactVsOutConfig {
  readonly structName?: string | undefined;
  readonly includeWorldPos?: boolean | undefined;
  readonly includeTangent?: boolean | undefined;
  readonly includeVertexColor?: boolean | undefined;
  readonly includeLocalPos?: boolean | undefined;
  readonly extraUvPairs?: 0 | 1 | 2 | 3 | undefined;
  readonly includeVelocityClipDelta?: boolean | undefined;
}

export function computeCompactVsOutVaryingCount(cfg: CompactVsOutConfig = {}): number {
  let count = 3; // world_n_fog, flat obj_meta, uv_pair0
  if (cfg.includeWorldPos === true) count += 1;
  if (cfg.includeTangent === true) count += 1; // world_t only (world_b reconstructed in FS!)
  if (cfg.includeVertexColor === true) count += 1;
  if (cfg.includeLocalPos === true) count += 1;
  count += cfg.extraUvPairs ?? 0;
  if (cfg.includeVelocityClipDelta === true) count += 1;
  return count;
}

export function buildCompactVsOutStructWgsl(cfg: CompactVsOutConfig = {}): string {
  const count = computeCompactVsOutVaryingCount(cfg);
  if (count > 14) {
    throw new RangeError(`Compact VsOut varying count ${count} exceeds WebGL2 14-varying cap`);
  }
  const name = cfg.structName ?? 'CompactVsOut';
  const lines: string[] = [
    `struct ${name} {`,
    '  @builtin(position) @invariant clip: vec4<f32>,',
    '  @location(0) world_n_fog: vec4<f32>,',
    '  @location(1) @interpolate(flat) obj_meta: vec4<u32>,',
    '  @location(2) uv_pair0: vec4<f32>,',
  ];
  let loc = 3;
  if (cfg.includeWorldPos === true)
    lines.push(
      PIPELINE_WGSL_ASSETS['standard_material_contract/003'].replaceAll(
        '__FX_TPL_0__',
        String(loc++),
      ),
    );
  if (cfg.includeTangent === true)
    lines.push(
      PIPELINE_WGSL_ASSETS['standard_material_contract/004'].replaceAll(
        '__FX_TPL_0__',
        String(loc++),
      ),
    );
  if (cfg.includeVertexColor === true)
    lines.push(
      PIPELINE_WGSL_ASSETS['standard_material_contract/005'].replaceAll(
        '__FX_TPL_0__',
        String(loc++),
      ),
    );
  if (cfg.includeLocalPos === true)
    lines.push(
      PIPELINE_WGSL_ASSETS['standard_material_contract/006'].replaceAll(
        '__FX_TPL_0__',
        String(loc++),
      ),
    );
  const extraUvs = cfg.extraUvPairs ?? 0;
  for (let i = 1; i <= extraUvs; i++) {
    lines.push(
      PIPELINE_WGSL_ASSETS['standard_material_contract/007']
        .replaceAll('__FX_TPL_0__', String(loc++))
        .replaceAll('__FX_TPL_1__', String(i)),
    );
  }
  if (cfg.includeVelocityClipDelta === true) {
    lines.push(
      PIPELINE_WGSL_ASSETS['standard_material_contract/008'].replaceAll(
        '__FX_TPL_0__',
        String(loc++),
      ),
    );
  }
  lines.push('};');
  return lines.join('\n');
}

export function buildTangentFrame32VertexDecodeWgsl(): string {
  return PIPELINE_WGSL_ASSETS['standard_material_contract/009'].replaceAll(
    '__FX_TPL_0__',
    String(TANGENT_FRAME32_WGSL),
  );
}

export function buildCompressedSkinningVertexWgsl(jointArrayIdent = 'skin_joints'): string {
  return PIPELINE_WGSL_ASSETS['standard_material_contract/010']
    .replaceAll('__FX_TPL_0__', String(jointArrayIdent))
    .replaceAll('__FX_TPL_1__', String(jointArrayIdent))
    .replaceAll('__FX_TPL_2__', String(jointArrayIdent))
    .replaceAll('__FX_TPL_3__', String(jointArrayIdent));
}
