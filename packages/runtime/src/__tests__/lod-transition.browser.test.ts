import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { it } from 'vitest';
import { createKernelCompatRenderer } from '../createKernelCompatRenderer';
import { LOD_SIZE, value, verifyLodTransition } from './lod-transition.fixture';

it.each([
  { renderPath: 'forward' as const, masked: false, taa: false },
  { renderPath: 'deferred' as const, masked: true, taa: false },
  { renderPath: 'forward' as const, masked: true, taa: true },
])('renders adjacent LOD coverage with browser WebGPU ($renderPath, TAA=$taa, mask=$masked)', {
  timeout: 180_000,
}, async (options) => {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = LOD_SIZE;
  document.body.append(canvas);
  const host = value(
    await createKernelCompatRenderer(canvas, { renderPlugins: [standard3dBrowserPlugin()] }),
  );
  try {
    await verifyLodTransition(host as never, {
      ...options,
      heldFrames: import.meta.env.FORGEAX_BROWSER_CI_LIGHTWEIGHT === '1' ? 8 : 52,
    });
  } finally {
    host.renderer.dispose();
    canvas.remove();
  }
});
