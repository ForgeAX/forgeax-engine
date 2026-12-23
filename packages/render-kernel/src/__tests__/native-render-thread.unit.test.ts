import { expect, it } from 'vitest';
import { createNativeRenderKernel, isNativeRenderKernelAvailable } from '../desktop/index.js';
import { TEXTURE_FORMAT_RGBA8_UNORM } from '../dynamic-texture.js';

it.skipIf(!isNativeRenderKernelAvailable())(
  'reports host timing for completed offscreen submissions',
  () => {
    const kernel = createNativeRenderKernel().unwrap();
    try {
      const phases = [
        'SyncGpu',
        'Encode',
        'VelloUi',
        'Acquire',
        'HalEncode',
        'Submit',
        'Present',
        'GpuWait',
      ] as const;
      let previous = kernel.getThreadStats().unwrap();
      let receiptUs = 0;
      for (let id = 1; id <= 4; id++) {
        const rec = kernel.beginFrame(id, 16, 16).unwrap();
        const color = rec.acquireTempTexture(TEXTURE_FORMAT_RGBA8_UNORM, 16, 16, 1, 1, 1, 0x11);
        rec.beginRenderPass({
          labelId: 1,
          colorAttachments: [{ texture: color, clearColor: [0, 1, 0, 1] }],
        });
        rec.endRenderPass();
        const receipt = kernel.submitFrame(rec).unwrap();
        expect(receipt.executedPasses).toBe(1);
        receiptUs += receipt.encodeSubmitUs;
        const stats = kernel.getThreadStats().unwrap();
        expect(stats.completedFrames).toBe(id);
        expect(stats.lastEncodeSubmitUs).toBe(receipt.encodeSubmitUs);
        expect(stats.totalEncodeSubmitUs).toBeCloseTo(receiptUs);
        for (const phase of phases) {
          const total = `total${phase}Us` as const;
          const last = `last${phase}Us` as const;
          if (id === 1) expect(previous[total]).toBe(0);
          expect(stats[last]).toBeGreaterThanOrEqual(0);
          expect(stats[total]).toBeCloseTo(Number(previous[total]) + Number(stats[last]));
        }
        previous = stats;
        expect(stats.totalPresentUs).toBe(0);
        expect(stats.gpuInFlightCount).toBeGreaterThan(0);
        expect(stats.gpuInFlightCount).toBeLessThanOrEqual(2);
      }
      kernel.flush().unwrap();
      const end = kernel.getThreadStats().unwrap();
      const output = kernel.readbackPoolTexture(1).unwrap();
      expect(Array.from(output.pixels.subarray(0, 4))).toEqual([0, 255, 0, 255]);
      expect(end.inFlightFrames).toBe(0);
      expect(end.totalSubmitUs).toBeGreaterThan(0);
    } finally {
      kernel.dispose();
    }
  },
);
