import type {
  StandardRendererPassHost as BaseStandardRendererPassHost,
  KernelStandardPipelineFrame,
} from '@forgeax/engine-shader/kernel-frame';
import type { KernelGraphCache } from '../graph/cache.js';
import type { RenderPluginSlotRegistry } from '../graph/render-plugin-host.js';

export type StandardRendererPassHost = BaseStandardRendererPassHost<
  KernelGraphCache<KernelStandardPipelineFrame>
> & {
  readonly slots?: RenderPluginSlotRegistry | undefined;
};
