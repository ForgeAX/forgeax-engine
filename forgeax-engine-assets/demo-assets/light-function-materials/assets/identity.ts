import { AssetGuid } from '@forgeax/engine/pack/guid';
import { definePackageId, type PackageId } from '@forgeax/engine/pack/source';
import type { AssetGuid as AssetGuidType } from '@forgeax/engine/types';

export function lfMaterialGuidText(value: AssetGuidType): string {
  return AssetGuid.format(value);
}

export function lfMaterialAssetGuid(packageId: PackageId, sourceKey: string): AssetGuidType {
  return AssetGuid.derive(packageId, sourceKey);
}

/**
 * Stable deterministic PackageId for the standalone Light Function material library.
 * Preserves the exact GUID lineage previously owned by `@forgeax-assets/light-function`.
 */
export const LF_MATERIAL_PACKAGE_ID = definePackageId('019fc100-2100-7000-8000-000000000000');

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
  moonClouds: lfMaterialAssetGuid(LF_MATERIAL_PACKAGE_ID, LF_MATERIAL_KEYS.moonClouds),
  radialFan: lfMaterialAssetGuid(LF_MATERIAL_PACKAGE_ID, LF_MATERIAL_KEYS.radialFan),
  videoWall: lfMaterialAssetGuid(LF_MATERIAL_PACKAGE_ID, LF_MATERIAL_KEYS.videoWall),
  sanhuLogo: lfMaterialAssetGuid(LF_MATERIAL_PACKAGE_ID, LF_MATERIAL_KEYS.sanhuLogo),
  cubeLantern: lfMaterialAssetGuid(LF_MATERIAL_PACKAGE_ID, LF_MATERIAL_KEYS.cubeLantern),
  rectBlinds: lfMaterialAssetGuid(LF_MATERIAL_PACKAGE_ID, LF_MATERIAL_KEYS.rectBlinds),
  rt2dRipple: lfMaterialAssetGuid(LF_MATERIAL_PACKAGE_ID, LF_MATERIAL_KEYS.rt2dRipple),
  volumeNoise3d: lfMaterialAssetGuid(LF_MATERIAL_PACKAGE_ID, LF_MATERIAL_KEYS.volumeNoise3d),
  corridorFlickerRoot: lfMaterialAssetGuid(
    LF_MATERIAL_PACKAGE_ID,
    LF_MATERIAL_KEYS.corridorFlickerRoot,
  ),
  corridorFlickerMic: lfMaterialAssetGuid(
    LF_MATERIAL_PACKAGE_ID,
    LF_MATERIAL_KEYS.corridorFlickerMic,
  ),
  orthogonalGrid: lfMaterialAssetGuid(LF_MATERIAL_PACKAGE_ID, LF_MATERIAL_KEYS.orthogonalGrid),
  stressRoot: lfMaterialAssetGuid(LF_MATERIAL_PACKAGE_ID, LF_MATERIAL_KEYS.stressRoot),
  stressMics: LF_MATERIAL_KEYS.stressMics.map((key) =>
    lfMaterialAssetGuid(LF_MATERIAL_PACKAGE_ID, key),
  ),
});
