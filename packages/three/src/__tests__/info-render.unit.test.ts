import { describe, expect, it } from 'vitest';
import { WebGPURenderer } from '../renderer';

class TestableWebGPURenderer extends WebGPURenderer {
  mockCounts: { readonly calls: number; readonly triangles: number } | undefined;

  protected override directRenderCounts() {
    return this.mockCounts;
  }

  invokeRecordRenderCallInfo(): void {
    this.recordRenderCallInfo();
  }
}

describe('WebGPURenderer.info.render contract (Three.js Info.js)', () => {
  it('keeps info.render.calls monotonic across autoReset frames and reports per-frame drawCalls/triangles', () => {
    const canvas = { width: 320, height: 180, style: {} } as unknown as HTMLCanvasElement;
    const renderer = new TestableWebGPURenderer({ canvas });
    renderer.mockCounts = { calls: 42, triangles: 12000 };

    renderer.invokeRecordRenderCallInfo();
    expect(renderer.info.render.calls).toBe(1);
    expect(renderer.info.render.frameCalls).toBe(1);
    expect(renderer.info.render.drawCalls).toBe(42);
    expect(renderer.info.render.triangles).toBe(12000);

    renderer.mockCounts = { calls: 37, triangles: 9500 };
    const prevCalls = renderer.info.render.calls;
    renderer.invokeRecordRenderCallInfo();
    expect(renderer.info.render.calls).toBe(prevCalls + 1);
    expect(renderer.info.render.frameCalls).toBe(1);
    expect(renderer.info.render.drawCalls).toBe(37);
    expect(renderer.info.render.triangles).toBe(9500);

    // Explicit reset clears per-frame counters only, preserving monotonic lifetime `calls`.
    renderer.info.reset();
    expect(renderer.info.render.calls).toBe(2);
    expect(renderer.info.render.frameCalls).toBe(0);
    expect(renderer.info.render.drawCalls).toBe(0);
    expect(renderer.info.render.triangles).toBe(0);
  });
});
