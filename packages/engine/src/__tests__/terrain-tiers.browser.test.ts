import { type BrowserFrameCompleted, FORGEAX_FRAME_COMPLETED_EVENT } from '@forgeax/engine-app';
import { createApp } from '@forgeax/engine-app/browser';
import { expect, it } from 'vitest';
import { page } from 'vitest/browser';
import { terrainTiersAssetDecoders, terrainTiersPlugin } from './terrain-tiers.fixture';

type Tier = 'local' | 'Engine Worker' | 'split Worker';

// A Terrain asset names its grid meshes, layer and section materials and textures by handle.
// Each tier has to carry that closure to wherever the renderer runs.
async function rendersTerrain(tier: Tier): Promise<void> {
  let completed = 0;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 128;
  canvas.style.width = canvas.style.height = '128px';
  canvas.setAttribute('data-forgeax-render-width-limit', '128');
  canvas.setAttribute('data-forgeax-render-height-limit', '128');
  canvas.addEventListener(FORGEAX_FRAME_COMPLETED_EVENT, (event) => {
    if ((event as CustomEvent<BrowserFrameCompleted>).detail.presentation === 'ready') completed++;
  });
  document.body.append(canvas);
  const bundler = { shaderManifestUrl: new URL('/shaders/manifest.json', location.href).href };
  const app = (
    tier === 'local'
      ? await createApp(
          canvas,
          {
            plugins: [terrainTiersPlugin],
            assetDecoderMode: 'explicit',
            assetDecoders: terrainTiersAssetDecoders,
          },
          bundler,
        )
      : await createApp(
          canvas,
          {
            execution: {
              workers: { engine: true, render: tier === 'split Worker', kernels: false },
              bootstrap: new URL('./terrain-tiers-bootstrap.ts', import.meta.url),
              assetCatalog: { url: 'data:application/json,[]' },
              startupTimeoutMs: 90_000,
            },
          },
          bundler,
        )
  ).unwrap();
  const errors: unknown[] = [];
  const removeErrors = app.onError((cause) => errors.push(cause));
  try {
    app.start().unwrap();
    await expect.poll(() => completed, { timeout: 60_000 }).toBeGreaterThanOrEqual(60);
    const centre = async (): Promise<number[]> => {
      const shot = await page.elementLocator(canvas).screenshot({ base64: true });
      const binary = atob(typeof shot === 'string' ? shot : shot.base64);
      const bitmap = await createImageBitmap(
        new Blob([Uint8Array.from(binary, (value) => value.charCodeAt(0))], { type: 'image/png' }),
      );
      const image = new OffscreenCanvas(bitmap.width, bitmap.height);
      const context = image.getContext('2d');
      if (context === null) throw new Error('Missing screenshot decoder');
      context.drawImage(bitmap, 0, 0);
      const color = context.getImageData(bitmap.width >> 1, bitmap.height >> 1, 1, 1).data;
      bitmap.close();
      return Array.from(color);
    };
    // The camera looks straight down at the terrain; without it the picture is the blue clear.
    let color = await centre();
    for (let attempt = 0; attempt < 20 && (color[0] ?? 0) < 128; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      color = await centre();
    }
    expect(color[0], JSON.stringify(color)).toBeGreaterThan(128);
    expect(color[2], JSON.stringify(color)).toBeLessThan(64);
    if (tier === 'split Worker') {
      // The render Worker reports every published asset its registry refused.
      const identity = app.execution.report().world.identity;
      if (!identity || app.remoteEval === undefined) throw Error('Missing eval owner');
      const inspected = (await app.remoteEval(
        'return await execution.inspectRenderer({ fields: ["receivedAssets"] });',
        identity,
      )) as { value?: { receivedAssets?: { refused: readonly unknown[] } } };
      expect(inspected.value?.receivedAssets?.refused, JSON.stringify(inspected)).toEqual([]);
    }
    expect(errors).toEqual([]);
  } finally {
    removeErrors();
    try {
      (await app.dispose()).unwrap();
    } finally {
      canvas.remove();
    }
  }
}

// In the split case the terrain and its closure reach the render Worker by replication.
it.each(['local', 'Engine Worker', 'split Worker'] as const)(
  'renders a Terrain with %s execution',
  rendersTerrain,
  180_000,
);
