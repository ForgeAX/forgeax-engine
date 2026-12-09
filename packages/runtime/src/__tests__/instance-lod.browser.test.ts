import { it } from 'vitest';
import { constructRuntimeRendererHost } from '../internal-renderer-host-shim';
import { INSTANCE_LOD_SIZE, verifyInstanceLod } from './instance-lod.fixture';
import { value } from './lod-transition.fixture';

it.each([
  { renderPath: 'forward' as const, scenario: 'straddle' as const },
  { renderPath: 'deferred' as const, scenario: 'straddle' as const },
  { renderPath: 'deferred' as const, scenario: 'large-near' as const },
])('selects each Instances row its own LOD ($scenario) with browser WebGPU ($renderPath)', {
  timeout: 180_000,
}, async (options) => {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = INSTANCE_LOD_SIZE;
  document.body.append(canvas);
  const host = value(await constructRuntimeRendererHost(canvas));
  try {
    await verifyInstanceLod(host, options);
  } finally {
    host.renderer.dispose();
    canvas.remove();
  }
});
