// Dual-quaternion skinning through the public Renderer on Dawn: the twisted
// middle of a two-joint cylinder keeps its radius where linear blending
// collapses, matching the CPU skinning path pixel for pixel within two pixels.

import { it } from 'vitest';
import { createKernelCompatRenderer } from '../createKernelCompatRenderer';
import { offscreenCanvas } from './hdr-evidence.fixture';
import { TWIST_SIZE, verifyTwistSkinning } from './skin-dual-quaternion.fixture';

it('draws dual-quaternion and linear twist silhouettes that match CPU skinning', {
  timeout: 240_000,
}, async () => {
  const target = offscreenCanvas(TWIST_SIZE);
  const built = await createKernelCompatRenderer(target.canvas, {});
  if (!built.ok) throw new Error(JSON.stringify(built.error));
  const renderer = built.value.renderer;
  try {
    await verifyTwistSkinning(renderer);
  } finally {
    renderer.dispose();
    target.destroy();
  }
});
