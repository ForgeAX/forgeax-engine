import { AssetGuid, PackageId } from '@forgeax/engine/pack/guid';
const parsed = PackageId.parse('019fb265-1819-7000-8000-00000000c109');
if (!parsed.ok) throw parsed.error;
export const showcasePackage = parsed.value;
export const showcaseGuid = (key: string) =>
  AssetGuid.format(AssetGuid.derive(showcasePackage, key));

/** Scene facts shared by the Pack, the page and its verifier. */
export const CHARACTER = { radius: 0.3, halfHeight: 0.5, centreY: 0.8 } as const;
export const WALK = { centre: [0, 0.4] as const, radius: 1.15, speed: 1.4, dashSpeed: 10 } as const;
