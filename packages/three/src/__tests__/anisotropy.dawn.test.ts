import { mkdirSync, writeFileSync } from 'node:fs';
import { WebGPURenderer } from '@forgeax/engine/three';
import { buildEngineShaderTemplateManifest } from '@forgeax/engine-vite-plugin-shader';
import { it } from 'vitest';
import { compactTape } from '../../../runtime/src/__tests__/compact-tape.fixture';
import { offscreenCanvas } from '../../../runtime/src/__tests__/hdr-evidence.fixture';
import { shaderManifestUrl } from '../../../runtime/src/__tests__/shader-manifest-url.fixture';
import { verifyAnisotropyEnvironment, verifyDirectAnisotropy } from './anisotropy.fixture';
import { displayPixels, SIZE } from './render.fixture';

it('renders the Standard anisotropic lobe and isolated environment response on Dawn', {
  timeout: 240000,
}, async () => {
  const surface = offscreenCanvas(SIZE);
  const renderer = new WebGPURenderer({
    canvas: surface.canvas as unknown as OffscreenCanvas,
    forgeax: {
      headless: true,
      bundler: { shaderManifestUrl: shaderManifestUrl(await buildEngineShaderTemplateManifest()) },
    },
  });
  try {
    const directory = 'artifacts/three-compat';
    mkdirSync(directory, { recursive: true });
    const save: Parameters<typeof verifyDirectAnisotropy>[1] = async (name, capture) => {
      writeFileSync(`${directory}/dawn-${name}.rhitape`, compactTape(capture.tape).bytes);
      writeFileSync(`${directory}/dawn-${name}.rgba`, displayPixels(capture));
    };
    await verifyDirectAnisotropy(renderer, save);
    await verifyAnisotropyEnvironment(renderer, save);
  } finally {
    await renderer.dispose();
    surface.destroy();
  }
});
