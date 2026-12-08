import { it } from 'vitest';
import { verifyRendererAlphaMode, verifyWebGLRenderer } from './webgl-renderer.fixture';

function surface() {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 128;
  return {
    shared: { canvas },
    alphaMode: () => canvas.getContext('webgpu')?.getConfiguration()?.alphaMode,
  };
}

it('verifyWebGLRenderer on browser', { timeout: 120000 }, async () => {
  const s = surface();
  await verifyWebGLRenderer(s.shared, s.alphaMode);
});

it.each([true, false])('verifyRendererAlphaMode alpha=%s on browser', {
  timeout: 120000,
}, async (alpha) => {
  const s = surface();
  await verifyRendererAlphaMode(s.shared, alpha, s.alphaMode);
});
