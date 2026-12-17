import { AssetGuid, definePack, definePackageId } from '@forgeax/engine/pack/source';
import { ok } from '@forgeax/engine/types';
import { HERO, WALL_FEATURES } from './threshold-parts.ts';
import { bake, boardConcrete, cacheFields, wallFields } from './threshold-surfaces.ts';

// The wall around the door has its own texture: a square of the face, one texel per
// 3.8 mm, so the stencil, the stains under each fixing and the lichen are where they
// belong instead of wherever a tile repeats. Its own Pack: the bake takes seconds.
export const THRESHOLD_WALL_PACKAGE = definePackageId('019fb7ce-4800-7000-8000-000000000000');
export const wallTexture = (map: 'albedo' | 'normal' | 'orm') =>
  AssetGuid.format(AssetGuid.derive(THRESHOLD_WALL_PACKAGE, `texture/wall/${map}`));

// Round 41: 3072 x 2048 over 9.45 x 6.65 m, 3.1 mm a texel (was 2048 square over 9.45 m,
// 4.6 mm): right of the door the face is drawn at about 290 px a metre, so the old map was
// magnified and its lichen and joints read blurred. A 4096 square went over the engine's
// draw publication transfer budget (engine-designs/OPEN.md).
const WIDTH = 3072;
const HEIGHT = 2048;

export default definePack({
  schemaVersion: '2.0.0',
  packageId: THRESHOLD_WALL_PACKAGE,
  name: 'Highlands / Threshold wall',
  build: () => {
    const slow = cacheFields(wallFields(), { x0: HERO.z0, x1: HERO.z0 + HERO.size, y0: HERO.y1 - HERO.height, y1: HERO.y1 }, 320);
    return ok(bake('wall', WIDTH, HEIGHT, (u, v) => boardConcrete(HERO.z0 + u * HERO.size, HERO.y1 - v * HERO.height, WALL_FEATURES, 0, slow), 2));
  },
});
