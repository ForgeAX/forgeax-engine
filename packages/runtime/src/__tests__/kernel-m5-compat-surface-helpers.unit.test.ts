import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createPrimitiveMesh } from '@forgeax/engine-geometry';
import {
  BarrelDistortion,
  Camera,
  Materials,
  MeshFilter,
  MeshRenderer,
  perspective,
  TRANSPARENCY_SORTED,
  TRANSPARENCY_WEIGHTED_BLENDED,
} from '@forgeax/engine-render';
import { ok, type RhiCanvasContext, type RhiInstance } from '@forgeax/engine-rhi';
import { rhi as nullRhi } from '@forgeax/engine-rhi-null';
import { registerPropagateTransforms, Transform } from '@forgeax/engine-scene';
import { describe, expect, it, vi } from 'vitest';
import { createKernelCompatRenderer } from '../createKernelCompatRenderer';
import { createKernelRenderer } from '../createKernelRenderer';
import {
  createKernelDynamicGeometryController,
  createKernelExternalTextureController,
  extractSubmittedBarrelMapping,
  inspectCanvasExtentForDraw,
  normalizeLinearHdrReadback,
  startNonBlockingShaderManifest,
  validateUiRgba8PaintBytes,
} from '../kernel-compat-surface-helpers';

describe('M5 compat surface helpers & createKernelRenderer Display-P3 negotiation', () => {
  it('negotiates display-p3, falls back when configuration is absent, and dynamically switches color spaces', async () => {
    const configs: Array<Record<string, unknown>> = [];
    let currentCfg: Record<string, unknown> | undefined;
    let reportCfg = true;

    const baseAdapter = (await nullRhi.requestAdapter()).unwrap();
    const baseDevice = (await baseAdapter.requestDevice()).unwrap();
    const fakeCanvas = { width: 64, height: 64 } as never;
    const makeRhi = (): RhiInstance => ({
      ...nullRhi,
      requestAdapter: async () =>
        ok({
          ...baseAdapter,
          requestDevice: async () => ok(baseDevice),
        }),
      acquireCanvasContext: () =>
        ok({
          configure: (cfg) => {
            const copy = { ...(cfg as unknown as Record<string, unknown>) };
            configs.push(copy);
            currentCfg = copy;
            return ok(undefined);
          },
          unconfigure: () => {
            currentCfg = undefined;
          },
          ...(reportCfg ? { getConfiguration: () => currentCfg as never } : {}),
          getCurrentTexture: () =>
            baseDevice.createTexture({
              size: { width: 64, height: 64 },
              format: 'bgra8unorm',
              usage: 0x10,
            }),
        } as RhiCanvasContext),
    });

    // 1. display-p3 proven by getConfiguration().colorSpace === 'display-p3'
    const p3 = (
      await createKernelRenderer(fakeCanvas, {
        rhi: makeRhi(),
        outputColorSpace: 'display-p3',
        width: 64,
        height: 64,
      })
    ).unwrap();
    try {
      expect(p3.outputColorSpaceReport).toEqual({
        status: 'applied',
        requested: 'display-p3',
        effective: 'display-p3',
      });
      expect(configs.at(-1)?.colorSpace).toBe('display-p3');

      // Dynamic switch to srgb omits colorSpace, then switches back to display-p3.
      const toSrgb = p3.setOutputColorSpace?.('srgb');
      expect(toSrgb?.ok).toBe(true);
      expect(p3.outputColorSpaceReport).toEqual({
        status: 'applied',
        requested: 'srgb',
        effective: 'srgb',
      });
      expect(configs.at(-1)?.colorSpace).toBeUndefined();

      const backToP3 = p3.setOutputColorSpace?.('display-p3');
      expect(backToP3?.ok).toBe(true);
      expect(p3.outputColorSpaceReport?.effective).toBe('display-p3');
      expect(configs.at(-1)?.colorSpace).toBe('display-p3');
    } finally {
      p3.dispose();
    }

    // 2. Surface without getConfiguration() reports structured fallback and reconfigures sRGB.
    reportCfg = false;
    configs.length = 0;
    const fallback = (
      await createKernelRenderer(fakeCanvas, {
        rhi: makeRhi(),
        outputColorSpace: 'display-p3',
        width: 64,
        height: 64,
      })
    ).unwrap();
    try {
      expect(fallback.outputColorSpaceReport).toMatchObject({
        status: 'fallback',
        requested: 'display-p3',
        effective: 'srgb',
        fallback: {
          code: 'canvas-color-space-unsupported',
          detail: { requested: 'display-p3', observed: 'configuration-absent' },
        },
      });
      expect(configs.at(-1)?.colorSpace).toBeUndefined();
    } finally {
      fallback.dispose();
    }
  });

  it('extracts BarrelDistortion ECS strength and rejects zero-size canvas surfaces', () => {
    expect(inspectCanvasExtentForDraw({ width: 0, height: 64 } as never, 96, 64)).toEqual({
      ok: false,
      error: {
        code: 'device-operation-failed',
        message: 'Canvas presentation surface has zero size',
        detail: { operation: 'draw', cause: { code: 'rhi-not-available' } },
      },
    });
    expect(inspectCanvasExtentForDraw({ width: 96, height: 64 } as never, 32, 32)).toEqual({
      ok: true,
      width: 96,
      height: 64,
    });

    const world = new World();
    registerPropagateTransforms(world);
    const camEntity = world
      .spawn(
        { component: Transform, data: { pos: [0, 0, 4] } },
        { component: Camera, data: perspective({ fov: Math.PI / 3, aspect: 96 / 64 }) },
        { component: BarrelDistortion, data: { strength: 0.2, centerX: 0.5, centerY: 0.5 } },
      )
      .unwrap();
    world.update(1 / 60).unwrap();

    const mapping = extractSubmittedBarrelMapping(world, 96, 64, Number(camEntity));
    expect(mapping.width).toBe(96);
    expect(mapping.height).toBe(64);
    expect(mapping.strength).toBeCloseTo(0.2, 6);
    expect(mapping.centerX).toBeCloseTo(0.5, 6);
    expect(mapping.centerY).toBeCloseTo(0.5, 6);
  });

  it('validates external texture import, replacement, release, and never destroys caller GPUTexture', async () => {
    const baseAdapter = (await nullRhi.requestAdapter()).unwrap();
    const baseDevice = (await baseAdapter.requestDevice()).unwrap();
    let callerDestroyed = 0;
    const makeCallerTex = (usage: number) =>
      ({
        format: 'rgba8unorm',
        dimension: '2d',
        depthOrArrayLayers: 1,
        sampleCount: 1,
        usage,
        createView: () => ({}),
        destroy: () => {
          callerDestroyed += 1;
        },
      }) as unknown as GPUTexture;

    const capDevice = Object.create(baseDevice, {
      caps: {
        value: { ...baseDevice.caps, textureImport: true, externalTexture: false },
        enumerable: true,
      },
      importTexture: {
        value: async () =>
          baseDevice.createTexture({
            size: { width: 16, height: 16 },
            format: 'rgba8unorm',
            usage: 0x04,
          }),
      },
    });
    const emitted: Array<unknown> = [];
    const controller = createKernelExternalTextureController({
      getDevice: () => capDevice,
      getGeneration: () => 1,
      isDeviceLost: () => false,
      onError: (e) => emitted.push(e),
    });

    const badUsage = await controller.importTexture({
      kind: 'gpu-texture',
      texture: makeCallerTex(0x02),
    });
    expect(badUsage.ok).toBe(false);
    if (!badUsage.ok) {
      expect(badUsage.error).toMatchObject({
        code: 'external-texture-invalid',
        detail: { reason: 'usage' },
      });
    }

    const badVideo = await controller.importTexture({
      kind: 'video',
      source: {} as VideoFrame,
    });
    expect(badVideo.ok).toBe(false);
    if (!badVideo.ok) {
      expect(badVideo.error).toMatchObject({
        code: 'external-texture-invalid',
        detail: { reason: 'source-unsupported' },
      });
    }

    const imported = (
      await controller.importTexture({
        kind: 'gpu-texture',
        texture: makeCallerTex(0x04 | 0x02),
      })
    ).unwrap();
    expect(controller.resolveImported(imported.source)).toBeDefined();
    expect(
      (
        await imported.replace({
          kind: 'gpu-texture',
          texture: makeCallerTex(0x04),
        })
      ).ok,
    ).toBe(true);
    expect(imported.release().ok).toBe(true);
    expect(controller.reportReleasedReference(imported.source)).toBe(true);
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({
      code: 'external-texture-state-invalid',
      detail: { operation: 'bind', reason: 'released', generation: 1 },
    });
    expect(callerDestroyed).toBe(0);
    controller.dispose();
  });

  it('tracks dynamic geometry prepare, accept, and frame receipt publication', () => {
    const assets = new AssetRegistry();
    const world = new World({ assets });
    const meshA = assets.create(createPrimitiveMesh('cube').unwrap()).unwrap();
    const meshB = assets.create(createPrimitiveMesh('quad').unwrap()).unwrap();
    const entity = world
      .spawn(
        { component: Transform, data: {} },
        { component: MeshFilter, data: { assetHandle: meshA } },
        { component: MeshRenderer, data: { materials: [] } },
      )
      .unwrap();
    const controller = createKernelDynamicGeometryController({
      getGeneration: () => 1,
      getAttachedWorld: () => world,
      getAssets: () => assets,
    });
    const prepared = controller
      .prepareDynamicGeometry({
        world,
        entity: Number(entity),
        meshHandle: meshB,
        revision: 1,
      })
      .unwrap();
    expect(controller.dynamicGeometryReceipt(prepared)).toBeUndefined();
    const accepted = controller.acceptDynamicGeometry(prepared, { world, fixedStep: 1 }).unwrap();
    expect(world.get(entity, MeshFilter).unwrap().assetHandle).toBe(meshB);
    controller.onFrameSubmitted(world, { frameId: 5, deviceGeneration: 1 });
    expect(controller.dynamicGeometryReceipt(accepted)).toMatchObject({
      frameId: 5,
      recordStageConsumed: true,
    });
    controller.reset();
    assets.dispose();
  });

  it('keeps readShaderManifest non-blocking and validates tightly packed premultiplied RGBA8 UI paint', async () => {
    let resolveManifest!: (text: string) => void;
    const onText = vi.fn();
    const handle = startNonBlockingShaderManifest(
      {
        shaderManifestUrl: '/deferred.json',
        readShaderManifest: () =>
          new Promise<string>((resolve) => {
            resolveManifest = resolve;
          }),
      },
      onText,
    );
    expect(handle.isReady()).toBe(false);
    resolveManifest('{"templates":{}}');
    const settled = await handle.initialization;
    expect(settled.ok).toBe(true);
    expect(handle.isReady()).toBe(true);
    expect(onText).toHaveBeenCalledWith('{"templates":{}}');

    expect(() => validateUiRgba8PaintBytes(new Uint8Array(10), 4, 4)).toThrow(
      'UI paint must return tightly packed premultiplied sRGB RGBA8',
    );
    expect(validateUiRgba8PaintBytes(new Uint8Array(64), 4, 4).byteLength).toBe(64);
  });

  it('wires inspect().transparency and OIT pass names from KernelRenderHost.getSubsystemsStatus()', async () => {
    const assets = new AssetRegistry();
    const world = new World({ assets });
    registerPropagateTransforms(world);
    const meshHandle = assets.create(createPrimitiveMesh('quad').unwrap()).unwrap();
    const alphaMat = assets
      .create(
        Materials.unlit([1, 0, 0, 0.5], {
          renderState: {
            blend: {
              color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' },
              alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
            },
          },
        }),
      )
      .unwrap();
    const additiveMat = assets
      .create(
        Materials.unlit([0.25, 0, 0, 1], {
          renderState: {
            blend: {
              color: { srcFactor: 'one', dstFactor: 'one', operation: 'add' },
              alpha: { srcFactor: 'zero', dstFactor: 'one', operation: 'add' },
            },
          },
        }),
      )
      .unwrap();
    const cam = world
      .spawn(
        { component: Transform, data: { pos: [0, 0, 5] } },
        {
          component: Camera,
          data: {
            ...perspective({ fov: 1, near: 0.1, far: 100 }),
            transparency: TRANSPARENCY_WEIGHTED_BLENDED,
          },
        },
      )
      .unwrap();
    world
      .spawn(
        { component: Transform, data: { pos: [0, 0, 0] } },
        { component: MeshFilter, data: { assetHandle: meshHandle } },
        { component: MeshRenderer, data: { materials: [alphaMat] } },
      )
      .unwrap();
    world
      .spawn(
        { component: Transform, data: { pos: [0, 0, 1] } },
        { component: MeshFilter, data: { assetHandle: meshHandle } },
        { component: MeshRenderer, data: { materials: [additiveMat] } },
      )
      .unwrap();
    world.update(1 / 60).unwrap();

    const created = await createKernelCompatRenderer(undefined, {
      rhi: nullRhi,
      assets,
      width: 64,
      height: 64,
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const { renderer } = created.value;
    try {
      const lease = renderer.attach(world).unwrap();
      expect(renderer.draw({ source: lease, sampleTimeSeconds: 0.016 }).ok).toBe(true);
      const oitInfo = renderer.inspect();
      expect(oitInfo.transparency).toMatchObject({
        requested: 'weighted-blended',
        resolved: 'weighted-blended',
        accumulatedDrawCount: 1,
        sortedDrawCount: 1,
      });
      expect(oitInfo.perFramePassNames).toEqual(
        expect.arrayContaining(['oit-accumulate', 'oit-composite']),
      );
      expect((oitInfo as unknown as { iblBinding?: { active: string } }).iblBinding?.active).toBe(
        'fallback',
      );

      world.set(cam, Camera, { transparency: TRANSPARENCY_SORTED }).unwrap();
      world.update(1 / 60).unwrap();
      expect(renderer.draw({ source: lease, sampleTimeSeconds: 0.032 }).ok).toBe(true);
      const sortedInfo = renderer.inspect();
      expect(sortedInfo.transparency).toMatchObject({
        requested: 'sorted',
        resolved: 'sorted',
        accumulatedDrawCount: 0,
        sortedDrawCount: 2,
      });
      expect(sortedInfo.perFramePassNames).not.toContain('oit-accumulate');
      const seenErrors: unknown[] = [];
      const unsubHost = created.value.debugDrawHost.onError((error) => seenErrors.push(error));
      expect(typeof unsubHost).toBe('function');
      expect(typeof (renderer as unknown as { onError?: unknown }).onError).toBe('function');
      unsubHost();
      lease.dispose();
    } finally {
      await renderer.dispose();
      assets.dispose();
    }
  });

  it('normalizes fallback 8-bit linear-hdr readbacks to packed rgba16float and preserves native rgba16float', () => {
    const nativePixels = new Uint8Array(16);
    const nativeRes = normalizeLinearHdrReadback({
      width: 2,
      height: 1,
      format: 'rgba16float',
      pixels: nativePixels,
    });
    expect(nativeRes.pixels).toBe(nativePixels);
    expect(nativeRes.format).toBe('rgba16float');

    // 2x1 rgba8unorm: [255, 0, 128, 255] and [0, 255, 0, 0]
    const rgbaRes = normalizeLinearHdrReadback({
      width: 2,
      height: 1,
      format: 'rgba8unorm',
      pixels: new Uint8Array([255, 0, 128, 255, 0, 255, 0, 0]),
    });
    expect(rgbaRes.format).toBe('rgba16float');
    expect(rgbaRes.pixels.byteLength).toBe(16);
    const view = new DataView(rgbaRes.pixels.buffer);
    // 1.0 in IEEE-754 float16 = 0x3c00, 0.0 = 0x0000, ~0.502 = 0x3804
    expect(view.getUint16(0, true)).toBe(0x3c00);
    expect(view.getUint16(2, true)).toBe(0x0000);
    expect(view.getUint16(4, true)).toBeGreaterThanOrEqual(0x3800);
    expect(view.getUint16(6, true)).toBe(0x3c00);
    expect(view.getUint16(8, true)).toBe(0x0000);
    expect(view.getUint16(10, true)).toBe(0x3c00);
    expect(view.getUint16(12, true)).toBe(0x0000);
    expect(view.getUint16(14, true)).toBe(0x0000);

    // bgra8unorm swaps R and B channels
    const bgraRes = normalizeLinearHdrReadback({
      width: 1,
      height: 1,
      format: 'bgra8unorm',
      pixels: new Uint8Array([0, 0, 255, 255]),
    });
    const bgraView = new DataView(bgraRes.pixels.buffer);
    expect(bgraView.getUint16(0, true)).toBe(0x3c00); // R = 1.0
    expect(bgraView.getUint16(4, true)).toBe(0x0000); // B = 0.0
  });

  it('exposes configureStandard, detachScene, health, graph info, and observeCurrentFrame on debugDrawHost', async () => {
    const assets = new AssetRegistry();
    const world = new World({ assets });
    registerPropagateTransforms(world);
    world
      .spawn(
        { component: Transform, data: { pos: [0, 0, 5] } },
        { component: Camera, data: perspective({ fov: 1, near: 0.1, far: 100 }) },
      )
      .unwrap();
    world.update(1 / 60).unwrap();

    const created = await createKernelCompatRenderer(undefined, {
      rhi: nullRhi,
      assets,
      width: 32,
      height: 16,
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const { renderer, debugDrawHost } = created.value;
    try {
      expect(debugDrawHost.device).toBeDefined();
      debugDrawHost.configureStandard({ outputDither: false });
      expect(debugDrawHost.renderFeatureDiagnostics()).toEqual([]);
      expect(debugDrawHost.getCurrentGraphTarget('scene-color')).toBeUndefined();
      debugDrawHost.requestGraphTargetCapture({});

      // Before draw, observeCurrentFrame fails closed with observation-unavailable.
      const beforeDraw = await debugDrawHost.observeCurrentFrame({ semantic: 'linear-hdr' });
      expect(beforeDraw.ok).toBe(false);
      if (!beforeDraw.ok) {
        expect(beforeDraw.error.code).toBe('observation-unavailable');
      }

      const lease = renderer.attach(world).unwrap();
      const receipt = renderer.draw({ source: lease, sampleTimeSeconds: 0.016 }).unwrap();
      expect(debugDrawHost.health()).toMatchObject({
        state: 'alive',
        deviceGeneration: 1,
        frameId: receipt.frameId,
      });
      expect(Array.isArray(debugDrawHost.perFramePassNames)).toBe(true);
      expect(debugDrawHost.perFrameGraphInfo?.generation).toBeGreaterThanOrEqual(1);

      const observed = await debugDrawHost.observeCurrentFrame({ semantic: 'linear-hdr' });
      expect(observed.ok).toBe(true);
      if (observed.ok) {
        expect(observed.value.metadata.frameId).toBe(receipt.frameId - 1);
        expect(observed.value.metadata.format).toBe('rgba16float');
        expect(observed.value.metadata.pipelineId).toBe('forgeax::standard');
        expect(observed.value.metadata.size).toEqual({ width: 32, height: 16 });
        expect(observed.value.metadata.usage & 0x01).toBe(0x01);
        expect(observed.value.bytes.byteLength).toBe(32 * 16 * 8);
      }

      // Detaching the scene clears current world so subsequent observeCurrentFrame fails closed.
      debugDrawHost.detachScene(world);
      const afterDetach = await debugDrawHost.observeCurrentFrame({ semantic: 'linear-hdr' });
      expect(afterDetach.ok).toBe(false);
      lease.dispose();
    } finally {
      await renderer.dispose();
      assets.dispose();
    }
  });

  it('exposes renderer.bounds() for attached ECS entities and clears after disposal', async () => {
    const assets = new AssetRegistry();
    const world = new World({ assets });
    registerPropagateTransforms(world);
    const boxHandle = assets.create(createPrimitiveMesh('cube').unwrap()).unwrap();
    const matHandle = assets.create(Materials.standard({ baseColor: [1, 1, 1, 1] })).unwrap();
    const meshEntity = world
      .spawn(
        { component: Transform, data: { pos: [2, 3, -4], scale: [2, 1, 1] } },
        { component: MeshFilter, data: { assetHandle: boxHandle } },
        { component: MeshRenderer, data: { materials: [matHandle] } },
      )
      .unwrap();
    const cameraEntity = world
      .spawn(
        { component: Transform, data: { pos: [0, 0, 5] } },
        { component: Camera, data: perspective({ fov: 1, near: 0.1, far: 100 }) },
      )
      .unwrap();
    world.update(1 / 60).unwrap();

    const created = await createKernelCompatRenderer(undefined, {
      rhi: nullRhi,
      assets,
      width: 32,
      height: 32,
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const { renderer } = created.value;
    try {
      const lease = renderer.attach(world).unwrap();
      expect(renderer.draw({ source: lease, sampleTimeSeconds: 0.016 }).ok).toBe(true);
      const bounds = renderer.bounds(world, meshEntity);
      expect(bounds).toBeDefined();
      expect(bounds?.min[0]).toBeCloseTo(1, 3);
      expect(bounds?.max[0]).toBeCloseTo(3, 3);
      expect(bounds?.min[1]).toBeCloseTo(2.5, 3);
      expect(bounds?.max[1]).toBeCloseTo(3.5, 3);
      expect(bounds?.min[2]).toBeCloseTo(-4.5, 3);
      expect(bounds?.max[2]).toBeCloseTo(-3.5, 3);
      // Entities without MeshFilter and unrelated worlds return undefined.
      expect(renderer.bounds(world, cameraEntity)).toBeUndefined();
      expect(renderer.bounds(new World(), meshEntity)).toBeUndefined();
      lease.dispose();
    } finally {
      await renderer.dispose();
      expect(renderer.bounds(world, meshEntity)).toBeUndefined();
      assets.dispose();
    }
  });
});
