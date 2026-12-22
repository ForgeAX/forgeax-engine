import type { KernelPipelineTargets } from './kernel-interfaces.js';
import type { KernelStandardPipelineFrame } from './types.js';

export const HEIGHT_FOG_VOLUME_DEPTH = 'height-fog-volume-depth';

export function packFogExclusion(
  out: Float32Array,
  frame: KernelStandardPipelineFrame,
  targets?: KernelPipelineTargets,
): void {
  const fog = frame.fog;
  if (fog?.mode !== 'exp' || fog.sourceEntity === undefined || frame.camera.fogStartsAtMirror)
    return;
  const resolve = targets?.extraMeta?.[HEIGHT_FOG_VOLUME_DEPTH];
  // Negative z is reserved for the screen-space exclusion plane. Vertex fog uses positive density.
  if (typeof resolve === 'function') out[322] = -resolve(fog.sourceEntity);
}
