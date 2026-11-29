import { WebGPURenderer } from '@forgeax/engine/three';
import { it } from 'vitest';
import { verifyShaderMaterial } from './shader-material.fixture';

it('verifyShaderMaterial on browser', { timeout: 120000 }, async () => {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 64;
  document.body.append(canvas);
  const renderer = new WebGPURenderer({ canvas });
  try {
    await verifyShaderMaterial(renderer);
  } finally {
    await renderer.dispose();
    canvas.remove();
  }
});
