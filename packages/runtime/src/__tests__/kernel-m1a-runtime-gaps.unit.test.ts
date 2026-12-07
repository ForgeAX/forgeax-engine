import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createPrimitiveMesh } from '@forgeax/engine-geometry';
import { Camera, DirectionalLight, perspective, TONEMAP_ACES_FILMIC } from '@forgeax/engine-render';
import { ok, type RhiCanvasContext, RhiError, type RhiInstance } from '@forgeax/engine-rhi';
import { rhi as nullRhi } from '@forgeax/engine-rhi-null';
import { registerPropagateTransforms, Transform } from '@forgeax/engine-scene';
import { describe, expect, it, vi } from 'vitest';
import { createKernelCompatRenderer } from '../createKernelCompatRenderer';
import { createKernelRenderer } from '../createKernelRenderer';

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

describe('Module 1 Wave M1-A: rhiInstrumentation, custom rhi, state-changed, linear-hdr, and gpuPassTiming', () => {
  it('supports custom rhi + rhiInstrumentation (beforeSubmit fault, deviceLost, state-changed, recover, dispose)', async () => {
    const lostResolvers: Array<(info: { reason: string; message: string }) => void> = [];
    let rejectNextSubmit = false;
    const onDeviceLost = vi.fn();
    const onFrameBoundary = vi.fn();

    const created = await createKernelCompatRenderer(null, {
      rhi: nullRhi,
      width: 64,
      height: 64,
      rhiInstrumentation: {
        beforeSubmit: () =>
          rejectNextSubmit
            ? new RhiError({
                code: 'queue-submit-failed',
                expected: 'submit succeeds',
                hint: 'injected beforeSubmit fault',
              })
            : undefined,
        deviceLost: () =>
          new Promise((resolve) => {
            lostResolvers.push(resolve);
          }),
        onDeviceLost,
        onFrameBoundary,
      },
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const { renderer } = created.value;
    expect(renderer).not.toHaveProperty('ready');
    const invalidRecover = await renderer.recover();
    expect(invalidRecover.ok).toBe(false);
    if (!invalidRecover.ok) {
      expect(invalidRecover.error.code).toBe('renderer-state-invalid');
    }
    const events: Array<Record<string, unknown>> = [];
    renderer.subscribe((ev) => events.push(ev as Record<string, unknown>));

    const world = makeMinimalWorld();
    const lease = renderer.attach(world);
    expect(lease.ok).toBe(true);
    if (!lease.ok) return;

    // Normal frame succeeds and fires onFrameBoundary.
    const drawOk = renderer.draw({ source: lease.value, sampleTimeSeconds: 0.016 });
    expect(drawOk.ok).toBe(true);
    expect(onFrameBoundary).toHaveBeenCalled();

    // Capabilities + observation stats exposed cleanly.
    const info = renderer.inspect();
    expect(typeof info.capabilities.compute).toBe('boolean');
    expect(info.capabilities.timestampQuery).toBe(false);
    expect(info.observation?.resourceStats).toEqual({
      liveByteLength: 0,
      liveCount: 0,
      allocationCount: 0,
      peakLiveCount: 0,
    });

    // Armed linear-hdr observation returns a linear-hdr domain payload.
    expect(renderer.requestObservation?.(['linear-hdr']).ok).toBe(true);
    const hdrDraw = renderer.draw({ source: lease.value, sampleTimeSeconds: 0.032 });
    expect(hdrDraw.ok).toBe(true);
    if (hdrDraw.ok) {
      const obs = await renderer.observe(hdrDraw.value, { include: ['linear-hdr'] });
      expect(obs.ok).toBe(true);
      if (obs.ok) {
        const domain = obs.value.observations?.find((o) => o.domain === 'linear-hdr');
        expect(domain).toBeDefined();
        expect(domain?.metadata.width).toBe(64);
        expect(domain?.metadata.height).toBe(64);
      }
    }

    // Injected beforeSubmit fault fails draw and emits an error event.
    rejectNextSubmit = true;
    const drawFail = renderer.draw({ source: lease.value, sampleTimeSeconds: 0.048 });
    expect(drawFail.ok).toBe(false);
    expect(events.some((e) => e.kind === 'error')).toBe(true);
    rejectNextSubmit = false;

    // Injected deviceLost transitions alive -> device-lost and emits state-changed + onDeviceLost.
    expect(lostResolvers.length).toBe(1);
    lostResolvers[0]?.({ reason: 'unknown', message: 'simulated device loss' });
    await Promise.resolve();
    await Promise.resolve();
    expect(renderer.state()).toBe('device-lost');
    expect(onDeviceLost).toHaveBeenCalledTimes(1);
    expect(events).toContainEqual({
      kind: 'state-changed',
      previous: 'alive',
      current: 'device-lost',
    });

    // recover() transitions device-lost -> recovering -> alive and increments deviceGeneration.
    const rec = await renderer.recover();
    expect(rec.ok).toBe(true);
    expect(renderer.state()).toBe('alive');
    expect(renderer.currentDeviceGeneration()).toBe(2);
    expect(events).toContainEqual({
      kind: 'state-changed',
      previous: 'device-lost',
      current: 'recovering',
    });
    expect(events).toContainEqual({
      kind: 'state-changed',
      previous: 'recovering',
      current: 'alive',
    });

    // dispose() emits state-changed -> disposed.
    await renderer.dispose();
    expect(renderer.state()).toBe('disposed');
    expect(events).toContainEqual({
      kind: 'state-changed',
      previous: 'alive',
      current: 'disposed',
    });
  });

  it('returns structured unavailable GPU pass timing reasons when disabled, invalid, or unsupported', async () => {
    const world = makeMinimalWorld();

    // 1. Disabled (gpuPassTiming omitted)
    const disabledHost = (
      await createKernelCompatRenderer(null, { rhi: nullRhi, width: 32, height: 32 })
    ).unwrap();
    const disabledLease = disabledHost.renderer.attach(world).unwrap();
    const disabledReceipt = disabledHost.renderer
      .draw({ source: disabledLease, sampleTimeSeconds: 0.016 })
      .unwrap();
    const disabledObs = (
      await disabledHost.renderer.observe(disabledReceipt, { include: ['timings'] })
    ).unwrap();
    expect(disabledObs.timings?.status).toBe('unavailable');
    if (disabledObs.timings?.status === 'unavailable') {
      expect(disabledObs.timings.reason.code).toBe('gpu-timing-not-enabled');
    }
    await disabledHost.renderer.dispose();

    // 2. Invalid options (retentionFrames out of bounds)
    const invalidHost = (
      await createKernelCompatRenderer(null, {
        rhi: nullRhi,
        width: 32,
        height: 32,
        gpuPassTiming: { retentionFrames: 99 },
      })
    ).unwrap();
    const invalidLease = invalidHost.renderer.attach(world).unwrap();
    const invalidReceipt = invalidHost.renderer
      .draw({ source: invalidLease, sampleTimeSeconds: 0.016 })
      .unwrap();
    const invalidObs = (
      await invalidHost.renderer.observe(invalidReceipt, { include: ['timings'] })
    ).unwrap();
    expect(invalidObs.timings?.status).toBe('unavailable');
    if (invalidObs.timings?.status === 'unavailable') {
      expect(invalidObs.timings.reason.code).toBe('invalid-timing-options');
    }
    await invalidHost.renderer.dispose();

    // 3. Valid options on backend without timestampQuery (rhi-null)
    const unsupportedHost = (
      await createKernelCompatRenderer(null, {
        rhi: nullRhi,
        width: 32,
        height: 32,
        gpuPassTiming: { maxPassesPerFrame: 32, retentionFrames: 4 },
      })
    ).unwrap();
    const unsupportedLease = unsupportedHost.renderer.attach(world).unwrap();
    const unsupportedReceipt = unsupportedHost.renderer
      .draw({ source: unsupportedLease, sampleTimeSeconds: 0.016 })
      .unwrap();
    const unsupportedObs = (
      await unsupportedHost.renderer.observe(unsupportedReceipt, { include: ['timings'] })
    ).unwrap();
    expect(unsupportedObs.timings?.status).toBe('unavailable');
    if (unsupportedObs.timings?.status === 'unavailable') {
      expect(unsupportedObs.timings.reason.code).toBe('timestamp-query-unsupported');
    }
    await unsupportedHost.renderer.dispose();
  });

  it('disposes owned AssetRegistry on renderer.dispose() while leaving injected options.assets intact', async () => {
    const ownedHost = (
      await createKernelCompatRenderer(null, { rhi: nullRhi, width: 32, height: 32 })
    ).unwrap();
    const ownedHandle = ownedHost.assets.create(createPrimitiveMesh('cube').unwrap()).unwrap();
    expect(ownedHost.assets.read(ownedHandle).ok).toBe(true);
    await ownedHost.renderer.dispose();
    expect(ownedHost.assets.read(ownedHandle).ok).toBe(false);
    expect(ownedHost.assets.inspect().assets.length).toBe(0);

    const externalAssets = new AssetRegistry();
    const borrowedHost = (
      await createKernelCompatRenderer(null, {
        rhi: nullRhi,
        assets: externalAssets,
        width: 32,
        height: 32,
      })
    ).unwrap();
    expect(borrowedHost.assets).toBe(externalAssets);
    await borrowedHost.renderer.dispose();
    // External registry stays usable after renderer disposal.
    expect(() => externalAssets.inspect()).not.toThrow();
    externalAssets.dispose();
  });

  it('negotiates rgba8unorm render-attachment-only surface configuration on wgpu-webgl2 devices', async () => {
    const configured: Array<Record<string, unknown>> = [];
    const baseAdapter = (await nullRhi.requestAdapter()).unwrap();
    const baseDevice = (await baseAdapter.requestDevice()).unwrap();
    const glDevice = Object.create(baseDevice, {
      caps: {
        value: { ...baseDevice.caps, backendKind: 'wgpu-webgl2' as const, storageBuffer: false },
        enumerable: true,
      },
    });
    const fakeCanvas = { width: 320, height: 180 } as never;
    const glRhi: RhiInstance = {
      ...nullRhi,
      requestAdapter: async () =>
        ok({
          ...baseAdapter,
          requestDevice: async () => ok(glDevice),
        }),
      acquireCanvasContext: () =>
        ok({
          supportedAlphaModes: ['opaque'],
          supportedTextureUsages: 0x10,
          configure: (cfg) => {
            configured.push(cfg as unknown as Record<string, unknown>);
            return ok(undefined);
          },
          unconfigure: () => undefined,
          getCurrentTexture: () =>
            glDevice.createTexture({
              size: { width: 320, height: 180 },
              format: 'rgba8unorm',
              usage: 0x10,
            }),
        } as RhiCanvasContext),
    };

    const created = (
      await createKernelRenderer(fakeCanvas, {
        rhi: glRhi,
        width: 320,
        height: 180,
      })
    ).unwrap();
    try {
      expect(created.backendKind).toBe('wgpu-webgl2');
      expect(created.headless).toBe(false);
      expect(created.outputFormat).toBe('rgba8unorm');
      expect(configured).toHaveLength(1);
      expect(configured[0]).toMatchObject({
        format: 'rgba8unorm',
        alphaMode: 'opaque',
        usage: 0x10,
        viewFormats: [],
      });
    } finally {
      created.dispose();
    }
  });
});
