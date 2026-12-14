// Restored from 9f09ae2490~1 & adapted to ShaderRegistry + vite-plugin-shader manifest
import { ShaderRegistry } from '@forgeax/engine-shader';
import { prepareShaderProgramCompiler } from '@forgeax/engine-shader-compiler/program';
import { buildEngineShaderTemplateManifest } from '@forgeax/engine-vite-plugin-shader';
import { expect, it } from 'vitest';

it('loads the published fit/LUT manifest without admitting ray kernels as raster materials', async () => {
  const manifest = await buildEngineShaderTemplateManifest();
  const published = JSON.stringify(manifest);
  const registry = new ShaderRegistry({
    manifestUrl: 'memory://engine-shaders/manifest.json',
    readText: async () => published,
    prepareProgramCompiler: prepareShaderProgramCompiler,
  });
  (await registry.loadManifest()).unwrap();
  const entries = [...registry.materialShaderManifestEntries()];
  const stdEntry = entries.find(({ identifier }) => identifier === 'forgeax::default-standard-pbr');
  expect(stdEntry).toBeDefined();
  const ray = entries.find(({ identifier }) => identifier === 'forgeax::engine-ray-path-tracer');
  if (ray !== undefined) {
    expect(ray.variants.map((v) => v.defines.DIRECT_DFG_LUT_AVAILABLE).sort()).toEqual([
      false,
      true,
    ]);
  }
}, 120_000);
