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
  materials: definePackageId('019fc100-2100-7000-8000-000000000000'),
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

// ---------------------------------------------------------------------------
// Light Function Materials (owned by assets/lf-materials.pack.ts)
// 10 unique daily showcase slots + 10 unique over-slot eviction stress MICs
// ---------------------------------------------------------------------------

export const LF_STRESS_LIGHT_COUNT = 10;

export const LF_MATERIAL_KEYS = Object.freeze({
  moonClouds: 'material/lf-moon-clouds',
  radialFan: 'material/lf-radial-fan',
  videoWall: 'material/lf-video-wall',
  sanhuLogo: 'material/lf-sanhu-logo',
  cubeLantern: 'material/lf-cube-lantern',
  rectBlinds: 'material/lf-rect-blinds',
  rt2dRipple: 'material/lf-rt2d-ripple',
  volumeNoise3d: 'material/lf-volume-noise-3d',
  corridorFlickerRoot: 'material/lf-corridor-flicker-root',
  corridorFlickerMic: 'material/lf-corridor-flicker-mic',
  orthogonalGrid: 'material/lf-orthogonal-grid',
  stressRoot: 'material/lf-stress-root',
  stressMics: Array.from(
    { length: LF_STRESS_LIGHT_COUNT },
    (_, i) => `material/lf-stress-mic-${i}` as const,
  ),
} as const);

export const LF_MATERIAL_REFS = Object.freeze({
  moonClouds: lfAssetGuid(LF_PACKAGE_IDS.materials, LF_MATERIAL_KEYS.moonClouds),
  radialFan: lfAssetGuid(LF_PACKAGE_IDS.materials, LF_MATERIAL_KEYS.radialFan),
  videoWall: lfAssetGuid(LF_PACKAGE_IDS.materials, LF_MATERIAL_KEYS.videoWall),
  sanhuLogo: lfAssetGuid(LF_PACKAGE_IDS.materials, LF_MATERIAL_KEYS.sanhuLogo),
  cubeLantern: lfAssetGuid(LF_PACKAGE_IDS.materials, LF_MATERIAL_KEYS.cubeLantern),
  rectBlinds: lfAssetGuid(LF_PACKAGE_IDS.materials, LF_MATERIAL_KEYS.rectBlinds),
  rt2dRipple: lfAssetGuid(LF_PACKAGE_IDS.materials, LF_MATERIAL_KEYS.rt2dRipple),
  volumeNoise3d: lfAssetGuid(LF_PACKAGE_IDS.materials, LF_MATERIAL_KEYS.volumeNoise3d),
  corridorFlickerRoot: lfAssetGuid(LF_PACKAGE_IDS.materials, LF_MATERIAL_KEYS.corridorFlickerRoot),
  corridorFlickerMic: lfAssetGuid(LF_PACKAGE_IDS.materials, LF_MATERIAL_KEYS.corridorFlickerMic),
  orthogonalGrid: lfAssetGuid(LF_PACKAGE_IDS.materials, LF_MATERIAL_KEYS.orthogonalGrid),
  stressRoot: lfAssetGuid(LF_PACKAGE_IDS.materials, LF_MATERIAL_KEYS.stressRoot),
  stressMics: LF_MATERIAL_KEYS.stressMics.map((key) => lfAssetGuid(LF_PACKAGE_IDS.materials, key)),
});
