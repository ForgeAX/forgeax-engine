import { WebGPURenderer } from '@forgeax/engine/three';
import { it } from 'vitest';
import { verifyShaderPass } from './shader-pass.fixture';

it('verifyShaderPass on browser', { timeout: 120000 }, async () => {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 64;
  document.body.append(canvas);
  const renderer = new WebGPURenderer({ canvas });
  try {
    await verifyShaderPass(renderer);
  } finally {
    await renderer.dispose();
    canvas.remove();
  }
});
