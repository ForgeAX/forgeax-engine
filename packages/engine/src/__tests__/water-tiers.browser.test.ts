import { type BrowserFrameCompleted, FORGEAX_FRAME_COMPLETED_EVENT } from '@forgeax/engine-app';
import { createApp } from '@forgeax/engine-app/browser';
import { createStandaloneRuntimeAssetBinding } from '@forgeax/engine-types';
import { appWater } from '@forgeax/engine-water/app';
import { expect, it } from 'vitest';
import { waterTiersPlugin } from './water-tiers.fixture';

interface FluidDiagnostic {
  readonly identity: string;
  readonly status: string;
  readonly inspection?: {
    readonly instanceCount?: number;
    readonly activeImpactCount?: number;
    readonly activeZones?: number;
    readonly feature?: {
      readonly activeInstances?: number;
      readonly totalSubstepsDispatched?: number;
      readonly totalRenders?: number;
      readonly instances?: readonly {
        readonly stepCount: number;
        readonly resetRevision: number;
      }[];
    };
  };
}

type Tier = 'local' | 'Engine Worker' | 'split Worker';

// The fluid simulation is render work fed by the World's WaterSystem, which the Water Scene
// plugin reconciles from authored components and catalog assets. Each tier has to carry that
// state to wherever the renderer runs.
async function stepsRipplingWater(tier: Tier): Promise<void> {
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
            { plugins: [waterTiersPlugin], water: appWater, assetRuntimeBinding },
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
                bootstrap: new URL('./water-tiers-bootstrap.ts', import.meta.url),
                startupTimeoutMs: 90_000,
                frameTimeoutMs: 30_000,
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
    const read = async (): Promise<readonly FluidDiagnostic[] | undefined> => {
      if (local !== undefined)
        return local.renderer.inspect().featureDiagnostics as readonly FluidDiagnostic[];
      const identity = remote?.execution.report().world.identity;
      if (!identity || remote?.remoteEval === undefined) throw Error('Missing eval owner');
      const result = (await remote.remoteEval(
        'return await execution.inspectRenderer({ fields: ["featureDiagnostics"] });',
        identity,
      )) as { value?: { featureDiagnostics: readonly FluidDiagnostic[] } };
      return result.value?.featureDiagnostics;
    };
    // The authored assets load after startup, so the simulation starts some frames in.
    let diagnostics = await read();
    const fluidOf = () => diagnostics?.find((entry) => entry.identity === 'water-fluid-simulation');
    for (let attempt = 0; attempt < 60 && fluidOf()?.status !== 'active'; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      diagnostics = await read();
    }
    const fluid = fluidOf();
    expect(fluid?.status, JSON.stringify(diagnostics).slice(0, 400)).toBe('active');
    expect(fluid?.inspection?.instanceCount).toBe(1);
    expect(fluid?.inspection?.feature?.activeInstances).toBe(1);
    expect(fluid?.inspection?.feature?.totalSubstepsDispatched).toBeGreaterThan(0);
    // The body's cooked WaterInfo meshes are loaded by GUID; the capture needs them wherever
    // the renderer runs.
    const info = diagnostics?.find((entry) => entry.identity === 'water-info-texture');
    expect(info?.status, JSON.stringify(info).slice(0, 600)).toBe('active');
    expect(info?.inspection?.activeZones).toBeGreaterThanOrEqual(1);
    expect(info?.inspection?.feature?.totalRenders).toBeGreaterThan(0);
    // The fixture bumps the reset revision every two seconds from the thread that owns gameplay;
    // each one has to restart the simulation wherever the renderer runs.
    const revision = fluid?.inspection?.feature?.instances?.[0]?.resetRevision ?? 0;
    const revisionNow = async () =>
      (await read())?.find((entry) => entry.identity === 'water-fluid-simulation')?.inspection
        ?.feature?.instances?.[0]?.resetRevision ?? 0;
    await expect
      .poll(revisionNow, { timeout: 30_000, interval: 500 })
      .toBeGreaterThan(revision + 1);
    const substepsNow = async () =>
      (await read())?.find((entry) => entry.identity === 'water-fluid-simulation')?.inspection
        ?.feature?.totalSubstepsDispatched ?? -1;
    // Gameplay enqueues impulses on its own World; the World that steps the fluid keeps stepping.
    const substeps = await substepsNow();
    await expect
      .poll(substepsNow, { timeout: 30_000, interval: 500 })
      .toBeGreaterThan(Math.max(substeps, 0) + 2);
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

// In the split case the render Worker's World reconciles its own water system from the
// replicated authored rows; the diagnostics read here come from that Worker.
it.each(['local', 'Engine Worker', 'split Worker'] as const)(
  'steps a rippling water body with %s execution',
  stepsRipplingWater,
  180_000,
);
