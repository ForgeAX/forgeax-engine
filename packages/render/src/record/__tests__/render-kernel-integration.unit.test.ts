import { describe, expect, it } from 'vitest';
import { createRenderKernelBridge } from '../render-kernel-bridge';

describe('RenderKernelBridge Rust WASM integration', () => {
  it('initializes Rust WASM hot path and tracks sort and cull counters cleanly', async () => {
    const bridge = createRenderKernelBridge('wasm', 64);
    try {
      expect(bridge.requestedMode).toBe('wasm');
      expect(await bridge.ready()).toBe(true);
      expect(bridge.activeMode).toBe('wasm');
      expect(bridge.wasmReady).toBe(true);

      const order = bridge.sortTransparentIndices(3, 0, 0, 0, (pos, layers, ties) => {
        pos.set([0, 0, 1, 0, 0, 5, 0, 0, 3]);
        layers.set([0, 0, 0]);
        ties.set([0, 1, 2]);
      });
      expect(Array.from(order)).toEqual([1, 2, 0]);

      const info = bridge.inspect();
      expect(info.sortCalls).toBe(1);
      expect(info.disposed).toBe(false);
    } finally {
      bridge.dispose();
    }
    expect(bridge.inspect().disposed).toBe(true);
  });

  it('produces exact batch world-AABB frustum culling bitmasks on Rust WASM', async () => {
    const bridge = createRenderKernelBridge('auto', 64);
    try {
      expect(await bridge.ready()).toBe(true);

      const planes = [
        new Float32Array([
          1, 0, 0, 10, -1, 0, 0, 10, 0, 1, 0, 10, 0, -1, 0, 10, 0, 0, 1, 10, 0, 0, -1, 10,
        ]),
      ];

      const fillAabbs = (dst: Float32Array): void => {
        for (let i = 0; i < 64; i++) {
          const x = i % 2 === 0 ? (i % 5) - 2 : 50 + i;
          const b = i * 6;
          dst[b] = x - 0.5;
          dst[b + 1] = -0.5;
          dst[b + 2] = -0.5;
          dst[b + 3] = x + 0.5;
          dst[b + 4] = 0.5;
          dst[b + 5] = 0.5;
        }
      };

      const wasmCull = bridge.cullWorldAabbs(64, planes, fillAabbs);
      expect(wasmCull.visibleCount).toBe(32);
      // Even indices are inside, odd indices are outside -> 0x55555555 per 32-item word.
      expect(wasmCull.bits[0]).toBe(0x5555_5555);
      expect(wasmCull.bits[1]).toBe(0x5555_5555);
      expect(bridge.inspect().batchCullCalls).toBe(1);
      expect(bridge.inspect().batchCullCandidates).toBe(64);
    } finally {
      bridge.dispose();
    }
  });
});
