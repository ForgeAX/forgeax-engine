import { uniformUsesFittedDfg, uniformUsesScreenMasks } from '../kernel/forward-pass-variant.js';
import {
  coatTextureCount,
  SHARED_CLEARCOAT_MAP,
  standardBoundTextureMask,
  type UniformCoatMap,
} from '../kernel/standard-material-slots.js';
import type { TextureId } from './kernel-primitives.js';
import {
  UNIFORM_PBR_FLAG_INLINE_SSR,
  UNIFORM_PBR_FLAG_PLANAR_REFLECTION,
  UNIFORM_PBR_FLAG_RECT_AREA_LTC,
} from './shared-shaders.js';
import {
  computeShaderFeatureBits,
  kernelLayerTextureMask,
  standardMaterialLayerBits,
} from './standard-material-features.js';
import { isNonIdentityExtendedMapSlot } from './standard-material-shader-layout.js';
import type {
  KernelExtendedTextureSlotInput,
  KernelResourceKey,
  KernelStandardMaterialInput,
} from './types.js';

export interface UniformMaterialLayers {
  readonly bits: number;
  readonly coat: UniformCoatMap;
  readonly strength: TextureId | undefined;
  readonly roughness: TextureId | undefined;
}

type Textures = ReadonlyMap<KernelResourceKey, TextureId>;

function coatTexture(
  textures: Textures,
  slot: KernelExtendedTextureSlotInput | undefined,
  legacy: KernelResourceKey | undefined,
) {
  // A Uniform draw has one UV transform and sampler. Keep scalar behavior
  // on slots whose own footprint cannot be represented by this input.
  if (
    isNonIdentityExtendedMapSlot(slot) ||
    (slot?.uvScale?.[0] ?? 1) !== 1 ||
    (slot?.uvScale?.[1] ?? 1) !== 1
  )
    return undefined;
  const key = slot?.textureKey ?? legacy;
  return key === undefined ? slot?.textureId : textures.get(key);
}

function coatMode(
  input: KernelStandardMaterialInput,
  mask: number,
  strength: TextureId | undefined,
  roughness: TextureId | undefined,
): UniformCoatMap {
  if (strength === undefined) return roughness === undefined ? 'none' : 'roughness';
  if (roughness === undefined) return 'strength';
  return strength === roughness &&
    (computeShaderFeatureBits(input, mask) & SHARED_CLEARCOAT_MAP) !== 0
    ? 'shared'
    : 'separate';
}

export function resolveUniformMaterialLayers(
  input: KernelStandardMaterialInput,
  textures: Textures,
  previous?: UniformMaterialLayers,
): UniformMaterialLayers | undefined {
  if (
    input.customShaderKey !== undefined ||
    input.surfaceModuleWgsl ||
    input.unlit ||
    (input.primitiveTopology ?? 'triangle-list') !== 'triangle-list'
  )
    return undefined;
  const mask = kernelLayerTextureMask(input);
  const bits = standardMaterialLayerBits(input, mask);
  if (!bits) return undefined;
  const strength = coatTexture(
    textures,
    input.extendedMaps?.clearcoatTexture,
    input.clearcoatTextureKey,
  );
  const roughness = coatTexture(
    textures,
    input.extendedMaps?.clearcoatRoughnessTexture,
    input.clearcoatRoughnessTextureKey,
  );
  const coat = coatMode(input, mask, strength, roughness);
  if (previous && sameLayerInputs(previous, bits, coat, strength, roughness)) return previous;
  return { bits, coat, strength, roughness };
}

function sameLayerInputs(
  a: UniformMaterialLayers,
  bits: number,
  coat: UniformCoatMap,
  strength: TextureId | undefined,
  roughness: TextureId | undefined,
): boolean {
  return a.bits === bits && a.coat === coat && a.strength === strength && a.roughness === roughness;
}

export function sameUniformLayers(
  a: UniformMaterialLayers | undefined,
  b: UniformMaterialLayers | undefined,
): boolean {
  return (
    a === b ||
    (a !== undefined &&
      b !== undefined &&
      sameLayerInputs(a, b.bits, b.coat, b.strength, b.roughness))
  );
}

export function uniformMaterialLayersChanged(
  previous: UniformMaterialLayers | undefined,
  input: KernelStandardMaterialInput,
  textures: Textures,
): boolean {
  return previous !== resolveUniformMaterialLayers(input, textures, previous);
}

export function countOptionalFlagTextures(flags: number): number {
  let count = 0;
  if ((flags & UNIFORM_PBR_FLAG_INLINE_SSR) !== 0) count += 2;
  if ((flags & UNIFORM_PBR_FLAG_PLANAR_REFLECTION) !== 0) count += 1;
  if ((flags & UNIFORM_PBR_FLAG_RECT_AREA_LTC) !== 0) count += 2;
  return count;
}

// WebGL2 and GLES guarantee 16 fragment textures. Preserve the existing
// pass when the full pair cannot fit. Take no partial copy of a shared map.
export function admittedCoatMap(
  layers: UniformMaterialLayers | undefined,
  mask: number | undefined,
  flags: number,
): UniformCoatMap {
  if (!layers || layers.coat === 'none' || mask === undefined) return 'none';
  // Cascades, spots, environment cube and light grid are always bound.
  let count = 4 + countOptionalFlagTextures(flags) + (uniformUsesScreenMasks(flags) ? 2 : 0);
  if (uniformUsesFittedDfg(flags)) count++;
  for (let slots = standardBoundTextureMask(mask); slots; slots &= slots - 1) count++;
  return count + coatTextureCount(layers.coat) <= 16 ? layers.coat : 'none';
}
