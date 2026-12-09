import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createPrimitiveMesh } from '@forgeax/engine-geometry';
import {
  BarrelDistortion,
  Camera,
  MeshFilter,
  MeshRenderer,
  perspective,
} from '@forgeax/engine-render';
import { registerPropagateTransforms, Transform } from '@forgeax/engine-scene';
import { describe, expect, it, vi } from 'vitest';
import {
  createKernelDynamicGeometryController,
  extractSubmittedBarrelMapping,
  inspectCanvasExtentForDraw,
  normalizeLinearHdrReadback,
  startNonBlockingShaderManifest,
  validateUiRgba8PaintBytes,
} from '../kernel-compat-surface-helpers';

describe('kernel compat surface helpers', () => {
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
});
