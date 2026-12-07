import { expect, it } from 'vitest';
import { createTsrKernelFeature } from '../pipeline/features/tsr-feature';

type Assets = Parameters<typeof createTsrKernelFeature>[0];

// Every TSR stage source is a complete module. A helper that reads a binding its stage never
// declares fails here, not in a frame. The sources are private to the feature, so the test
// takes them from the programs the feature registers.
it('compiles every TSR WGSL source as a standalone module', async () => {
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('TSR source compilation requires a Dawn adapter');
  const device = await adapter.requestDevice();
  const sources: { label: string; code: string }[] = [];
  let nextHandle = 1;
  const assets = new Proxy(
    {},
    {
      get: (_target, method) => (desc?: { code?: string; label?: string }) => {
        if (method === 'registerShaderProgram' && typeof desc?.code === 'string')
          sources.push({ label: desc.label ?? `program-${sources.length}`, code: desc.code });
        return { ok: true, value: nextHandle++ };
      },
    },
  ) as unknown as Assets;
  const feature = createTsrKernelFeature(assets);
  expect(feature.ok).toBe(true);
  expect(sources.map((source) => source.label)).toEqual([
    'kernel.tsr.dilate',
    'kernel.tsr.reconstruct',
    'kernel.tsr.snapshot',
    'kernel.tsr.response',
    'kernel.tsr.opaque',
  ]);
  const failures: string[] = [];
  for (const { label, code } of sources) {
    const info = await device.createShaderModule({ label, code }).getCompilationInfo();
    for (const message of info.messages)
      if (message.type === 'error')
        failures.push(`${label}:${message.lineNum}: ${message.message}`);
  }
  expect(failures).toEqual([]);
});
