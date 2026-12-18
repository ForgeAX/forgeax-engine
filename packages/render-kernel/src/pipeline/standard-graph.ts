// Thin public compatibility facade routing directly to the 3 real composable SRP main pipelines
// (`Mobile1PassForward`, `DesktopForward`, `Deferred`).

import type {
  KernelStandardGraphTopology,
  KernelStandardPipelineFrame,
  KernelStandardPrepassMode,
} from '@forgeax/engine-shader/kernel-srp';
import type { KernelRenderPipeline } from '../graph/types.js';
import { createSrpKernelPipeline, type KernelStandardPipelineRuntimeDeps } from '../srp/index.js';

export type {
  KernelStandardGraphTopology,
  KernelStandardPipelineRuntimeDeps,
  KernelStandardPrepassMode,
};

export function createKernelStandardPipeline(
  topology: KernelStandardGraphTopology,
  deps?: KernelStandardPipelineRuntimeDeps,
): KernelRenderPipeline<KernelStandardPipelineFrame> {
  return createSrpKernelPipeline(topology, deps);
}
