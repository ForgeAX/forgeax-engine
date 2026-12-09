import type { RenderExtent } from './render-extent';

export interface DynamicResolutionInspection {
  readonly status: 'fixed' | 'warming' | 'adaptive' | 'unavailable';
  readonly targetGpuMs: number;
  readonly gpuMs: number | undefined;
  /** Dimensions of the last successful submit, never a pending graph. */
  readonly extent: RenderExtent | undefined;
}
