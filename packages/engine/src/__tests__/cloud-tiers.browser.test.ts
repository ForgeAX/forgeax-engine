import { type BrowserFrameCompleted, FORGEAX_FRAME_COMPLETED_EVENT } from '@forgeax/engine-app';
import { createApp } from '@forgeax/engine-app/browser';
import { cloudSyncPlugin } from '@forgeax/engine-render/cloud';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { createStandaloneRuntimeAssetBinding } from '@forgeax/engine-types';
import { expect, it } from 'vitest';
import { EngineContent, SIMPLE_VOLUMETRIC_CLOUD_PRESETS } from '../content/index';
import { cloudTiersPlugin } from './cloud-tiers.fixture';

interface FeatureDiagnostic {
  readonly identity: string;
  readonly status: string;
  readonly inspection?: {
    readonly active?: boolean;
    readonly issue?: unknown;
    readonly feature?: {
      readonly views: Readonly<
        Record<
          string,
          {
            readonly frame: number;
            readonly materialGuid?: string;
            readonly instanceGuid?: string;
            readonly materialValues: Readonly<Record<string, unknown>>;
          }
        >
      >;
    };
  };
}

type Tier = 'local' | 'Engine Worker' | 'split Worker';

// The cloud layer is authored as a component with a prepared material. Each tier has to carry
// both to wherever the renderer runs.
async function rendersCloudLayer(tier: Tier): Promise<void> {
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
  // The Browser test project serves its cooked Catalog under this scope.
  const assetRuntimeBinding = createStandaloneRuntimeAssetBinding('browser-tests');
  const bundler = { shaderManifestUrl: new URL('/shaders/manifest.json', location.href).href };
  const local =
    tier === 'local'
      ? (
          await createApp(
            canvas,
            {
              plugins: [cloudTiersPlugin],
              renderPlugins: [standard3dBrowserPlugin(), cloudSyncPlugin],
              assetRuntimeBinding,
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
              assetRuntimeBinding,
              execution: {
                workers: { engine: true, render: tier === 'split Worker', kernels: false },
                bootstrap: new URL('./cloud-tiers-bootstrap.ts', import.meta.url),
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
    await expect.poll(() => completed, { timeout: 45_000 }).toBeGreaterThanOrEqual(60);
    const read = async (): Promise<readonly FeatureDiagnostic[] | undefined> => {
      if (local !== undefined)
        return local.renderer.inspect().featureDiagnostics as readonly FeatureDiagnostic[];
      const identity = remote?.execution.report().world.identity;
      if (!identity || remote?.remoteEval === undefined) throw Error('Missing eval owner');
      const result = (await remote.remoteEval(
        'return await execution.inspectRenderer({ fields: ["featureDiagnostics"] });',
        identity,
      )) as { value?: { featureDiagnostics: readonly FeatureDiagnostic[] } };
      return result.value?.featureDiagnostics;
    };
    // The layer is added once its material is prepared, so it renders some frames in.
    let diagnostics = await read();
    const cloudOf = () => diagnostics?.find((entry) => entry.identity === 'kernel.cloud-layer');
    for (let attempt = 0; attempt < 60 && cloudOf()?.status !== 'active'; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      diagnostics = await read();
    }
    expect(cloudOf()?.status, JSON.stringify(cloudOf()).slice(0, 800)).toBe('active');
    const view = Object.values(cloudOf()?.inspection?.feature?.views ?? {})[0];
    expect(view?.frame).toBeGreaterThan(0);
    expect(view?.materialGuid).toBe(EngineContent.clouds.material);
    expect(view?.instanceGuid).toBe(EngineContent.clouds.stratocumulus);
    expect(view?.materialValues.coverage).toBe(
      SIMPLE_VOLUMETRIC_CLOUD_PRESETS.stratocumulus.coverage,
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

// In the split case the layer and its material reach the render Worker by replication; the
// diagnostics read here come from that Worker.
it.each(['local', 'Engine Worker', 'split Worker'] as const)(
  'renders a cloud layer with %s execution',
  rendersCloudLayer,
  180_000,
);
