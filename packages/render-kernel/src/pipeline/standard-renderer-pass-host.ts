import type {
  StandardRendererPassHost as BaseStandardRendererPassHost,
  KernelStandardPipelineFrame,
} from '@forgeax/engine-shader/kernel-srp';
import type { KernelGraphCache } from '../graph/cache.js';

export type StandardRendererPassHost = BaseStandardRendererPassHost<
  KernelGraphCache<KernelStandardPipelineFrame>
>;
