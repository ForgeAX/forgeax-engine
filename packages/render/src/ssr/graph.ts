import {
  type AddKernelDeferredSsrOptions,
  addKernelDeferredSsrPasses,
  type KernelError,
  type KernelRenderGraphBuilderLike,
  type KernelStandardPipelineFrame,
  type Result,
} from '@forgeax/engine-render-kernel';
import type { RenderQualityBudgets } from '../quality.js';
import type { SsrSpatialAdmission } from './admission.js';
import { WATER_SSR_DEFAULT_PROFILE } from './water-profile.js';

export { WATER_SSR_DEFAULT_PROFILE };

export interface SsrTracePlan {
  readonly resolution: 'full' | 'half';
  readonly hizIterations: number;
  readonly linearIterations: number;
  readonly refineSteps: number;
}

/**
 * Derives the screen-space reflection trace plan from the active quality budget.
 * Half-resolution tracing + roughness-mip hit filtering preserves UE5 bandwidth cuts.
 */
export function buildSsrTracePlan(budget?: RenderQualityBudgets['ssr']): SsrTracePlan {
  return Object.freeze({
    resolution: budget?.resolutionScale === 0.5 ? 'half' : 'full',
    hizIterations: budget?.hizIterations ?? 64,
    linearIterations: budget?.linearIterations ?? 1024,
    refineSteps: budget?.refineSteps ?? 5,
  });
}

export interface SsrSpatialGraphProjection {
  readonly enabled: boolean;
  readonly admission: SsrSpatialAdmission;
  readonly tracePlan: SsrTracePlan;
}

/**
 * Installs the deferred HZB SSR pipeline (hit-color -> HZB trace with previous-frame
 * scene color history -> fixed-lattice temporal resolve -> roughness mip pyramid ->
 * additive compose -> next-frame scene-color history capture) onto `KernelRenderGraph`.
 */
export function addSsrSpatialGraphPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  options: AddKernelDeferredSsrOptions,
): Result<void, KernelError> {
  return addKernelDeferredSsrPasses(builder, options);
}
