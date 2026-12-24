import { isDirectionalShadowCaster } from './math.js';
import type { KernelStandardLightInput } from './types.js';

/** A culled count alone cannot prove which scene row contains the primary light. */
export function hasOnlyPrimaryDirectional(
  lights: readonly KernelStandardLightInput[] | undefined,
): boolean {
  return lights?.length === 1 && lights[0]?.kind === 'directional';
}

/**
 * Only the selected sun's private direct-light row is writable here. Negative
 * red requests evaluation at the shaded position. Zero is valid extinction.
 */
export function applyGroundSunIlluminance(
  rows: Float32Array,
  rgb: number,
  atmosphere: Float32Array,
  offset = 0,
): void {
  const red = atmosphere[offset + 25] ?? -1;
  if (red < 0) return;
  rows[rgb] = (rows[rgb] ?? 0) * red;
  rows[rgb + 1] = (rows[rgb + 1] ?? 0) * (atmosphere[offset + 26] ?? 0);
  rows[rgb + 2] = (rows[rgb + 2] ?? 0) * (atmosphere[offset + 27] ?? 0);
}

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
