import { mkdirSync, writeFileSync } from 'node:fs';
import { kernelDeviceRecorder } from '@forgeax/engine-rhi-debug';
import { buildEngineShaderTemplateManifest } from '@forgeax/engine-vite-plugin-shader';
import { afterAll, beforeAll, it } from 'vitest';
import { createKernelCompatRenderer } from '../createKernelCompatRenderer';
import { verifyPaged2d } from './paged-2d.fixture';
import { shaderManifestUrl } from './shader-manifest-url.fixture';

let url: string;
beforeAll(async () => {
  url = shaderManifestUrl(await buildEngineShaderTemplateManifest());
}, 120_000);
afterAll(() => URL.revokeObjectURL(url));

it.each([
  'sprite-fold',
  'sprite-instances',
  'instances',
  'tilemap',
] as const)('qualifies 512 %s elements, atlas edits and shrink through 60 native frames', async (kind) => {
  const recording = kernelDeviceRecorder();
  const host = await createKernelCompatRenderer(null, {
    width: 128,
    height: 64,
    gpuDeviceObserver: recording.observer,
    bundler: { shaderManifestUrl: url },
  });
  if (!host.ok) throw new Error(JSON.stringify(host.error));
  const directory = `artifacts/webgl2-basics/dawn-${kind}`;
  mkdirSync(directory, { recursive: true });
  try {
    await verifyPaged2d(
      host.value.renderer,
      host.value.assets,
      recording.recorder,
      kind,
      async (name, tape, pixels) => {
        writeFileSync(`${directory}/${name}.rhitape`, tape.bytes);
        writeFileSync(`${directory}/${name}.rgba16f`, pixels);
      },
    );
  } finally {
    await host.value.renderer.dispose();
    await recording.dispose();
  }
}, 120_000);
