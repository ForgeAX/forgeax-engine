import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { prepareShaderProgramCompiler } from '@forgeax/engine-shader-compiler/program';
import { expect, it } from 'vitest';
import { createKernelCompatRenderer } from '../createKernelCompatRenderer';
import { OIT_SIZE, verifyOit } from './oit.fixture';

// WebGL2 OIT proof (plan section 2.3): the shared accum/weight layout runs on
// the WebGL2 kernel and meets the same reference and order-independence gates as
// WebGPU and Dawn. Deferred is not admitted on WebGL2 (storage buffers and
// six color attachments), independently of transparency.
it.each([
  { renderPath: 'forward', msaa: false },
  { renderPath: 'forward', msaa: true },
] as const)('weighted blended OIT on WebGL2 $renderPath msaa=$msaa', {
  timeout: 240_000,
}, async (options) => {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = OIT_SIZE;
  document.body.append(canvas);
  const constructed = await createKernelCompatRenderer(canvas, {
    renderPlugins: [standard3dBrowserPlugin()],
    renderBackend: 'webgl2',
    bundler: { shaderManifestUrl: '/shaders/manifest.json', prepareShaderProgramCompiler },
  });
  if (!constructed.ok) {
    canvas.remove();
    throw new Error(JSON.stringify(constructed.error));
  }
  const { renderer } = constructed.value;
  try {
    const initialized = await constructed.value.initialization;
    if (!initialized.ok) throw initialized.error;
    expect(renderer.inspect().capabilities.backendKind).toBe('wgpu-webgl2');
    const evidence = await verifyOit(renderer, options);
    expect(evidence.oitOrderDelta).toBeLessThanOrEqual(0.01);
    expect(evidence.sortedOrderDelta).toBeGreaterThan(0.1);
  } finally {
    await renderer.dispose();
    canvas.remove();
  }
});
