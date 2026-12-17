import type {} from '@forgeax/engine/devkit/plugin-build';
import { createMeshJobCooker } from '@forgeax/engine/modeling';
import { definePack, definePackageId } from '@forgeax/engine/pack/source';
import type { Plugin } from '@forgeax/engine/plugin';
import { ok } from '@forgeax/engine/types';
import { projectConfiguration } from '../project-configuration.ts';
import { bellJob } from './accumulator-job.ts';
import { dockJob } from './dock-rib-job.ts';
import { fanJob } from './fan-casting-job.ts';
import { liftJob } from './lift-pump-job.ts';
import { pumpJob } from './pump-job.ts';
import { catcherJob } from './rain-catcher-job.ts';
import { recorderJob } from './recorder-drive-job.ts';
import { sheaveJob } from './sheave-job.ts';
import { sorterJob } from './sorter-job.ts';
import { valveJob } from './valve-job.ts';

export const build: Plugin = {
  name: 'tide-gate/architectural-modeling',
  inject: ['nativeCookers'],
  async apply(ctx) {
    await ctx.plugin(projectConfiguration);
    ctx.effect(() =>
      ctx.nativeCookers!.register(
        createMeshJobCooker(
          [
            pumpJob,
            dockJob,
            valveJob,
            sheaveJob,
            sorterJob,
            catcherJob,
            bellJob,
            recorderJob,
            fanJob,
            liftJob,
          ],
          { timeoutMs: 180000 },
        ),
      ),
    );
  },
};

export default definePack({
  schemaVersion: '2.0.0',
  plugins: true,
  packageId: definePackageId('a9e042c5-d4ad-4388-b87a-8b77a8bd69de'),
  build: () =>
    ok({
      'plugin/build': {
        kind: 'plugin',
        module: { specifier: './modeling-build.pack.ts', export: 'build' },
      },
    }),
});
