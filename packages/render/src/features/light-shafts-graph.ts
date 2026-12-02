import type { RenderGraphBuilder, RenderGraphError } from '@forgeax/engine-render-graph';
import { ok, type Result } from '@forgeax/engine-types';
import {
  createRenderPipelineTarget,
  type RenderPipelineFrame,
  type RenderPipelineTarget,
} from '../render-pipeline';
import { addTypedFullscreenPass } from '../typed-render-graph-primitives';
import {
  LIGHT_SHAFTS_BLUR_ID,
  LIGHT_SHAFTS_COMPOSITE_ID,
  LIGHT_SHAFTS_MASK_ID,
  LIGHT_SHAFTS_MASK_MSAA_ID,
} from './light-shafts';

export const LIGHT_SHAFTS_MASK = 'standard-light-shafts-mask';
export const LIGHT_SHAFTS_FINE = 'standard-light-shafts-fine';
export const LIGHT_SHAFTS_BLUR = 'standard-light-shafts-blur';
export const LIGHT_SHAFTS_COMPOSITE = 'standard-light-shafts';
export const LIGHT_SHAFTS_PASS_NAMES = Object.freeze([
  LIGHT_SHAFTS_MASK,
  LIGHT_SHAFTS_FINE,
  LIGHT_SHAFTS_BLUR,
  LIGHT_SHAFTS_COMPOSITE,
] as const);

/** Mask and both radial passes run at ceil-half of the internal render extent. */
export function lightShaftsMaskSize(internal: {
  readonly width: number;
  readonly height: number;
}): { readonly width: number; readonly height: number } {
  return {
    width: Math.max(1, Math.ceil(internal.width / 2)),
    height: Math.max(1, Math.ceil(internal.height / 2)),
  };
}

/**
 * Add the shafts to linear HDR scene color at the internal extent, before
 * temporal resolve, so TAA/TSR integrate the per-pixel ray jitter. The
 * depth target decides the mask variant; a 4-sample depth reads all samples.
 */
export function addLightShaftPasses(
  graph: RenderGraphBuilder<RenderPipelineFrame>,
  internal: { readonly width: number; readonly height: number },
  input: RenderPipelineTarget,
  depth: RenderPipelineTarget,
): Result<RenderPipelineTarget, RenderGraphError> {
  const half = lightShaftsMaskSize(internal);
  const mask = createRenderPipelineTarget(graph, LIGHT_SHAFTS_MASK, {
    format: 'rgba16float',
    size: half,
    lifetime: 'pass-local',
    domain: 'linear-hdr',
  });
  if (!mask.ok) return mask;
  const fine = createRenderPipelineTarget(graph, LIGHT_SHAFTS_FINE, {
    format: 'rgba16float',
    size: half,
    lifetime: 'pass-local',
    domain: 'linear-hdr',
  });
  if (!fine.ok) return fine;
  const shafts = createRenderPipelineTarget(graph, LIGHT_SHAFTS_BLUR, {
    format: 'rgba16float',
    size: half,
    lifetime: 'pass-local',
    domain: 'linear-hdr',
  });
  if (!shafts.ok) return shafts;
  const composited = createRenderPipelineTarget(graph, LIGHT_SHAFTS_COMPOSITE, {
    format: input.format,
    size: internal,
    domain: input.domain ?? 'linear-hdr',
  });
  if (!composited.ok) return composited;
  const masked = addTypedFullscreenPass(graph, {
    name: LIGHT_SHAFTS_MASK,
    shader: depth.sampleCount === 4 ? LIGHT_SHAFTS_MASK_MSAA_ID : LIGHT_SHAFTS_MASK_ID,
    clearColor: [0, 0, 0, 1],
    input,
    depth,
    outputs: [mask.value],
  });
  if (!masked.ok) return masked;
  for (const [name, source, output, fragmentEntryPoint] of [
    [LIGHT_SHAFTS_FINE, mask.value, fine.value, 'fs_fine'],
    [LIGHT_SHAFTS_BLUR, fine.value, shafts.value, 'fs_coarse'],
  ] as const) {
    const blurred = addTypedFullscreenPass(graph, {
      name,
      shader: LIGHT_SHAFTS_BLUR_ID,
      fragmentEntryPoint,
      clearColor: [0, 0, 0, 1],
      input: source,
      outputs: [output],
    });
    if (!blurred.ok) return blurred;
  }
  const applied = addTypedFullscreenPass(graph, {
    name: LIGHT_SHAFTS_COMPOSITE,
    shader: LIGHT_SHAFTS_COMPOSITE_ID,
    input,
    outputs: [composited.value],
    additionalReads: [{ key: 'light-shafts', target: shafts.value }],
  });
  return applied.ok ? ok(composited.value) : applied;
}
