import { describe, expect, it } from 'vitest';
import { rhi } from '../index';
import { probeR32FloatCapability } from '../internal/r32float-capability';

describe('Dawn r32float format profile', () => {
  it('leaves validation from later device calls with the caller while the probe is pending', async () => {
    const adapter = await navigator.gpu.requestAdapter();
    if (!adapter) throw new Error('Dawn adapter required');
    const device = await adapter.requestDevice();
    try {
      device.pushErrorScope('validation');
      const probe = probeR32FloatCapability(device, 1);
      const invalid = device.createBuffer({ label: 'caller-buffer', size: 16, usage: 0 });
      const result = await probe;
      const outside = await device.popErrorScope();
      invalid.destroy();
      expect(result.ok).toBe(true);
      expect(outside?.message).toContain('caller-buffer');
    } finally {
      device.destroy();
    }
  });

  it('executes the independent full chain through completion and readback', async () => {
    const adapterResult = await rhi.requestAdapter();
    expect(adapterResult.ok).toBe(true);
    if (!adapterResult.ok) return;
    const deviceResult = await adapterResult.value.requestDevice();
    expect(deviceResult.ok).toBe(true);
    if (!deviceResult.ok) return;

    const receiptResult = await deviceResult.value.probeTextureFormatCapability();
    expect(receiptResult.ok).toBe(true);
    if (!receiptResult.ok) return;
    expect(receiptResult.value.profile).toBe('r32float-mip-sampled-storage');
    expect(receiptResult.value.verdict).toBe('admitted');
    expect(receiptResult.value.evidence).toBe('real');
    expect(receiptResult.value.stages.map((stage) => stage.stage)).toEqual([
      'texture-create',
      'mip-view',
      'sampled-storage-bind-group',
      'pipeline-bind',
      'finish',
      'submit',
      'completion',
      'readback',
    ]);
    expect(receiptResult.value.readback?.values.length).toBeGreaterThan(0);
  });
});
