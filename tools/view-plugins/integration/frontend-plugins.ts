import type { Plugin } from '@forgeax/engine-plugin';
import rhiDebug from '../rhi-debug/frontend.ts';
import profiler from '../profiler/frontend.ts';
import modeling from '../modeling/frontend.ts';
import modularityMri from '../modularity-mri/frontend.ts';
export default [rhiDebug, profiler, modeling, modularityMri] satisfies readonly Plugin.Object[];
