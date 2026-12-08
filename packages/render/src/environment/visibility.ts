import type {
  GraphBuffer,
  GraphResourceResolver,
  GraphTextureView,
} from '@forgeax/engine-render-graph';
import type {
  BindGroup,
  BindGroupLayout,
  Buffer,
  RhiComputePassEncoder,
  RhiDevice,
  RhiRenderPassEncoder,
  TextureView,
} from '@forgeax/engine-rhi';
import {
  bgBuf,
  bglBuf,
  bglSamp,
  bglTex,
  bgSamp,
  bgView,
  getOrInit,
  STAGE_C,
  STAGE_F,
} from '../assembly/bgl-helpers';
import type { PipelineState } from '../record/render-context';
import { VIEW_UNIFORM_BYTES } from '../record/view-ubo';
import type { RenderPipelineFrame } from '../render-pipeline';

export interface AtmosphereVisibility {
  readonly directional?: GraphTextureView | undefined;
  readonly cloud?: GraphTextureView | undefined;
}
const layouts = new WeakMap<RhiDevice, BindGroupLayout>();
const STAGE_FC = STAGE_F | STAGE_C;
/** Utility programs share the same visibility inputs as the material View. */
export function atmosphereVisibilityLayout(device: RhiDevice): BindGroupLayout {
  return getOrInit(layouts, device, () =>
    device
      .createBindGroupLayout({
        entries: [
          bglTex(0, STAGE_FC, 'depth', '2d-array'),
          bglSamp(1, STAGE_FC, 'comparison'),
          // The Beer map is RGBA32F; the shader uses textureLoad and manual interpolation.
          bglTex(2, STAGE_FC, 'unfilterable-float'),
          bglSamp(3, STAGE_FC),
          bglBuf(4, STAGE_FC, 'uniform', undefined, VIEW_UNIFORM_BYTES),
        ],
      })
      .unwrap(),
  );
}
export function atmosphereVisibilityGroup(
  frame: RenderPipelineFrame,
  buffer: Buffer,
  offset: number,
  directional?: TextureView,
  cloud?: TextureView,
): BindGroup {
  const state = frame.pipelineState as PipelineState;
  const comparison = state.perPassResources.shadowSampler;
  if (comparison === null) throw new Error('Atmosphere requires the admitted comparison sampler');
  return frame.runtime.device
    .createBindGroup({
      layout: atmosphereVisibilityLayout(frame.runtime.device),
      entries: [
        bgView(0, directional ?? state.shadowArrayFallbackTextureView),
        bgSamp(1, comparison),
        bgView(2, cloud ?? state.defaultWhiteTextureView),
        bgSamp(3, state.viewLinearSampler ?? state.defaultSampler),
        bgBuf(4, buffer, offset, VIEW_UNIFORM_BYTES),
      ],
    })
    .unwrap();
}
export function bindAtmosphereVisibility(
  pass: Pick<RhiRenderPassEncoder | RhiComputePassEncoder, 'setBindGroup'>,
  frame: RenderPipelineFrame,
  resources: GraphResourceResolver,
  parameters: GraphBuffer,
  visibility: AtmosphereVisibility,
): void {
  pass.setBindGroup(
    1,
    atmosphereVisibilityGroup(
      frame,
      resources.buffer(parameters).unwrap(),
      0,
      visibility.directional === undefined
        ? undefined
        : resources.textureView(visibility.directional).unwrap(),
      visibility.cloud === undefined ? undefined : resources.textureView(visibility.cloud).unwrap(),
    ),
  );
}

export function atmosphereVisibilityAccesses(visibility: AtmosphereVisibility) {
  return [visibility.directional, visibility.cloud]
    .filter((v): v is GraphTextureView => v !== undefined)
    .map((resource) => ({ resource, usage: 'sampled-read' as const }));
}

/** A table caches optical transport only while its visibility generation is unchanged. */
export function atmosphereVisibilityDirty(
  frame: RenderPipelineFrame,
  visibility: AtmosphereVisibility,
): boolean {
  if (visibility.cloud !== undefined) return true;
  if (visibility.directional === undefined) return false;
  const context = frame as import('../record/render-context')._InternalRenderPipelineContext;
  if (context.directionalShadowCacheMiss !== undefined) return true;
  for (let index = 0; index < context.pipelineState.perPassResources.shadowCascadeCount; index++) {
    if (
      context.gpuDrivenShadowViews?.invalidationReason({ kind: 'directional', index }) !== undefined
    )
      return true;
  }
  return false;
}
