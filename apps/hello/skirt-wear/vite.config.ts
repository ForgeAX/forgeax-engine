import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createMaterialPackCooker,
  createTextureGeneratorPackCooker,
} from '@forgeax/engine-shader-compiler';
import { createStandaloneRuntimeAssetBinding } from '@forgeax/engine-types';
import { pluginPack, reloadAssetHost } from '@forgeax/engine-vite-plugin-pack';
import { forgeaxShader } from '@forgeax/engine-vite-plugin-shader';
import { defineConfig } from 'vite';

const here = dirname(fileURLToPath(import.meta.url));
const monorepoRoot = resolve(here, '..', '..', '..');
const runtimeBinding = createStandaloneRuntimeAssetBinding('hello-skirt-wear');

export default defineConfig({
  plugins: [
    forgeaxShader() as never,
    pluginPack({
      runtimeBinding,
      producerReadiness: 'on-demand',
      refresh: reloadAssetHost(),
      roots: [resolve(here, 'assets/skirt.pack.ts')],
      cookers: [
        createTextureGeneratorPackCooker([resolve(here, 'assets')]),
        createMaterialPackCooker([resolve(here, 'assets')]),
      ],
    }),
  ],
  server: {
    host: true,
    port: 5204,
    strictPort: true,
    fs: { allow: [monorepoRoot] },
  },
  preview: {
    host: true,
    port: 5204,
    strictPort: true,
  },
  build: {
    target: 'esnext',
    modulePreload: false,
    rollupOptions: {
      input: { main: resolve(here, 'index.html') },
    },
  },
});
