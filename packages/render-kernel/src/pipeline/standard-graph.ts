// Thin public compatibility facade routing directly to the 3 real composable RenderPath main pipelines
// (`Mobile1PassForward`, `DesktopForward`, `Deferred`).

import type {
  KernelStandardGraphTopology,
  KernelStandardPipelineFrame,
  KernelStandardPrepassMode,
} from '@forgeax/engine-shader/kernel-frame';
import type { KernelRenderPipeline } from '../graph/types.js';
import {
  createRenderPathPipeline,
  type KernelStandardPipelineRuntimeDeps,
} from '../render-paths/index.js';

export type {
  KernelStandardGraphTopology,
  KernelStandardPipelineRuntimeDeps,
  KernelStandardPrepassMode,
};

export function createKernelStandardPipeline(
  topology: KernelStandardGraphTopology,
  deps?: KernelStandardPipelineRuntimeDeps,
): KernelRenderPipeline<KernelStandardPipelineFrame> {
  return createRenderPathPipeline(topology, deps);
}
