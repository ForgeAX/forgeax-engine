import { World } from '@forgeax/engine-ecs';
import { createPrimitiveMesh } from '@forgeax/engine-geometry';
import {
  ANTIALIAS_NONE,
  ANTIALIAS_TAA,
  Camera,
  CameraView,
  DirectionalLight,
  Materials,
  MeshFilter,
  MeshRenderer,
  type Renderer,
  SKYBOX_MODE_CUBEMAP,
  SkyboxBackground,
  Skylight,
  TONEMAP_ACES_FILMIC,
} from '@forgeax/engine-render';
import { registerPropagateTransforms, Transform } from '@forgeax/engine-scene';
import type { EquirectAsset } from '@forgeax/engine-types';
import { createVfxRuntimeHost } from '@forgeax/engine-vfx-render';
import { expect, it } from 'vitest';
import { page } from 'vitest/browser';
import testQuality from '../../../../scripts/test/render-quality.json' with { type: 'json' };
import { constructRuntimeRendererHost } from '../internal-renderer-host-shim';

async function presentedPixels(canvas: HTMLCanvasElement): Promise<number[]> {
  const shot = await page.elementLocator(canvas).screenshot({ base64: true });
  const base64 = typeof shot === 'string' ? shot : shot.base64;
  const bytes = Uint8Array.from(atob(base64), (character) => character.charCodeAt(0));
  const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
  const surface = new OffscreenCanvas(bitmap.width, bitmap.height);
  const context = surface.getContext('2d');
  if (context === null) throw new Error('2D readback is required for pixel assertions');
  context.drawImage(bitmap, 0, 0);
  bitmap.close();
  return Array.from(context.getImageData(0, 0, surface.width, surface.height).data);
}

function redMeshPixels(pixels: readonly number[]): number {
  let count = 0;
  for (let offset = 0; offset < pixels.length; offset += 4) {
    const red = pixels[offset];
    const green = pixels[offset + 1];
    const blue = pixels[offset + 2];
    if (
      red !== undefined &&
      green !== undefined &&
      blue !== undefined &&
      red > green * 1.25 &&
      green > blue
    )
      count++;
  }
  return count;
}

it.each([
  'shared-view-first',
  'shared-vfx-taa',
] as const)('presents %s equirect environment with resize, device-loss recovery, and 60 steady frames', async (mode) => {
  const firstImage = mode === 'shared-view-first';
  const taa = mode === 'shared-vfx-taa';
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 32;
  document.body.append(canvas);
  const errors: string[] = [];
  const originalRequestAdapter = navigator.gpu.requestAdapter.bind(navigator.gpu);
  navigator.gpu.requestAdapter = async (options) => {
    const adapter = await originalRequestAdapter(options);
    if (adapter === null) return adapter;
    const requestDevice = adapter.requestDevice.bind(adapter);
    adapter.requestDevice = async (descriptor) => {
      const device = await requestDevice(descriptor);
      device.addEventListener('uncapturederror', (event) => errors.push(event.error.message));
      return device;
    };
    return adapter;
  };
  let renderer: Renderer | undefined;
  let loseDevice: (() => void) | undefined;
  const lifecycleErrors: unknown[] = [];
  let unsubscribeLifecycle: (() => void) | undefined;
  let detach: (() => void) | undefined;
  let transforms: (() => void) | undefined;
  const vfx = taa ? createVfxRuntimeHost({ camera: { read: () => undefined } }) : undefined;
  let detachVfx: (() => Promise<void>) | undefined;
  try {
    const host = await constructRuntimeRendererHost(
      canvas,
      {
        ...(vfx === undefined ? {} : { features: [vfx.feature] }),
        ...(firstImage
          ? {
              rhiInstrumentation: {
                deviceLost: () =>
                  new Promise((resolve) => {
                    loseDevice = () =>
                      resolve({
                        reason: 'unknown',
                        message: 'pending CameraView recovery witness',
                      });
                  }),
              },
            }
          : {}),
      },
      { shaderManifestUrl: '/shaders/manifest.json' },
    );
    if (!host.ok) throw host.error;
    renderer = host.value.renderer;
    const { assets } = host.value;
    if (firstImage)
      unsubscribeLifecycle = renderer.subscribe((event) => {
        if (event.kind === 'error') lifecycleErrors.push(event.error);
      });
    const world = new World({ assets });
    transforms = registerPropagateTransforms(world);
    if (vfx !== undefined) {
      const attached = await vfx.attachWorld({ world, assets });
      if (!attached.ok) throw attached.error;
      detachVfx = async () => {
        const detached = await vfx.detachWorld({ world });
        if (!detached.ok) throw detached.error;
      };
    }
    const camera = world
      .spawn(
        { component: Transform, data: { pos: [0, 0, 4] } },
        {
          component: Camera,
          data: {
            fov: 1,
            aspect: 1,
            near: 0.1,
            far: 100,
            antialias: taa ? ANTIALIAS_TAA : ANTIALIAS_NONE,
            tonemap: TONEMAP_ACES_FILMIC,
            exposure: 1,
          },
        },
      )
      .unwrap();
    if (firstImage)
      world.addComponent(camera, { component: CameraView, data: { enabled: true } }).unwrap();
    world
      .spawn({
        component: DirectionalLight,
        data: {
          castShadow: true,
          mapSize: testQuality.shadowMapSize,
          cascadeCount: testQuality.cascadeCount,
          direction: [0, -1, -1],
          intensity: 1,
        },
      })
      .unwrap();
    const source: EquirectAsset = {
      kind: 'equirect',
      width: 8,
      height: 4,
      format: 'rgba32float',
      colorSpace: 'linear',
      data: new Uint8Array(new Float32Array(8 * 4 * 4).fill(1).buffer),
    };
    const mesh = world
      .spawn(
        { component: Transform, data: { pos: [0, 0, 0] } },
        {
          component: MeshFilter,
          data: {
            assetHandle: assets.create(createPrimitiveMesh('cube').unwrap()).unwrap(),
          },
        },
        {
          component: MeshRenderer,
          data: {
            materials: [assets.create(Materials.unlit([0.8, 0.2, 0.1, 1])).unwrap()],
          },
        },
      )
      .unwrap();
    const equirect = assets.create(source).unwrap();
    const attached = renderer.attach(world);
    if (!attached.ok) throw attached.error;
    const lease = attached.value;
    detach = () => lease.dispose();
    const deadline = performance.now() + 90_000;
    const draw = async () => {
      world.update(1 / 60).unwrap();
      if (!renderer) throw new Error('Renderer missing');
      const drawn = renderer.draw({ source: lease, camera: { entityKey: camera } });
      if (!drawn.ok) throw drawn.error;
      const receipt = drawn.value;
      const completed = await receipt.completed;
      if (!completed.ok) throw completed.error;
      return receipt.presentation;
    };
    const installEnvironment = () => {
      world.spawn({ component: Skylight, data: { equirect, intensity: 1 } }).unwrap();
      world
        .spawn({
          component: SkyboxBackground,
          data: { equirect, mode: SKYBOX_MODE_CUBEMAP },
        })
        .unwrap();
    };
    if (firstImage) installEnvironment();

    let baseline = await draw();
    while (baseline !== 'ready' && performance.now() < deadline) {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      baseline = await draw();
    }
    expect(baseline).toBe('ready');
    const acceptedFrameIndex = renderer.inspect().temporal.frameIndex;
    const acceptedPixels = await presentedPixels(canvas);
    expect(
      redMeshPixels(acceptedPixels),
      'initial environment display must contain actual red mesh pixels',
    ).toBeGreaterThan(16);

    if (!firstImage) {
      installEnvironment();
    }
    world.set(mesh, Transform, { pos: [0.2, 0, 0] }).unwrap();
    expect(await draw()).toBe('ready');
    world.set(mesh, Transform, { pos: [0.4, 0, 0] }).unwrap();
    expect(await draw()).toBe('ready');

    const shadow = renderer.inspect().directionalShadow;
    expect(shadow.error, JSON.stringify(shadow)).toBeUndefined();
    if (vfx !== undefined)
      expect(renderer.inspect().featureDiagnostics).toContainEqual(
        expect.objectContaining({
          identity: vfx.feature.identity,
          status: 'active',
          latestError: undefined,
        }),
      );

    if (firstImage) {
      canvas.width = canvas.height = 48;
      expect(await draw()).toBe('ready');
      const resizedPixels = await presentedPixels(canvas);
      expect(renderer.inspect().temporal.coverage).toEqual({ width: 48, height: 48 });
      expect(redMeshPixels(resizedPixels)).toBeGreaterThan(16);

      const generation = renderer.inspect().frame.deviceGeneration;
      if (loseDevice === undefined) throw new Error('Device-loss notification is required');
      loseDevice();
      while (renderer.inspect().state !== 'device-lost' && performance.now() < deadline)
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      expect(renderer.inspect().state).toBe('device-lost');
      expect(lifecycleErrors, JSON.stringify(lifecycleErrors)).toHaveLength(1);
      expect(lifecycleErrors[0]).toMatchObject({
        code: 'device-operation-failed',
        detail: { operation: 'renderer-event', cause: { code: 'device-lost' } },
      });
      const recovered = await renderer.recover();
      if (!recovered.ok) throw recovered.error;
      expect(renderer.inspect().frame.deviceGeneration).toBeGreaterThan(generation);
      expect(await draw()).toBe('ready');
      const recoveredPixels = await presentedPixels(canvas);
      expect(renderer.inspect().temporal.coverage).toEqual({ width: 48, height: 48 });
      expect(redMeshPixels(recoveredPixels)).toBeGreaterThan(16);
    }

    let readyFrames = 0;
    while (readyFrames < 60 && performance.now() < deadline) {
      if ((await draw()) === 'ready') {
        readyFrames++;
      }
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    }
    expect(readyFrames).toBe(60);
    if (taa) {
      expect(renderer.inspect().temporal.frameIndex).toBeGreaterThan(acceptedFrameIndex);
      expect(renderer.inspect().temporal.historyValid).toBe(true);
    }
    if (firstImage) expect(lifecycleErrors).toHaveLength(1);
    expect(errors).toEqual([]);
  } finally {
    detach?.();
    transforms?.();
    await detachVfx?.();
    await renderer?.dispose();
    unsubscribeLifecycle?.();
    navigator.gpu.requestAdapter = originalRequestAdapter;
    canvas.remove();
  }
}, 120_000);
