import { Context } from '@forgeax/engine-plugin';
import type { KernelRenderHost } from '@forgeax/engine-render/kernel';
import { ok } from '@forgeax/engine-types';
import { describe, expect, it, vi } from 'vitest';
import {
  createKernelApp,
  KERNEL_RENDER_HOST_PLUGIN_ID,
  kernelRenderHostPlugin,
} from '../kernel-render-plugin';

function createStubHost() {
  const dispose = vi.fn();
  const bindOverlayLineSource = vi.fn(() => ok(undefined));
  const renderWorld = vi.fn(() => ok({ frameId: 1, submittedPasses: 1 }));
  const host = {
    dispose,
    bindOverlayLineSource,
    renderWorld,
  } as unknown as KernelRenderHost;
  return { host, dispose, bindOverlayLineSource, renderWorld };
}

describe('kernelRenderHostPlugin & createKernelApp', () => {
  it('mounts an owned host via createHost and disposes it on context teardown', async () => {
    const { host, dispose } = createStubHost();
    const ctx = new Context();
    const plugin = kernelRenderHostPlugin({ createHost: () => host });
    expect(plugin.name).toBe(KERNEL_RENDER_HOST_PLUGIN_ID);

    const fiber = await ctx.plugin(plugin);
    expect(ctx.kernelRenderHost).toBe(host);
    expect(dispose).not.toHaveBeenCalled();

    await fiber.dispose();
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(ctx.kernelRenderHost).toBeUndefined();
  });

  it('mounts a borrowed host without disposing it on teardown by default', async () => {
    const { host, dispose } = createStubHost();
    const ctx = new Context();
    const fiber = await ctx.plugin(kernelRenderHostPlugin({ host }));
    expect(ctx.kernelRenderHost).toBe(host);

    await fiber.dispose();
    expect(dispose).not.toHaveBeenCalled();
    expect(ctx.kernelRenderHost).toBeUndefined();
  });

  it('assembles a unified KernelApp with Cordis host, auto-bound DebugDrawSource, and deterministic step/dispose', async () => {
    const { host, dispose, bindOverlayLineSource, renderWorld } = createStubHost();
    const app = (
      await createKernelApp({
        host,
        width: 320,
        height: 180,
      })
    ).unwrap();

    expect(app.context.kernelRenderHost).toBe(host);
    expect(app.debugDraw).toBeDefined();
    expect(bindOverlayLineSource).toHaveBeenCalledTimes(1);
    expect(bindOverlayLineSource).toHaveBeenCalledWith(app.debugDraw);

    const seenDt: number[] = [];
    const r1 = app.step(0.016, { onUpdate: (dt) => seenDt.push(dt) });
    expect(r1.ok).toBe(true);
    expect(seenDt).toEqual([0.016]);
    expect(app.frameCount).toBe(1);
    expect(app.elapsedSeconds).toBeCloseTo(0.016, 6);
    expect(renderWorld).toHaveBeenCalledTimes(1);

    const r2 = app.render({ width: 160, height: 90 });
    expect(r2.ok).toBe(true);
    expect(app.frameCount).toBe(2);

    await app.dispose();
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(app.debugDraw?._destroyed).toBe(true);
  });
});
