import { AssetGuid } from '@forgeax/engine/pack/guid';
import { definePackageId, type PackageId } from '@forgeax/engine/pack/source';
import type { AssetGuid as AssetGuidType } from '@forgeax/engine/types';

export function lfGuidText(value: AssetGuidType): string {
  return AssetGuid.format(value);
}

export function lfAssetGuid(packageId: PackageId, sourceKey: string): AssetGuidType {
  return AssetGuid.derive(packageId, sourceKey);
}

function parseAssetGuid(guid: string): AssetGuidType {
  const parsed = AssetGuid.parse(guid);
  if (!parsed.ok) {
    throw new Error(`Invalid static AssetGuid: ${guid}`);
  }
  return parsed.value;
}

/**
 * Stable deterministic PackageIds for the shared Light Function asset library.
 * Distinct from consumer scene/architecture packs so both can coexist in one project.
 */
export const LF_PACKAGE_IDS = Object.freeze({
  textures: definePackageId('019fc100-1100-7000-8000-000000000000'),
});

// ---------------------------------------------------------------------------
// Light Function Samplers (owned by assets/lf-textures.pack.ts)
// ---------------------------------------------------------------------------

export const LF_SAMPLER_KEYS = Object.freeze({
  clampLinear: 'sampler/lf-clamp-linear',
  repeatLinear: 'sampler/lf-repeat-linear',
  curveLut: 'sampler/lf-curve-lut',
} as const);

export const LF_SAMPLER_REFS = Object.freeze({
  clampLinear: lfAssetGuid(LF_PACKAGE_IDS.textures, LF_SAMPLER_KEYS.clampLinear),
  repeatLinear: lfAssetGuid(LF_PACKAGE_IDS.textures, LF_SAMPLER_KEYS.repeatLinear),
  curveLut: lfAssetGuid(LF_PACKAGE_IDS.textures, LF_SAMPLER_KEYS.curveLut),
});

// ---------------------------------------------------------------------------
// External Media Assets (assets/media/*.meta.json)
// ---------------------------------------------------------------------------

export const LF_MEDIA_GUIDS = Object.freeze({
  sanhuLogo: '019fc100-7000-7000-8000-000000000001' as const,
  wallWebm: '019fc100-7000-7000-8000-000000000004' as const,
});

export const LF_MEDIA_REFS = Object.freeze({
  sanhuLogo: parseAssetGuid(LF_MEDIA_GUIDS.sanhuLogo),
  wallWebm: parseAssetGuid(LF_MEDIA_GUIDS.wallWebm),
});

// ---------------------------------------------------------------------------
// Light Function Sub-Assets (owned by assets/lf-textures.pack.ts)
// 7 GPU-generated LF textures (`gpu-texture/<generator>/<output>`) covering 2D patterns,
// native 6-face Cube, 256x4 rgba16float Curve LUT, and 32^3 3D Noise, plus SpotLight IES/Cookie.
// ---------------------------------------------------------------------------

export const LF_TEXTURE_GENERATOR_NAMES = Object.freeze({
  radialFan: 'lf-radial-fan',
  clouds: 'lf-clouds',
  blinds: 'lf-blinds',
  orthogonalGrid: 'lf-orthogonal-grid',
  cubeLantern: 'lf-cube-lantern',
  curveLut: 'lf-curve-lut',
  noise3d: 'lf-noise-3d',
} as const);

export const LF_TEXTURE_KEYS = Object.freeze({
  radialFan: 'gpu-texture/lf-radial-fan/pattern',
  clouds: 'gpu-texture/lf-clouds/density',
  blinds: 'gpu-texture/lf-blinds/pattern',
  orthogonalGrid: 'gpu-texture/lf-orthogonal-grid/pattern',
  iesPedestal: 'lf/ies-pedestal',
  cookieVignette: 'lf/cookie-vignette',
  cubeLantern: 'gpu-texture/lf-cube-lantern/cube',
  curveLut: 'gpu-texture/lf-curve-lut/lut',
  noise3d: 'gpu-texture/lf-noise-3d/volume',
} as const);

export const LF_TEXTURE_REFS = Object.freeze({
  radialFan: lfAssetGuid(LF_PACKAGE_IDS.textures, LF_TEXTURE_KEYS.radialFan),
  clouds: lfAssetGuid(LF_PACKAGE_IDS.textures, LF_TEXTURE_KEYS.clouds),
  blinds: lfAssetGuid(LF_PACKAGE_IDS.textures, LF_TEXTURE_KEYS.blinds),
  orthogonalGrid: lfAssetGuid(LF_PACKAGE_IDS.textures, LF_TEXTURE_KEYS.orthogonalGrid),
  iesPedestal: lfAssetGuid(LF_PACKAGE_IDS.textures, LF_TEXTURE_KEYS.iesPedestal),
  cookieVignette: lfAssetGuid(LF_PACKAGE_IDS.textures, LF_TEXTURE_KEYS.cookieVignette),
  cubeLantern: lfAssetGuid(LF_PACKAGE_IDS.textures, LF_TEXTURE_KEYS.cubeLantern),
  curveLut: lfAssetGuid(LF_PACKAGE_IDS.textures, LF_TEXTURE_KEYS.curveLut),
  noise3d: lfAssetGuid(LF_PACKAGE_IDS.textures, LF_TEXTURE_KEYS.noise3d),
});
