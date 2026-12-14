// CPU viewport pick shared by the local and Worker renderer hosts.

import type { KernelCompatViewportHitPicker } from '@forgeax/engine-runtime';
import { pickDisplay, pickTriangleDisplay } from '@forgeax/engine-runtime/picking';

/** Exact triangle hit first; bounds decide only when the triangle query cannot. */
export const pickViewportHitEntity: KernelCompatViewportHitPicker = (world, request, mapping) => {
  const tri = pickTriangleDisplay(
    world,
    request.x,
    request.y,
    mapping,
    request.width,
    request.height,
  );
  if (tri.status === 'hit') return tri.hit.entity;
  if (tri.status === 'miss') return null;
  const bounds = pickDisplay(world, request.x, request.y, mapping, request.width, request.height);
  return bounds?.entity ?? null;
};
