import { World } from '@forgeax/engine-ecs';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import { expect, it } from 'vitest';
import { page } from 'vitest/browser';
import {
  type CreateKernelCompatRendererOptions,
  createKernelCompatRenderer,
} from '../createKernelCompatRenderer';
import { buildPcssScene } from './helpers/portable-pcss';

const SIZE = 128;
const FRAMES = 60;

/** Decodes what the page actually shows for the canvas element. */
async function captureCanvas(canvas: HTMLCanvasElement): Promise<Uint8ClampedArray> {
  const shot = await page.elementLocator(canvas).screenshot({ base64: true });
  const base64 = typeof shot === 'string' ? shot : shot.base64;
  const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
  const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
  const surface = new OffscreenCanvas(bitmap.width, bitmap.height);
  const context = surface.getContext('2d');
  if (context === null) throw new Error('2D context unavailable');
  context.drawImage(bitmap, 0, 0);
  return context.getImageData(0, 0, bitmap.width, bitmap.height).data;
}

/** Renders the moving shadowed scene and returns the page's picture of the canvas. */
async function renderMovingScene(options: CreateKernelCompatRendererOptions) {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = SIZE;
  canvas.style.width = canvas.style.height = `${SIZE}px`;
  document.body.append(canvas);
  const created = await createKernelCompatRenderer(canvas, {
    ...options,
    renderPlugins: [standard3dBrowserPlugin()],
  });
  if (!created.ok) {
    canvas.remove();
    throw created.error;
  }
  const { renderer, kernelRenderer } = created.value;
  try {
    const errors: unknown[] = [];
    renderer.subscribe((event) => {
      if (event.kind === 'error') errors.push(event.error);
    });
    const world = new World();
    const { caster } = buildPcssScene(world);
    const lease = renderer.attach(world).unwrap();
    let completed = 0;
    const deadline = Date.now() + 90_000;
    while (completed < FRAMES && Date.now() < deadline) {
      world.set(caster, Transform, { pos: [1 + Math.sin(completed * 0.2), 2.5, 0] }).unwrap();
      propagateTransforms(world);
      world.update(1 / 60).unwrap();
      const receipt = renderer.draw({ source: lease }).unwrap();
      (await receipt.completed).unwrap();
      if (receipt.presentation === 'ready') {
        completed++;
      } else if (receipt.preparationCompleted !== undefined) {
        (await receipt.preparationCompleted).unwrap();
      }
      await new Promise((resolve) =>
        setTimeout(resolve, receipt.presentation === 'ready' ? 0 : 16),
      );
    }
    expect(completed).toBe(FRAMES);
    expect(errors).toEqual([]);
    const pixels = await captureCanvas(canvas);
    lease.dispose();
    return {
      executor: kernelRenderer.kernelBackendKind,
      backend: kernelRenderer.backendKind,
      pixels,
    };
  } finally {
    expect((await renderer.dispose()).ok).toBe(true);
    canvas.remove();
  }
}

it.each([
  ['webgpu', 'webgpu'],
  ['webgl2', 'wgpu-webgl2'],
] as const)(
  'presents the lit ground and the moving shadow from a kernel that owns its %s device',
  {
    timeout: 240_000,
  },
  async (renderBackend, backendKind) => {
    const owned = await renderMovingScene({ renderBackend });
    expect(owned).toMatchObject({ executor: 'rust-wgpu-wasm', backend: backendKind });

    let lit = 0;
    let dark = 0;
    for (let i = 0; i < owned.pixels.length; i += 4) {
      const luma = (owned.pixels[i] ?? 0) + (owned.pixels[i + 1] ?? 0) + (owned.pixels[i + 2] ?? 0);
      if (luma > 300) lit++;
      else if (luma < 120) dark++;
    }
    // The picture must show both the lit ground and the moving caster's shadow.
    expect(lit).toBeGreaterThan((owned.pixels.length / 4) * 0.2);
    expect(dark).toBeGreaterThan(16);
  },
);

it('configures the canvas alpha mode the caller asked for on a kernel-owned WebGPU device', async () => {
  if (!navigator.gpu) throw new Error('WebGPU is required');
  for (const [options, expected] of [
    [{}, 'premultiplied'],
    [{ alpha: false }, 'opaque'],
    [{ surfaceAlphaMode: 'opaque' }, 'opaque'],
  ] as const) {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 16;
    document.body.append(canvas);
    const created = await createKernelCompatRenderer(canvas, {
      renderBackend: 'webgpu',
      ...options,
    });
    if (!created.ok) throw created.error;
    try {
      expect(canvas.getContext('webgpu')?.getConfiguration()?.alphaMode).toBe(expected);
    } finally {
      (await created.value.renderer.dispose()).unwrap();
      canvas.remove();
    }
  }
});

// A GPUDevice the page cannot reach is reclaimed only by collection; a closed renderer must
// return its buffers and textures when it is disposed.
it('destroys the WebGPU device it owns when the renderer is disposed', async () => {
  if (!navigator.gpu) throw new Error('WebGPU is required');
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 16;
  document.body.append(canvas);
  try {
    const created = await createKernelCompatRenderer(canvas, { renderBackend: 'webgpu' });
    if (!created.ok) throw created.error;
    const device = canvas.getContext('webgpu')?.getConfiguration()?.device;
    if (device === undefined) throw new Error('the canvas is not configured');
    (await created.value.renderer.dispose()).unwrap();
    const lost = await Promise.race([
      device.lost.then((info) => info.reason),
      new Promise<string>((resolve) => setTimeout(() => resolve('still-alive'), 2000)),
    ]);
    expect(lost).toBe('destroyed');
  } finally {
    canvas.remove();
  }
});
