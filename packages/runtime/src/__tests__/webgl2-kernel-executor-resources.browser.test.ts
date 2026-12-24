import { createWorldContext, World } from '@forgeax/engine-ecs';
import { createPrimitiveMesh } from '@forgeax/engine-geometry';
import { Camera, Materials, MeshFilter, MeshRenderer } from '@forgeax/engine-render';
import { scenePlugin, Transform } from '@forgeax/engine-scene';
import type { TextureAsset } from '@forgeax/engine-types';
import { expect, it } from 'vitest';
import { page } from 'vitest/browser';
import {
  type CreateKernelCompatRendererOptions,
  createKernelCompatRenderer,
} from '../createKernelCompatRenderer';
import { testAssets } from './helpers/runtime-assets';

const SIZE = 128;

const EXECUTORS = [
  ['a kernel-owned WebGL2 device', 'rust-wgpu-wasm', { renderBackend: 'webgl2' }],
  ['a kernel-owned WebGPU device', 'rust-wgpu-wasm', { renderBackend: 'webgpu' }],
] as const satisfies readonly (readonly [string, string, CreateKernelCompatRendererOptions])[];

function paint(context: CanvasRenderingContext2D, top: string, bottom: string) {
  const { width, height } = context.canvas;
  context.fillStyle = top;
  context.fillRect(0, 0, width, height / 2);
  context.fillStyle = bottom;
  context.fillRect(0, height / 2, width, height / 2);
}

/** A full-view quad scene on the requested executor, with the page's view of its canvas. */
async function createHarness(executor: string, options: CreateKernelCompatRendererOptions) {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = SIZE;
  canvas.style.width = canvas.style.height = `${SIZE}px`;
  document.body.append(canvas);
  const created = await createKernelCompatRenderer(canvas, options);
  if (!created.ok) {
    canvas.remove();
    throw created.error;
  }
  const { renderer, assets, kernelRenderer } = created.value;
  expect(kernelRenderer.kernelBackendKind).toBe(executor);
  const errors: unknown[] = [];
  renderer.subscribe((event) => {
    if (event.kind === 'error') errors.push(event.error);
  });
  const world = new World({ assets });
  const owner = await createWorldContext(world, [scenePlugin()]);
  const cameraEntity = world
    .spawn(
      { component: Transform, data: { pos: [0, 0, 3] } },
      {
        component: Camera,
        data: {
          fov: Math.PI / 3,
          aspect: 1,
          near: 0.1,
          far: 10,
          antialias: 0,
          bloom: 0,
          tonemap: 0,
          clearColor: [0, 0, 0, 1],
        },
      },
    )
    .unwrap();
  const camera = cameraEntity;
  const lease = renderer.attach(world).unwrap();
  const mesh = testAssets(world).create(createPrimitiveMesh('quad').unwrap()).unwrap();
  return {
    renderer,
    kernelRenderer,
    world,
    assets,
    camera,
    errors,
    mesh,
    spawnQuad(material: Parameters<ReturnType<typeof testAssets>['create']>[0]) {
      return world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 0], scale: [3, 3, 1] } },
          { component: MeshFilter, data: { assetHandle: mesh } },
          {
            component: MeshRenderer,
            data: { materials: [testAssets(world).create(material).unwrap()] },
          },
        )
        .unwrap();
    },
    /** Completes `count` presented frames, waiting out pipeline preparation. */
    async draw(count: number) {
      for (let done = 0, attempt = 0; done < count; attempt++) {
        if (attempt > count + 600) throw new Error('frames did not become ready');
        world.update(1 / 60).unwrap();
        const receipt = renderer.draw({ source: lease }).unwrap();
        if (receipt.preparationCompleted !== undefined)
          (await receipt.preparationCompleted).unwrap();
        (await receipt.completed).unwrap();
        if (receipt.presentation === 'ready') done++;
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    },
    async pixels(): Promise<Uint8ClampedArray> {
      const shot = await page.elementLocator(canvas).screenshot({ base64: true });
      const base64 = typeof shot === 'string' ? shot : shot.base64;
      const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
      const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
      const surface = new OffscreenCanvas(SIZE, SIZE);
      const context = surface.getContext('2d');
      if (context === null) throw new Error('2D context unavailable');
      context.drawImage(bitmap, 0, 0, SIZE, SIZE);
      return context.getImageData(0, 0, SIZE, SIZE).data;
    },
    async dispose() {
      lease.dispose();
      expect((await renderer.dispose()).ok).toBe(true);
      await owner.fiber.dispose();
      canvas.remove();
    },
  };
}

function sample(data: Uint8ClampedArray, x: number, y: number): number[] {
  return [...data.slice((y * SIZE + x) * 4, (y * SIZE + x) * 4 + 3)];
}

const isRed = (c: number[]) => (c[0] ?? 0) > 200 && (c[1] ?? 0) < 60 && (c[2] ?? 0) < 60;
const isBlue = (c: number[]) => (c[2] ?? 0) > 200 && (c[0] ?? 0) < 60 && (c[1] ?? 0) < 60;
const isGreen = (c: number[]) => (c[1] ?? 0) > 200 && (c[0] ?? 0) < 60 && (c[2] ?? 0) < 60;
const isBlack = (c: number[]) => c.every((value) => value < 40);

/** A playing video fed by a 2D canvas; the WebGL2 backend copies it for ordinary slots. */
async function liveVideo(size: number, top: string, bottom: string) {
  const producer = document.createElement('canvas');
  producer.width = producer.height = size;
  const context = producer.getContext('2d');
  if (context === null) throw new Error('2D context unavailable');
  paint(context, top, bottom);
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.srcObject = producer.captureStream(60);
  document.body.append(video);
  await video.play();
  await expect.poll(() => video.readyState >= 2 && video.videoWidth > 0).toBe(true);
  return {
    video,
    /** Captured streams only emit frames when the producing canvas is painted. */
    repaint: () => paint(context, top, bottom),
    remove: () => video.remove(),
  };
}

it.each(EXECUTORS)(
  'samples, replaces and releases an imported external texture on %s',
  {
    timeout: 180_000,
  },
  async (_route, executor, options) => {
    const h = await createHarness(executor, options);
    const first = await liveVideo(64, '#ff0000', '#0000ff');
    // A different extent forces a new copy surface, so the borrowed view itself is replaced.
    const second = await liveVideo(32, '#00ff00', '#00ff00');
    try {
      const handle = (
        await h.renderer.importTexture({ kind: 'video', source: first.video })
      ).unwrap();
      const entity = h.spawnQuad(
        Materials.unlit([1, 1, 1, 1], { baseColorTexture: { source: handle.source } }),
      );
      await h.draw(60);
      await expect
        .poll(async () => {
          first.repaint();
          await h.draw(1);
          const data = await h.pixels();
          const halves = [sample(data, 64, 40), sample(data, 64, 88)];
          return halves.some(isRed) && halves.some(isBlue);
        })
        .toBe(true);

      (await handle.replace({ kind: 'video', source: second.video })).unwrap();
      await expect
        .poll(async () => {
          second.repaint();
          await h.draw(1);
          const data = await h.pixels();
          return isGreen(sample(data, 64, 40)) && isGreen(sample(data, 64, 88));
        })
        .toBe(true);

      expect(h.errors).toEqual([]);
      h.world.despawn(entity).unwrap();
      handle.release().unwrap();
      await h.draw(4);
      expect(isBlack(sample(await h.pixels(), 64, 64))).toBe(true);
      // The material asset outlives its entity, so the renderer reports the released binding once.
      expect(h.errors).toMatchObject([
        {
          code: 'external-texture-state-invalid',
          detail: { operation: 'bind', reason: 'released' },
        },
      ]);
    } finally {
      first.remove();
      second.remove();
      await h.dispose();
    }
  },
);

it.each(EXECUTORS)(
  'redraws a mesh from indices updated in place on %s',
  {
    timeout: 180_000,
  },
  async (_route, executor, options) => {
    const h = await createHarness(executor, options);
    try {
      h.spawnQuad(Materials.unlit([0, 1, 0, 1]));
      await h.draw(60);
      const countGreen = (data: Uint8ClampedArray) => {
        let green = 0;
        for (let y = 0; y < SIZE; y++)
          for (let x = 0; x < SIZE; x++) if (isGreen(sample(data, x, y))) green++;
        return green;
      };
      const before = countGreen(await h.pixels());
      expect(before).toBeGreaterThan(SIZE * SIZE * 0.5);

      // Collapse the leading indices onto vertex 0: whichever index width the mesh uses, at
      // least its first triangle becomes degenerate while the buffer keeps its size.
      const updated = h.kernelRenderer.host.renderer.updateMeshIndices(
        `ecs:${Number(h.mesh)}`,
        new Uint8Array(12),
        0,
      );
      expect(updated).toEqual({ ok: true, value: true });
      await h.draw(4);
      const after = countGreen(await h.pixels());
      expect(after).toBeLessThanOrEqual(before * 0.55);
      expect(h.errors).toEqual([]);
    } finally {
      await h.dispose();
    }
  },
);

/** A 2x2x2 colour LUT that swaps red and blue. */
function channelSwapLut(): TextureAsset {
  const values = new Uint16Array(2 * 2 * 2 * 4);
  for (let index = 0; index < 8; index++) {
    values.set(
      [index & 4 ? 0x3c00 : 0, index & 2 ? 0x3c00 : 0, index & 1 ? 0x3c00 : 0, 0x3c00],
      index * 4,
    );
  }
  return {
    kind: 'texture',
    shape: { viewDimension: '3d', extent: { width: 2, height: 2, depth: 2 } },
    format: 'rgba16float',
    colorSpace: 'linear',
    mips: { kind: 'none' },
    data: new Uint8Array(values.buffer),
  };
}

it.each(EXECUTORS)(
  'grades through a 3D colour LUT on %s',
  {
    timeout: 180_000,
  },
  async (_route, executor, options) => {
    const h = await createHarness(executor, options);
    try {
      h.spawnQuad(Materials.unlit([1, 0, 0, 1]));
      await h.draw(8);
      expect(isRed(sample(await h.pixels(), 64, 64))).toBe(true);

      const lut = testAssets(h.world).create(channelSwapLut()).unwrap();
      h.world.set(h.camera, Camera, { colorLut: lut }).unwrap();
      await h.draw(8);
      expect(isBlue(sample(await h.pixels(), 64, 64))).toBe(true);
      expect(h.errors).toEqual([]);
    } finally {
      await h.dispose();
    }
  },
);

/** The fixture material whose `videoTexture` parameter is a `texture_external` slot. */
const EXTERNAL_SLOT_MATERIAL_GUID = '4b9e0c51-2f63-4d8a-9a57-6c1e2d7f0a31';

/** A 16x16 texture on `device` whose top and bottom halves are two colours. */
function halvesTexture(
  device: GPUDevice,
  top: readonly number[],
  bottom: readonly number[],
  usage = GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
): GPUTexture {
  const texture = device.createTexture({ size: [16, 16], format: 'rgba8unorm', usage });
  if ((usage & GPUTextureUsage.COPY_DST) === 0) return texture;
  const bytes = new Uint8Array(16 * 16 * 4);
  for (let y = 0; y < 16; y++)
    for (let x = 0; x < 16; x++) bytes.set([...(y < 8 ? top : bottom), 255], (y * 16 + x) * 4);
  device.queue.writeTexture({ texture }, bytes, { bytesPerRow: 64 }, { width: 16, height: 16 });
  return texture;
}

it('samples, replaces and releases a caller GPUTexture on a kernel-owned WebGPU device', {
  timeout: 180_000,
}, async () => {
  const h = await createHarness('rust-wgpu-wasm', {
    renderBackend: 'webgpu',
  });
  try {
    const native = h.renderer.nativeDevice().unwrap();
    expect(native).toBeInstanceOf(GPUDevice);
    const first = halvesTexture(native, [255, 0, 0], [0, 0, 255]);
    const handle = (
      await h.renderer.importTexture({ kind: 'gpu-texture', texture: first })
    ).unwrap();
    const entity = h.spawnQuad(
      Materials.unlit([1, 1, 1, 1], { baseColorTexture: { source: handle.source } }),
    );
    await h.draw(60);
    const halves = await h.pixels();
    expect([sample(halves, 64, 40), sample(halves, 64, 88)].some(isRed)).toBe(true);
    expect([sample(halves, 64, 40), sample(halves, 64, 88)].some(isBlue)).toBe(true);

    // A texture_external slot samples the same kernel-bound texture on this route.
    h.world.despawn(entity).unwrap();
    h.assets.configurePackIndex('/__external-texture-material/pack-index.json');
    const slotMaterial = h.assets.parseGuid(EXTERNAL_SLOT_MATERIAL_GUID);
    const loadedSlot = (await h.assets.load(slotMaterial, 'material')).unwrap();
    const slotInstance = h.assets.copy(loadedSlot).unwrap();
    h.assets.update(slotInstance, { values: { videoTexture: { source: handle.source } } }).unwrap();
    const slotEntity = h.world
      .spawn(
        { component: Transform, data: { pos: [0, 0, 0], scale: [3, 3, 1] } },
        { component: MeshFilter, data: { assetHandle: h.mesh } },
        { component: MeshRenderer, data: { materials: [slotInstance] } },
      )
      .unwrap();
    await h.draw(60);
    const slot = await h.pixels();
    expect([sample(slot, 64, 40), sample(slot, 64, 88)].some(isRed)).toBe(true);
    expect([sample(slot, 64, 40), sample(slot, 64, 88)].some(isBlue)).toBe(true);

    const second = halvesTexture(native, [0, 255, 0], [0, 255, 0]);
    (await handle.replace({ kind: 'gpu-texture', texture: second })).unwrap();
    await h.draw(4);
    const replaced = await h.pixels();
    expect(isGreen(sample(replaced, 64, 40)) && isGreen(sample(replaced, 64, 88))).toBe(true);

    const foreign = await (await navigator.gpu.requestAdapter())?.requestDevice();
    if (foreign === undefined) throw new Error('second GPUDevice unavailable');
    const wrongDevice = await h.renderer.importTexture({
      kind: 'gpu-texture',
      texture: halvesTexture(foreign, [255, 0, 0], [255, 0, 0]),
    });
    expect(wrongDevice.ok ? undefined : wrongDevice.error).toMatchObject({
      code: 'external-texture-invalid',
      detail: { operation: 'import', reason: 'device-mismatch' },
    });
    foreign.destroy();
    const unsampleable = await h.renderer.importTexture({
      kind: 'gpu-texture',
      texture: halvesTexture(native, [0, 0, 0], [0, 0, 0], GPUTextureUsage.COPY_SRC),
    });
    expect(unsampleable.ok ? undefined : unsampleable.error.detail).toMatchObject({
      reason: 'usage',
    });

    expect(h.errors).toEqual([]);
    h.world.despawn(slotEntity).unwrap();
    handle.release().unwrap();
    await h.draw(4);
    expect(isBlack(sample(await h.pixels(), 64, 64))).toBe(true);
    // The engine binds the caller's textures and never destroys them.
    first.destroy();
    second.destroy();
  } finally {
    await h.dispose();
  }
});
