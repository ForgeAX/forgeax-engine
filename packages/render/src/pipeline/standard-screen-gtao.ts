import {
  type AddKernelDeferredGtaoOptions,
  addKernelDeferredGtaoPasses,
  type KernelError,
  type KernelRenderGraphBuilderLike,
  type KernelStandardPipelineFrame,
  type Result,
} from '@forgeax/engine-render-kernel';

export const GTAO_ANGLE_OFFSETS = [60, 300, 180, 240, 120, 0].map(
  (angle) => (angle * Math.PI) / 360,
);
export const GTAO_TEXEL_OFFSETS = [0.1, 0.6, 0.35, 0.85].map((offset) => offset * 0.25);
export const GTAO_STEP_COUNTS = [4, 6, 8, 12, 20] as const;

/**
 * Installs Deferred HDRP Screen GTAO (`gtao-calc` -> optional `gtao-spatial` ->
 * optional `gtao-temporal` via `TemporalHistoryPool` -> `gtao-resolve`) consuming
 * GBuffer `normalPacked`, `sceneTemporal`, `mainDepth`, and the shared per-view HZB
 * on `KernelRenderGraph`.
 */
export function addStandardScreenGtao(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  options: AddKernelDeferredGtaoOptions,
): Result<void, KernelError> {
  return addKernelDeferredGtaoPasses(builder, options);
}
