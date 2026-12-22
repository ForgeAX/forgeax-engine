import { isDirectionalShadowCaster } from './math.js';
import type { KernelStandardLightInput } from './types.js';

/**
 * Keep scene slots intact for shadows, channels, profiles and projected textures.
 * The first shadow-casting sun leads the directional list. Otherwise preserve the
 * first directional as primary. No local budget applies to a directional.
 */
export function partitionForwardLightRows(
  lights: readonly KernelStandardLightInput[],
  directions: Uint32Array,
  locals: Uint32Array,
  localLimit: number,
): number {
  let dir = 0;
  let local = 0;
  let hasPrimary = false;
  for (let row = 0; row < lights.length; row++) {
    const light = lights[row] as KernelStandardLightInput;
    if (light.kind === 'directional') {
      if (!hasPrimary && isDirectionalShadowCaster(light)) {
        // A direct uniform table can fill before the primary appears.
        hasPrimary = true;
        if (dir > 0) directions.copyWithin(1, 0, dir);
        directions[0] = row;
      } else if (dir < directions.length) {
        directions[dir] = row;
      }
      dir++;
    } else if (local < localLimit) {
      locals[local++] = row;
    }
  }
  return dir;
}
