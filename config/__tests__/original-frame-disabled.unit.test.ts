import { afterAll, expect, it, vi } from 'vitest';
import { DAWN_CAPTURE_CASE } from '../original-frame-capture';

vi.stubEnv('FORGEAX_DAWN_CAPTURE_TEST', DAWN_CAPTURE_CASE);
await import('../vitest.setup-original-frame');
const originalRuntime =
  await vi.importActual<typeof import('@forgeax/engine-runtime')>('@forgeax/engine-runtime');
const runtime = await import('@forgeax/engine-runtime');
const originalReady = await vi.importActual<
  typeof import('../../scripts/test/ready-render-frame.mjs')
>('../../scripts/test/ready-render-frame.mjs');
const ready = await import('../../scripts/test/ready-render-frame.mjs');
afterAll(() => vi.unstubAllEnvs());

it('keeps the original public functions for every unselected test file', () => {
  expect(runtime.createKernelCompatRenderer).toBe(originalRuntime.createKernelCompatRenderer);
  expect(ready.drawReadyFrame).toBe(originalReady.drawReadyFrame);
});
