import { mkdirSync, writeFileSync } from 'node:fs';
import * as webgpu from '@forgeax/engine-rhi-webgpu';
import { buildEngineShaderTemplateManifest } from '@forgeax/engine-vite-plugin-shader';
import { afterAll, expect, it } from 'vitest';
import { createKernelCompatRenderer } from '../createKernelCompatRenderer';
import { offscreenCanvas } from './hdr-evidence.fixture';
import { observeNativeDeviceRequests } from './native-device-work.fixture';
import { shaderManifestUrl } from './shader-manifest-url.fixture';
import {
  assertTranslucentFog,
  expectedPanePixel,
  expectedWallPixel,
  sampleTranslucentFog,
  TRANSLUCENT_FOG_SIZE,
  type TranslucentFogPath,
  wallDepthFoggedPanePixel,
} from './translucent-fog.fixture';

const manifestUrl = shaderManifestUrl(await buildEngineShaderTemplateManifest());
const directory = process.env.FORGEAX_TRANSLUCENT_FOG_DIR ?? 'artifacts/translucent-fog/dawn';
const TOLERANCE = 0.03;

// The four live Worlds share only the renderer, while sampleTranslucentFog
// restores profile and disposes leases.
const nativeDevices = observeNativeDeviceRequests();
async function createFogHost() {
  const target = offscreenCanvas(TRANSLUCENT_FOG_SIZE);
  const host = await createKernelCompatRenderer(target.canvas, {
    rhi: webgpu.rhi,
    surfaceAlphaMode: 'premultiplied',
    bundler: { shaderManifestUrl: manifestUrl },
  });
  if (!host.ok) throw new Error(JSON.stringify(host.error));
  return { target, host };
}
let sharedHost: ReturnType<typeof createFogHost> | undefined;
afterAll(async () => {
  try {
    if (sharedHost === undefined) return;
    const { target, host } = await sharedHost;
    (await host.value.renderer.dispose()).unwrap();
    target.destroy();
    nativeDevices.assertMaximum(2);
  } finally {
    nativeDevices.restore();
  }
});

it.each([
  ['forward', 'unlit'],
  ['deferred', 'unlit'],
  ['forward', 'standard'],
  ['deferred', 'standard'],
] as const)(
  'fogs a %s %s translucent pane at its own depth',
  {
    timeout: 180_000,
  },
  async (path: TranslucentFogPath, material) => {
    sharedHost ??= createFogHost();
    const { host } = await sharedHost;
    mkdirSync(directory, { recursive: true });
    const sample = await sampleTranslucentFog(host.value.renderer, {
      path,
      material,
    });
    assertTranslucentFog(sample);
    const falsifier = wallDepthFoggedPanePixel();
    const falsifierGap = Math.max(
      ...[0, 1, 2].map((channel) =>
        Math.abs((sample.pane[channel] ?? 0) - (falsifier[channel] ?? 0)),
      ),
    );
    expect(falsifierGap).toBeGreaterThan(TOLERANCE * 4);
    writeFileSync(
      `${directory}/${path}-${material}-evidence.json`,
      JSON.stringify(
        {
          backend: 'dawn',
          live: { pane: sample.pane, wall: sample.wall },
          expected: {
            pane: expectedPanePixel(),
            wall: expectedWallPixel(),
            wallDepthFoggedPane: falsifier,
          },
        },
        null,
        2,
      ),
    );
  },
);
