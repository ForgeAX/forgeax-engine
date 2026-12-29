import { World } from '@forgeax/engine-ecs';
import { Camera, DirectionalLight, perspective, TONEMAP_ACES_FILMIC } from '@forgeax/engine-render';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { registerPropagateTransforms, Transform } from '@forgeax/engine-scene';
import { describe, expect, it, vi } from 'vitest';
import { createKernelCompatRenderer } from '../createKernelCompatRenderer';

function makeMinimalWorld(): World {
  const world = new World();
  registerPropagateTransforms(world);
  world.spawn(
    { component: Transform, data: { pos: [0, 0, 5] } },
    {
      component: Camera,
      data: {
        ...perspective({ fov: Math.PI / 4, aspect: 1 }),
        tonemap: TONEMAP_ACES_FILMIC,
      },
    },
  );
  world.spawn({
    component: DirectionalLight,
    data: { direction: [-0.4, -0.7, -0.5], color: [1, 1, 1], intensity: 1 },
  });
  world.update(1 / 60);
  return world;
}

describe('kernel compat renderer: UI paint sources and render target authoring', () => {
  it('uploads RGBA UI-only frames and rejects malformed sparse UI without publishing blank pixels', async () => {
    const paintCalls: Array<{ readonly width: number; readonly height: number }> = [];
    let emitBadSize = false;
    const created = await createKernelCompatRenderer(null, {
      renderPlugins: [standard3dBrowserPlugin()],
      width: 16,
      height: 16,
      ui: {
        kind: 'rgba',
        paint: (_timeMs, width, height) => {
          paintCalls.push({ width, height });
          if (emitBadSize) return new Uint8Array(8);
          return new Uint8Array(width * height * 4).fill(255);
        },
      },
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const { renderer, host } = created.value;
    const setUiSpy = vi.spyOn(host, 'setUiOverlayRgba');
    const errors: Array<Record<string, unknown>> = [];
    renderer.subscribe((ev) => {
      if (ev.kind === 'error') errors.push(ev as Record<string, unknown>);
    });

    try {
      // UI-only draw (sceneAdmission: () => 'ui-only' passes source: null).
      const uiOnlyRes = renderer.draw({ source: null, sampleTimeSeconds: 0.016 });
      expect(uiOnlyRes.ok).toBe(true);
      expect(paintCalls).toEqual([{ width: 16, height: 16 }]);
      expect(setUiSpy).toHaveBeenCalledTimes(1);

      // Extent mismatch rejects with a structured premultiplied RGBA8 error without crashing.
      emitBadSize = true;
      const mismatchRes = renderer.draw({ source: null, sampleTimeSeconds: 0.032 });
      expect(mismatchRes.ok).toBe(false);
      if (!mismatchRes.ok) {
        expect(mismatchRes.error.message).toContain(
          'UI paint must return tightly packed premultiplied sRGB RGBA8',
        );
      }
      expect(errors.length).toBe(1);
    } finally {
      await renderer.dispose();
    }

    // Neither a viewport-sized input image nor a blank placeholder is a rasterized frame.
    const sparseHost = (
      await createKernelCompatRenderer(null, {
        renderPlugins: [standard3dBrowserPlugin()],
        width: 16,
        height: 16,
        ui: {
          kind: 'sparse-strips',
          shaders: { strip: '', clear: '', blend: '', copy: '', filter: '' },
          paint: (_timeMs, width, height) => ({
            version: 1,
            width,
            height,
            layerWidth: width,
            layerHeight: height,
            layerPages: [1, 1],
            scratch: false,
            alphas: { width: 1, height: 1, data: new Uint8Array(4) },
            paints: { width: 1, height: 1, data: new Uint8Array(4) },
            gradients: { width: 1, height: 1, data: new Uint8Array(4) },
            filterData: { width: 1, height: 1, data: new Uint8Array(4) },
            images: [{ id: 1, width, height, data: new Uint8Array(width * height * 4) }],
            passes: [{ kind: 'clear', target: 0, instances: new Uint8Array(4) }],
          }),
        },
      })
    ).unwrap();
    const sparseSpy = vi.spyOn(sparseHost.host, 'setUiOverlayRgba');
    try {
      const world = makeMinimalWorld();
      const lease = sparseHost.renderer.attach(world).unwrap();
      expect(sparseHost.renderer.draw({ source: lease, sampleTimeSeconds: 0.016 })).toMatchObject({
        ok: false,
        error: { code: 'ui-raster-failed' },
      });
      expect(sparseSpy).not.toHaveBeenCalled();
    } finally {
      await sparseHost.renderer.dispose();
    }
  });

  it('implements RenderTargetAuthoring lifecycle and extendedLighting / bindGroupCounts / debugDrawHost diagnostics', async () => {
    const created = await createKernelCompatRenderer(null, {
      renderPlugins: [standard3dBrowserPlugin()],
      width: 64,
      height: 64,
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const { renderer, debugDrawHost } = created.value;
    try {
      const rtRes = renderer.createRenderTarget({
        shape: '2d',
        width: 64,
        height: 64,
        format: 'rgba8unorm',
        mipLevels: 1,
        sampleCount: 1,
        sampled: true,
        readback: false,
      });
      expect(rtRes.ok).toBe(true);
      if (!rtRes.ok) return;
      const rt = rtRes.value;
      expect(
        renderer.resizeRenderTarget(rt, {
          shape: '2d',
          width: 128,
          height: 128,
          format: 'rgba8unorm',
          mipLevels: 1,
          sampleCount: 1,
          sampled: true,
          readback: false,
        }).ok,
      ).toBe(true);
      const texSourceRes = renderer.createRenderTargetTextureSource(rt, {
        aspect: 'color',
        dimension: '2d',
        mipLevel: 0,
      });
      expect(texSourceRes.ok).toBe(true);
      if (texSourceRes.ok) expect(texSourceRes.value).toBeDefined();
      expect(renderer.destroyRenderTarget(rt).ok).toBe(true);

      const info = renderer.inspect();
      expect(info.extendedLighting?.failure).toBeUndefined();
      expect(info.extendedLighting?.accepted).toBe('extendedLighting:generation-0');
      expect(info.bindGroupCounts?.createBindGroup).toBe(0);
      expect(
        (debugDrawHost as unknown as { bindGroupCounts: { createBindGroup: number } })
          .bindGroupCounts.createBindGroup,
      ).toBe(0);
      expect(
        (debugDrawHost as unknown as { frustumStats: { total: number; culled: number } })
          .frustumStats,
      ).toEqual({ total: 0, culled: 0 });
    } finally {
      await renderer.dispose();
    }
  });
});
