import { AssetGuid, definePack, definePackageId } from '@forgeax/engine/pack/source';
import { ok } from '@forgeax/engine/types';
import { APRON_FEATURES, SLAB } from './threshold-parts.ts';
import { apronFields, bake, cacheFields, wetApron } from './threshold-surfaces.ts';

// The wet slab in front of the door, textured once over its own area so the puddles lie
// on the way out of the door and moss and frost follow the wall and the open edge.
export const THRESHOLD_APRON_PACKAGE = definePackageId('019fb7ce-4900-7000-8000-000000000000');
export const apronTexture = (map: 'albedo' | 'normal' | 'orm') =>
  AssetGuid.format(AssetGuid.derive(THRESHOLD_APRON_PACKAGE, `texture/apron/${map}`));

const SIZE = 2048;

export default definePack({
  schemaVersion: '2.0.0',
  packageId: THRESHOLD_APRON_PACKAGE,
  name: 'Highlands / Threshold apron',
  build: () => {
    const slow = cacheFields(apronFields(), { x0: SLAB.heroX, x1: 0, y0: SLAB.heroZ0, y1: SLAB.heroZ1 }, 384);
    return ok(
      bake(
        'apron',
        SIZE,
        SIZE,
        (u, v) => {
          const z = SLAB.heroZ0 + u * (SLAB.heroZ1 - SLAB.heroZ0);
          const x = SLAB.heroX - v * SLAB.heroX;
          return wetApron(x, z, APRON_FEATURES, 0, slow);
        },
        2.5,
      ),
    );
  },
});
