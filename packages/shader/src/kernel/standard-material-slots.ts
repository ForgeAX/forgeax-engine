// Logical material slots are shared by shader generation and resource selection.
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

export const WGSL_SLOT_TEXTURE_IDENT: readonly string[] = [
  't_albedo',
  't_normal',
  't_metallic_roughness',
  't_emissive',
  't_occlusion',
  't_metallic',
  't_roughness',
  't_alpha',
  't_bump',
  't_displacement',
  't_light_map',
  't_clearcoat',
  't_clearcoat_roughness',
  't_clearcoat_normal',
  't_sheen_color',
  't_sheen_roughness',
  't_iridescence',
  't_iridescence_thickness',
  't_anisotropy',
  't_specular',
  't_specular_color',
  't_transmission',
  't_thickness',
  't_diffuse_transmission',
  't_diffuse_transmission_color',
  't_scatter_mask',
  't_gradient_map',
  't_matcap',
  't_brdf_lut',
  't_direct_dfg_lut',
];

export const STANDARD_MATERIAL_CORE_TIER0_MASK = 0b1_1111;

// Uniform layout identity depends on physical slots, not on which channel
// the shader reads from a shared texture.
export function standardBoundTextureMask(mask: number | undefined): number {
  if (mask === undefined) return STANDARD_MATERIAL_CORE_TIER0_MASK;
  if (mask & (1 << StandardMaterialTextureSlot.bump))
    mask |= 1 << StandardMaterialTextureSlot.normal;
  if (mask & (1 << StandardMaterialTextureSlot.alpha))
    mask |= 1 << StandardMaterialTextureSlot.occlusion;
  return mask & STANDARD_MATERIAL_CORE_TIER0_MASK;
}

// Group 0 binding 3 is the uniform path's scene buffer. Both paths
// keep the sampler at binding 2, including for environment lookups.
export function coreTextureBinding(slot: number, uniform: boolean): number {
  return slot === StandardMaterialTextureSlot.baseColor ? 1 : slot + (uniform ? 3 : 2);
}

// Shared with standardMaterialLayerBits, including scalar-only kernel input.
export const StandardMaterialLayer = {
  clearcoat: 1,
  sheen: 2,
  anisotropy: 8,
  iridescence: 16,
} as const;
export const DIRECT_UNIFORM_LAYERS =
  StandardMaterialLayer.clearcoat | StandardMaterialLayer.sheen | StandardMaterialLayer.anisotropy;

// One physical slot can carry both logical coat channels.
export type UniformCoatMap = 'none' | 'strength' | 'roughness' | 'shared' | 'separate';
export const UNIFORM_COAT_BINDING = 30;
export const UNIFORM_COAT_ROUGHNESS_BINDING = 31;
export function coatTextureCount(map: UniformCoatMap): number {
  return map === 'separate' ? 2 : map === 'none' ? 0 : 1;
}

/** Tier-1 coat factor and roughness can use R and G of a single lookup. */
export const SHARED_CLEARCOAT_MAP = 1 << 8;

/** Only lit tier-1 parents with uniform specular inputs can own the distance
 * reference RGB lanes. Keep thin coating (.w), IOR and transmission intact. */
export function usesUniformCoatDielectric(key: {
  readonly tier: string;
  readonly shadingModel: string;
  readonly featureBits?: number | undefined;
  readonly textureMask: number;
  readonly layerBits: number;
}): boolean {
  const slots = StandardMaterialTextureSlot;
  return (
    key.tier === 'tier1' &&
    key.layerBits === 1 &&
    (key.shadingModel === 'clear-coat' ||
      key.shadingModel === 'standard' ||
      key.shadingModel === 'default-lit') &&
    ((key.featureBits ?? 0) & 16) === 0 &&
    (key.textureMask & ((1 << slots.specular) | (1 << slots.specularColor))) === 0
  );
}

/** An authored LUT always wins over a lower-cost analytic lighting recipe. */
export function usesMobileBrdf(
  input: {
    readonly mobileBrdf?: boolean | undefined;
    readonly environmentBrdfApprox?: boolean | undefined;
    readonly directMultiscattering?: 'none' | 'approx' | 'lut' | undefined;
    readonly directMultiscatteringLut?: boolean | undefined;
  },
  textureMask = 0,
): boolean {
  const lutMask =
    (1 << StandardMaterialTextureSlot.brdfLut) | (1 << StandardMaterialTextureSlot.directDfgLut);
  return (
    input.mobileBrdf === true &&
    input.environmentBrdfApprox !== false &&
    input.directMultiscattering !== 'lut' &&
    input.directMultiscatteringLut !== true &&
    (textureMask & lutMask) === 0
  );
}
