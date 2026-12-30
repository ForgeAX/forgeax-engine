import { createProfiler } from '@forgeax/engine-profiler';
import { describe, expect, it } from 'vitest';
import { createLocalRenderProfiler } from '../profile/local-render-profiler';

describe('createLocalRenderProfiler', () => {
  it('discovers render pass labels on warm frames and records nested render phases inside renderer.draw', async () => {
    const profiler = createProfiler({ enabled: true });
    profiler.registerPhaseCatalog('app', ['frame-total', 'renderer-draw']);
    const handle = createLocalRenderProfiler(profiler);
    expect(handle).toBeDefined();
    if (!handle) return;

    const device = {
      createCommandEncoder() {
        return {
          beginRenderPass(desc: { label?: string }) {
            return { label: desc.label, end() {} };
          },
          beginComputePass(desc: { label?: string }) {
            return { label: desc.label, end() {} };
          },
          finish() {
            return {};
          },
        };
      },
      queue: {
        writeBuffer() {},
        writeTexture() {},
        submit() {},
      },
    } as unknown as GPUDevice;

    const observer = handle.wrapDeviceObserver(undefined);
    await observer.deviceCreated(device);

    const renderer = handle.wrapRenderer({
      draw() {
        const enc = device.createCommandEncoder();
        const rp = enc.beginRenderPass({ label: 'standard-gbuffer' } as GPURenderPassDescriptor);
        rp.end();
        const cp = enc.beginComputePass({ label: 'cloud-layer-trace' });
        cp.end();
        device.queue.writeBuffer({} as GPUBuffer, 0, new Uint8Array(4));
        const cmd = enc.finish();
        device.queue.submit([cmd]);
        return { ok: true, value: undefined };
      },
      dispose() {},
    } as never);

    // Warm discovery frame (outside active capture) populates known pass labels.
    renderer.draw({} as never);

    const started = profiler.startCapture({ frameLimit: 1, eventLimit: 256, detail: 'nested' });
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    const session = started.value;
    expect(session.beginFrame().ok).toBe(true);
    expect(session.beginPhase('app', 'frame-total').ok).toBe(true);
    expect(session.beginPhase('app', 'renderer-draw').ok).toBe(true);
    renderer.draw({} as never);
    expect(session.endPhase().ok).toBe(true);
    expect(session.endPhase().ok).toBe(true);
    expect(session.endFrame().ok).toBe(true);

    const finished = session.finish();
    expect(finished.ok).toBe(true);
    if (!finished.ok) return;
    expect(finished.value.completeness.status).toBe('complete');

    const phases = finished.value.records
      .filter((r) => r.kind === 'phase')
      .map((r) => `${r.source}:${r.phase}`);
    expect(phases).toContain('render:record');
    expect(phases).toContain('render:record/graph-execute/pass/standard-gbuffer');
    expect(phases).toContain('render:record/graph-execute/pass/cloud-layer-trace');
    expect(phases).toContain('render:record/uploads');
    expect(phases).toContain('render:submission/finish');
    expect(phases).toContain('render:submission/submit');
  });

  it('drains unclosed pass phases if draw throws mid-pass', async () => {
    const profiler = createProfiler({ enabled: true });
    profiler.registerPhaseCatalog('app', ['renderer-draw']);
    const handle = createLocalRenderProfiler(profiler);
    if (!handle) throw new Error('expected handle');

    const device = {
      createCommandEncoder() {
        return {
          beginRenderPass() {
            return { end() {} };
          },
          finish() {
            return {};
          },
        };
      },
      queue: { submit() {} },
    } as unknown as GPUDevice;

    await handle.wrapDeviceObserver(undefined).deviceCreated(device);
    const renderer = handle.wrapRenderer({
      draw() {
        const enc = device.createCommandEncoder();
        enc.beginRenderPass({ label: 'boom-pass' } as GPURenderPassDescriptor);
        throw new Error('pass boom');
      },
      dispose() {},
    } as never);

    const started = profiler.startCapture({ frameLimit: 1, eventLimit: 64, detail: 'nested' });
    if (!started.ok) throw new Error('start failed');
    const session = started.value;
    session.beginFrame();
    session.beginPhase('app', 'renderer-draw');
    expect(() => renderer.draw({} as never)).toThrow(/pass boom/);
    expect(session.endPhase().ok).toBe(true);
    expect(session.endFrame().ok).toBe(true);
    const done = session.finish();
    expect(done.ok).toBe(true);
  });
});
