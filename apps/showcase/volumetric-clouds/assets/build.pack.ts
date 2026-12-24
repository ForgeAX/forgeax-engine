import { readFile, realpath } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import type {} from '@forgeax/engine/devkit/plugin-build';
import { definePack } from '@forgeax/engine/pack/source';
import type { Plugin } from '@forgeax/engine/plugin';
import { createCloudCookers } from '@forgeax/engine/render/authoring';
import { compileShader, getShaderCompilerFingerprint } from '@forgeax/engine/shader-compiler';
import { ok } from '@forgeax/engine/types';
import {
  loadCloudDensityModules,
  loadCloudRendererModules,
} from '@forgeax/engine/vite-plugin-shader';
import { PACKAGE_IDS } from './shared/presets.ts';

function referenceCloudCookers() {
  return createCloudCookers({
    loadRendererModules: loadCloudRendererModules,
    async loadSource(packSourcePath, siblingWgsl) {
      const root = dirname(await realpath(packSourcePath));
      const path = await realpath(resolve(root, siblingWgsl));
      if (dirname(path) !== root) throw new Error('Cloud WGSL must stay beside its Pack source.');
      return {
        path,
        source: await readFile(path, 'utf8'),
        ...(siblingWgsl === 'reference-layout.wgsl'
          ? { densityKernel: await loadCloudDensityModules() }
          : {}),
      };
    },
    async compilerIdentity() {
      return (await getShaderCompilerFingerprint()).unwrap();
    },
    compile: (source, id, imports) =>
      compileShader(source, { id, ...(imports === undefined ? {} : { imports }) }),
  });
}

export const cloudShowcaseBuild: Plugin = {
  name: 'volumetric-clouds/build',
  inject: ['nativeCookers'],
  provide: ['devkitAppOptions'],
  apply(ctx) {
    for (const cooker of referenceCloudCookers()) {
      ctx.effect(() => ctx.nativeCookers!.register(cooker));
    }
    ctx.provide('devkitAppOptions', {
      configuration: {
        schemaVersion: 1,
        quality: {
          base: { kind: 'preset', preset: 'high' },
        },
        settings: {
          rendering: {
            renderPath: 'forward',
            pbr: true,
          },
        },
      },
    });
  },
};

export default definePack({
  schemaVersion: '2.0.0',
  plugins: true,
  packageId: PACKAGE_IDS.build,
  build: () =>
    ok({
      'plugin/build': {
        kind: 'plugin',
        module: { specifier: './build.pack.ts', export: 'cloudShowcaseBuild' },
      },
    }),
});
