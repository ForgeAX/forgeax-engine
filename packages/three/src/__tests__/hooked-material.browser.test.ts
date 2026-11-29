import { WebGPURenderer } from '@forgeax/engine/three';
import { it } from 'vitest';
import { verifyHookedMaterial } from './hooked-material.fixture';

it('verifyHookedMaterial on browser', { timeout: 120000 }, async () => {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 64;
  document.body.append(canvas);
  const renderer = new WebGPURenderer({ canvas });
  try {
    await verifyHookedMaterial(renderer);
  } finally {
    await renderer.dispose();
    canvas.remove();
  }
});
