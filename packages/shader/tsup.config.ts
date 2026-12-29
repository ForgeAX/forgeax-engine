import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { stripWgslComments } from '@forgeax/engine-types';
import { defineConfig } from 'tsup';
import { baseTsupConfig } from '../../config/tsup.base';

export default defineConfig({
  ...baseTsupConfig,
  splitting: true,
  entry: [
    "src/index.ts",
    "src/kernel-wgsl.ts",
    "src/embedded/cloud.ts",
    "src/render-assets-cloud.ts",
    "src/render-assets-core.ts",
    "src/render-assets-gpu-texture.ts",
    "src/render-assets-medium-surface.ts",
    "src/render-assets-sdf.ts",
    "src/render-assets-terrain.ts",
    "src/srp-water.ts",
    "src/kernel-srp.ts",
    "src/srp-atmosphere-sky.ts",
    "src/srp-auto-exposure.ts",
    "src/srp-baked-field.ts",
    "src/srp-bloom.ts",
    "src/srp-camera-post-effects.ts",
    "src/srp-capsule-shadow.ts",
    "src/srp-debug-draw.ts",
    "src/srp-decals.ts",
    "src/srp-dof.ts",
    "src/srp-gtao.ts",
    "src/srp-hzb.ts",
    "src/srp-light-shafts.ts",
    "src/srp-lumen-hwrt.ts",
    "src/srp-morph-geometry.ts",
    "src/srp-occlusion-cull.ts",
    "src/srp-oit.ts",
    "src/srp-planar-reflection.ts",
    "src/srp-points-lines.ts",
    "src/srp-scene-velocity.ts",
    "src/srp-ssgi.ts",
    "src/srp-ssr.ts",
    "src/srp-sss.ts",
    "src/srp-stereo-xr.ts",
    "src/srp-taa.ts",
    "src/srp-tsr.ts",
    "src/srp-vfx.ts",
    "src/srp-vis-buffer.ts",
    "src/srp-vsm.ts",
    "src/srp-volumetric-fog.ts",
    "src/physical-material-registry.ts",
    "src/srp-deferred.ts",
    "src/srp-csm-shadow.ts",
    "src/srp-ibl-pmrem.ts",
    "src/srp-physical-clearcoat.ts",
    "src/srp-physical-sheen.ts",
    "src/srp-physical-anisotropy.ts",
    "src/srp-physical-iridescence.ts",
    "src/srp-physical-transmission.ts",
    "src/srp-physical-hair-eye-cloth.ts"
],
  esbuildPlugins: [{
    name: 'wgsl-source',
    setup(build) {
      build.onLoad({ filter: /\.wgsl\?raw$/ }, async ({ path }) => {
        const source = await readFile(path.slice(0, -4), 'utf8');
        // Keep source lines for GPU diagnostics without shipping composer comments.
        return { contents: stripWgslComments(source), loader: 'text' };
      });
      build.onResolve({ filter: /\.wgsl\?raw$/ }, ({ path, resolveDir }) => ({
        path: resolve(resolveDir, path),
      }));
    },
  }],
  // The internal entries load the root's canonical WGSL assets without bundling duplicate copies.
  external: [
    '@forgeax/engine-codec',
    '@forgeax/engine-shader',
    '@forgeax/engine-types',
    '@webgpu/types',
  ],
});
