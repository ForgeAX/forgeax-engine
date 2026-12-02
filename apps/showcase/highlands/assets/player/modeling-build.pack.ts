import { projectConfiguration } from '../project-configuration.ts';
import type {} from '@forgeax/engine/devkit/plugin-build';
import type { Plugin } from '@forgeax/engine/plugin';
import { createMeshJobCooker } from '@forgeax/engine/modeling';
import { initModelingKernel } from '@forgeax/engine/modeling/tools';
import { CONVOY_JOB } from './convoy-job.ts';
import { ROVER_JOB } from '../rover/rover.ts';
import { DOOR_JOB } from '../env/threshold-door.ts';
import { RANGE_JOB } from '../env/range.ts';
import { CONIFER_JOB } from '../conifer/conifer-job.ts';
import { definePack, definePackageId, AssetGuid } from '@forgeax/engine/pack/source';
import { ok } from '@forgeax/engine/types';

const packageId = definePackageId('019fb7ce-4a00-7000-8000-000000000000');
export const build: Plugin = {
  name: 'game-3d/modeling-build', inject: ['nativeCookers'],
  async apply(ctx) { await ctx.plugin(projectConfiguration);
    // The cook host loads the modelling kernel once: cooked jobs build and compose in it.
    const kernel = initModelingKernel();
    if (!kernel.ok) throw kernel.error;
    ctx.effect(() => ctx.nativeCookers!.register(createMeshJobCooker([CONVOY_JOB, ROVER_JOB, DOOR_JOB, RANGE_JOB, CONIFER_JOB], { timeoutMs: 600000 }))); },
};
export default definePack({
  schemaVersion: '2.0.0', plugins: true, packageId,
  build: () => ok({ 'plugin/build': { kind: 'plugin', module: { specifier: './modeling-build.pack.ts', export: 'build' } } }),
});
export const MODELING_BUILD_GUID = AssetGuid.format(AssetGuid.derive(packageId, 'plugin/build'));
