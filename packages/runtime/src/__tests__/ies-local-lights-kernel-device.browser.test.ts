import { expect, it } from 'vitest';
import { createKernelCompatRenderer } from '../createKernelCompatRenderer';
import { IES_TEST_SIZE, verifyLocalIes } from './ies-local-lights.fixture';
import { renderValue } from './standard-gbuffer-replay.fixture';

it.each([
  'point',
  'rect',
] as const)('shapes a %s light with an IES profile on a kernel-owned device', {
  timeout: 180_000,
  retry: 0,
}, async (kind) => {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = IES_TEST_SIZE;
  document.body.append(canvas);
  const host = renderValue(await createKernelCompatRenderer(canvas));
  try {
    const samples = await verifyLocalIes(host.renderer, kind, 'forward');
    expect(samples.length).toBeGreaterThan(6);
  } finally {
    renderValue(await host.renderer.dispose());
    canvas.remove();
  }
});
