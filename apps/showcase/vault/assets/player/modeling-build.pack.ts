import { projectConfiguration } from '../project-configuration.ts';
import type {} from '@forgeax/engine/devkit/plugin-build';
import type { Plugin } from '@forgeax/engine/plugin';
import { createMeshJobCooker } from '@forgeax/engine/modeling';
import { initModelingKernel } from '@forgeax/engine/modeling/tools';
import { CONVOY_JOB } from './convoy-job.ts';
import { PUMP_JOB } from '../hall/pump.ts';
import { ARCH_JOB } from '../hall/arch.ts';
import { definePack, definePackageId, AssetGuid } from '@forgeax/engine/pack/source';
import { ok } from '@forgeax/engine/types';

const packageId = definePackageId('019fb7ce-4a00-7000-8000-000000000000');
export const build: Plugin = {
  name: 'game-3d/modeling-build', inject: ['nativeCookers'],
  async apply(ctx) {
    await ctx.plugin(projectConfiguration);
    // The cook host loads the modelling kernel once: cooked jobs build and compose in it.
    const kernel = initModelingKernel();
    if (!kernel.ok) throw kernel.error;
    ctx.effect(() => ctx.nativeCookers!.register(createMeshJobCooker([CONVOY_JOB, PUMP_JOB, ARCH_JOB], { timeoutMs: 900000 })));
  },
};
export default definePack({
  schemaVersion: '2.0.0', plugins: true, packageId,
  build: () => ok({ 'plugin/build': { kind: 'plugin', module: { specifier: './modeling-build.pack.ts', export: 'build' } } }),
});
export const MODELING_BUILD_GUID = AssetGuid.format(AssetGuid.derive(packageId, 'plugin/build'));
