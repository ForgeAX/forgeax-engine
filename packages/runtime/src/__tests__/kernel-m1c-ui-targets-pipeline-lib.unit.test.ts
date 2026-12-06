import { World } from '@forgeax/engine-ecs';
import { Camera, DirectionalLight, perspective, TONEMAP_ACES_FILMIC } from '@forgeax/engine-render';
import type { PipelineLibrary, PipelineLibraryManifest, RhiInstance } from '@forgeax/engine-rhi';
import { rhi as nullRhi } from '@forgeax/engine-rhi-null';
import { registerPropagateTransforms, Transform } from '@forgeax/engine-scene';
import { ok } from '@forgeax/engine-types';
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

function emptyManifest(): PipelineLibraryManifest {
  return {
    version: 1,
    backend: 'webgpu',
    shaders: [],
    bindGroupLayouts: [],
    pipelineLayouts: [],
    renderPipelines: [],
    computePipelines: [],
  };
}

function wrapRhiWithPipelineLibrary(base: RhiInstance): {
  readonly rhi: RhiInstance;
  readonly prepareSpy: ReturnType<typeof vi.fn>;
  readonly inspectSpy: ReturnType<typeof vi.fn>;
  readonly exportSpy: ReturnType<typeof vi.fn>;
  readonly collectDisposeSpy: ReturnType<typeof vi.fn>;
} {
  const collectDisposeSpy = vi.fn();
  const mockInspection = {
    state: 'active' as const,
    shaders: 1,
    renderPipelines: 2,
    computePipelines: 0,
    shaderHits: 1,
    pipelineHits: 2,
    synchronousCreations: 0,
    asynchronousCreations: 2,
    compilationCompleted: 2,
    compilationPending: 0,
    failures: 0,
    unrecordable: 0,
    overflow: 0,
  };
  const prepareSpy = vi.fn(async () => ok(mockInspection));
  const inspectSpy = vi.fn(() => mockInspection);
  const exportSpy = vi.fn(() => ok(emptyManifest()));
  const pipelineLibrary: PipelineLibrary = {
    prepare: prepareSpy as unknown as PipelineLibrary['prepare'],
    inspect: inspectSpy as unknown as PipelineLibrary['inspect'],
    export: exportSpy as unknown as PipelineLibrary['export'],
    collect: () => ({ dispose: collectDisposeSpy }),
  };

  const rhi: RhiInstance = {
    ...base,
    async requestAdapter(opts) {
      const adapterRes = await base.requestAdapter(opts);
      if (!adapterRes.ok) return adapterRes;
      const baseAdapter = adapterRes.value;
      return ok({
        ...baseAdapter,
        async requestDevice(desc) {
          const devRes = await baseAdapter.requestDevice(desc);
          if (!devRes.ok) return devRes;
          const baseDev = devRes.value;
          const wrappedDevice = new Proxy(baseDev, {
            get(target, prop) {
              if (prop === 'pipelineLibrary') return pipelineLibrary;
              const value = Reflect.get(target, prop, target);
              return typeof value === 'function' ? value.bind(target) : value;
            },
          });
          return ok(wrappedDevice);
        },
      });
    },
  };
  return { rhi, prepareSpy, inspectSpy, exportSpy, collectDisposeSpy };
}

describe('Module 1 Wave M1-C: UiPaintSource, RenderTargetAuthoring, pipelineLibrary, and extended diagnostics', () => {
  it('feeds rgba and sparse-strips UiPaintSource into KernelRenderHost including UI-only frames and validates extents', async () => {
    const paintCalls: Array<{ readonly width: number; readonly height: number }> = [];
    let emitBadSize = false;
    const created = await createKernelCompatRenderer(null, {
      rhi: nullRhi,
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

    // sparse-strips UI source path.
    const sparseHost = (
      await createKernelCompatRenderer(null, {
        rhi: nullRhi,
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
            images: [],
            passes: [{ kind: 'clear', target: 0, instances: new Uint8Array(4) }],
          }),
        },
      })
    ).unwrap();
    const sparseSpy = vi.spyOn(sparseHost.host, 'setUiOverlayRgba');
    try {
      const world = makeMinimalWorld();
      const lease = sparseHost.renderer.attach(world).unwrap();
      expect(sparseHost.renderer.draw({ source: lease, sampleTimeSeconds: 0.016 }).ok).toBe(true);
      expect(sparseSpy).toHaveBeenCalledTimes(1);
    } finally {
      await sparseHost.renderer.dispose();
    }
  });

  it('implements RenderTargetAuthoring lifecycle and extendedLighting / bindGroupCounts / debugDrawHost diagnostics', async () => {
    const created = await createKernelCompatRenderer(null, {
      rhi: nullRhi,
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
      expect(info.extendedLighting?.accepted).toBe('extendedLighting:generation-1');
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

  it('supports pipelineLibrary, backgroundPipelineLibrary, and optional device.pipelineLibrary gracefully', async () => {
    await expect(
      createKernelCompatRenderer(null, {
        rhi: nullRhi,
        width: 32,
        height: 32,
        backgroundPipelineLibraryConcurrency: 8,
      }),
    ).rejects.toThrow(RangeError);

    // Without device.pipelineLibrary (matches optional-pipeline-library contract).
    const noLibHost = (
      await createKernelCompatRenderer(null, {
        rhi: nullRhi,
        width: 32,
        height: 32,
        pipelineLibrary: emptyManifest(),
        backgroundPipelineLibrary: emptyManifest(),
        backgroundPipelineLibraryConcurrency: 2,
      })
    ).unwrap();
    await noLibHost.initialization;
    expect(noLibHost.renderer.inspect().pipelineLibrary).toBeUndefined();
    await noLibHost.renderer.dispose();

    // With device.pipelineLibrary present.
    const withLib = wrapRhiWithPipelineLibrary(nullRhi);
    const libHost = (
      await createKernelCompatRenderer(null, {
        rhi: withLib.rhi,
        width: 32,
        height: 32,
        pipelineLibrary: emptyManifest(),
        backgroundPipelineLibrary: emptyManifest(),
        backgroundPipelineLibraryConcurrency: 2,
      })
    ).unwrap();
    await libHost.initialization;
    expect(withLib.prepareSpy).toHaveBeenCalledTimes(2);

    const inspected = libHost.renderer.inspect({
      pipelineLibrary: true,
      runtimeRequests: true,
      pipelineLibraryCollection: true,
    });
    expect(inspected.pipelineLibrary?.renderPipelines).toBe(2);
    expect(inspected.pipelineLibraryManifest?.version).toBe(1);
    expect(inspected.pipelineLibraryCollecting).toBe(true);
    expect(withLib.inspectSpy).toHaveBeenCalledWith({ runtimeRequests: true });
    expect(withLib.exportSpy).toHaveBeenCalledTimes(1);

    await libHost.renderer.dispose();
    expect(withLib.collectDisposeSpy).toHaveBeenCalledTimes(1);
  });
});
