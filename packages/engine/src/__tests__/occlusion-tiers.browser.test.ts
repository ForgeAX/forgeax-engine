import { type BrowserFrameCompleted, FORGEAX_FRAME_COMPLETED_EVENT } from '@forgeax/engine-app';
import { createApp } from '@forgeax/engine-app/browser';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { expect, it } from 'vitest';
import {
  OCCLUSION_TIERS_HIDDEN,
  OCCLUSION_TIERS_OBJECTS,
  occlusionTiersPlugin,
} from './occlusion-tiers.fixture';

type Tier = 'local' | 'Engine Worker' | 'split Worker';
interface Counts {
  readonly culledCount: number;
  readonly visibleCount: number;
}

// `rendering.gpuOcclusion` is the app-facing switch. Each tier has to carry it to wherever the
// renderer runs, and that renderer's GPU test has to leave the hidden boxes undrawn.
async function cullsHiddenBoxes(tier: Tier): Promise<void> {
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
  const configuration = { settings: { rendering: { gpuOcclusion: true } } };
  const local =
    tier === 'local'
      ? (
          await createApp(
            canvas,
            {
              plugins: [occlusionTiersPlugin],
              configuration,
              renderPlugins: [standard3dBrowserPlugin()],
            },
            bundler,
          )
        ).unwrap()
      : undefined;
  const remote =
    local === undefined
      ? (
          await createApp(
            canvas,
            {
              configuration,
              renderPlugins: [standard3dBrowserPlugin()],
              execution: {
                workers: { engine: true, render: tier === 'split Worker', kernels: false },
                bootstrap: new URL('./occlusion-tiers-bootstrap.ts', import.meta.url),
                assetCatalog: { url: 'data:application/json,[]' },
                startupTimeoutMs: 90_000,
              },
            },
            bundler,
          )
        ).unwrap()
      : undefined;
  const app = local ?? remote;
  if (app === undefined) throw Error('Missing app');
  const errors: unknown[] = [];
  const removeErrors = app.onError((cause) => errors.push(cause));
  try {
    app.start().unwrap();
    await expect.poll(() => completed, { timeout: 60_000 }).toBeGreaterThanOrEqual(60);
    const read = async (): Promise<{ counts?: Counts; gpuOcclusion?: boolean }> => {
      if (local !== undefined) {
        const inspection = local.renderer.inspect();
        return {
          counts: inspection.lodOcclusion,
          gpuOcclusion: inspection.profile.gpuOcclusion,
        };
      }
      const identity = remote?.execution.report().world.identity;
      if (!identity || remote?.remoteEval === undefined) throw Error('Missing eval owner');
      const result = (await remote.remoteEval(
        'return await execution.inspectRenderer({ fields: ["lodOcclusion", "profile"] });',
        identity,
      )) as { value?: { lodOcclusion?: Counts; profile?: { gpuOcclusion?: boolean } } };
      return {
        counts: result.value?.lodOcclusion,
        gpuOcclusion: result.value?.profile?.gpuOcclusion,
      };
    };
    // Asking for the counts is what makes a following frame read them back.
    let seen = await read();
    for (
      let attempt = 0;
      attempt < 40 && seen.counts?.culledCount !== OCCLUSION_TIERS_HIDDEN;
      attempt++
    ) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      seen = await read();
    }
    expect(seen.gpuOcclusion, JSON.stringify(seen)).toBe(true);
    expect(seen.counts?.culledCount, JSON.stringify(seen)).toBe(OCCLUSION_TIERS_HIDDEN);
    expect(seen.counts?.visibleCount, JSON.stringify(seen)).toBe(
      OCCLUSION_TIERS_OBJECTS - OCCLUSION_TIERS_HIDDEN,
    );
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

it.each(['local', 'Engine Worker', 'split Worker'] as const)(
  'gpuOcclusion leaves the hidden boxes undrawn with %s execution',
  cullsHiddenBoxes,
  180_000,
);
