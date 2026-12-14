import { describe, expect, it } from 'vitest';
import { decodeTape } from '../protocol/codec';
import { validateTape } from '../protocol/validation';
import { instrumentGpuDevice } from '../recorder';
import { assembleTape } from '../recorder/assemble';
import { requestRealGpuDevice } from './helpers/real-gpu-device';
import { recordedFrame } from './recorded-frame.fixture';

describe('timestamp query capture ownership', () => {
  it.each([
    'render',
    'compute',
    'empty-compute',
  ] as const)('retains a pre-capture QuerySet for %s passes', async (kind) => {
    const device = await requestRealGpuDevice({ requiredFeatures: ['timestamp-query'] });
    const recorded = instrumentGpuDevice(device);
    const querySet = device.createQuerySet({ type: 'timestamp', count: 2 });
    const target = device.createTexture({
      size: { width: 4, height: 4 },
      format: 'rgba8unorm',
      usage: 0x10,
    });
    const view = target.createView({});
    try {
      recorded.arm(1);
      const encoder = device.createCommandEncoder();
      const timestampWrites = { querySet, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 };
      if (kind === 'render')
        encoder
          .beginRenderPass({
            colorAttachments: [{ view, loadOp: 'clear', storeOp: 'store' }],
            timestampWrites,
          })
          .end();
      else encoder.beginComputePass({ timestampWrites }).end();
      device.queue.submit([encoder.finish()]);
      await device.queue.onSubmittedWorkDone();
      recorded.onFrameEnd();
      const tape = recordedFrame(recorded);
      if (tape === undefined || !('events' in tape)) throw new Error('Missing captured tape');
      const pass = tape.events.find(
        (event) => event.kind === 'beginRenderPass' || event.kind === 'beginComputePass',
      );
      expect(pass).toHaveProperty('timestampQuerySetHandleId');
      if (pass?.kind !== 'beginRenderPass' && pass?.kind !== 'beginComputePass')
        throw new Error('Missing pass');
      expect(pass.desc?.timestampWrites).toEqual({
        beginningOfPassWriteIndex: 0,
        endOfPassWriteIndex: 1,
      });
      const encoded = assembleTape(recorded).unwrap().bytes;
      const decoded = decodeTape(encoded).unwrap();
      expect(decoded.bootstrap.some((row) => row.kind === 'query-set')).toBe(true);
      expect(validateTape(decoded).ok).toBe(true);
    } finally {
      querySet.destroy();
      target.destroy();
      device.destroy();
    }
  });
});
