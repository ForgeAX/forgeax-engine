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
    "src/material-identity.ts",
    "src/embedded/cloud.ts",
    "src/render-assets-cloud.ts",
    "src/render-assets-core.ts",
    "src/render-assets-gpu-texture.ts",
    "src/render-assets-medium-surface.ts",
    "src/render-assets-sdf.ts",
    "src/render-assets-terrain.ts",
    "src/feature-water.ts",
    "src/kernel-frame.ts",
    "src/feature-atmosphere-sky.ts",
    "src/feature-auto-exposure.ts",
    "src/feature-baked-field.ts",
    "src/feature-bloom.ts",
    "src/feature-camera-post-effects.ts",
    "src/feature-capsule-shadow.ts",
    "src/feature-cluster-lod.ts",
    "src/feature-debug-draw.ts",
    "src/feature-decals.ts",
    "src/feature-dof.ts",
    "src/feature-gtao.ts",
    "src/feature-hzb.ts",
    "src/feature-light-shafts.ts",
    "src/feature-dynamic-gi.ts",
    "src/feature-morph-geometry.ts",
    "src/feature-occlusion-cull.ts",
    "src/feature-oit.ts",
    "src/feature-planar-reflection.ts",
    "src/feature-points-lines.ts",
    "src/feature-scene-velocity.ts",
    "src/feature-ssgi.ts",
    "src/feature-ssr.ts",
    "src/feature-sss.ts",
    "src/feature-stereo-xr.ts",
    "src/feature-taa.ts",
    "src/feature-temporal-upscaler.ts",
    "src/feature-vfx.ts",
    "src/feature-vis-buffer.ts",
    "src/feature-vsm.ts",
    "src/feature-volumetric-fog.ts",
    "src/physical-material-registry.ts",
    "src/feature-deferred.ts",
    "src/feature-csm-shadow.ts",
    "src/feature-ibl-pmrem.ts",
    "src/feature-physical-clearcoat.ts",
    "src/feature-physical-sheen.ts",
    "src/feature-physical-anisotropy.ts",
    "src/feature-physical-iridescence.ts",
    "src/feature-physical-transmission.ts",
    "src/feature-physical-hair-eye-cloth.ts"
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
