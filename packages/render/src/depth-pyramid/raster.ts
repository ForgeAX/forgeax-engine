import type {
  RenderGraphBuilder,
  RenderGraphError,
  RenderGraphFrame,
} from '@forgeax/engine-render-graph';
import { ok, type Result } from '@forgeax/engine-types';
import {
  computePipelineError,
  type GraphPassBinding,
  GraphPassBindings,
} from '../compute-graph-state';
import {
  addFullscreenRasterStage,
  createRasterState,
  type RasterState,
} from '../raster-graph-state';
import { VIEW_UNIFORM_BYTES } from '../record/view-ubo';
import type { RenderPipelineFrame } from '../render-pipeline';
import type { DepthPyramid, DepthPyramidGraphInputs, DepthPyramidProjection } from './graph';

/** Separate attachments avoid sampling an attached texture, even across mips. */
export function addFragmentDepthPyramidPasses<Frame extends RenderGraphFrame>(
  graph: RenderGraphBuilder<Frame>,
  input: DepthPyramidGraphInputs,
  pyramid: DepthPyramid,
  label: string,
): Result<DepthPyramidProjection, RenderGraphError> {
  const suffix = pyramid.reduction === 'furthest' ? '_furthest' : '';
  const passNames: string[] = [];
  let previous = input.depth;
  for (const level of pyramid.plan.levels) {
    const seed = level.level === 0;
    const name = `${label}-${seed ? 'seed' : `reduce-${level.level}`}-fragment`;
    const destination = pyramid.levels[level.level];
    if (destination === undefined) throw computePipelineError('depth pyramid mip descriptor');
    // Alternate physical textures. Sampling another mip of the active color
    // attachment can still cause a WebGL feedback loop.
    const scratch = level.level % 2 === 1;
    let target = destination;
    let sourceTexture = pyramid.texture;
    if (scratch) {
      const texture = graph.createTexture(`${name}.scratch`, {
        format: pyramid.plan.format,
        size: { width: level.width, height: level.height },
      });
      if (!texture.ok) return texture;
      const view = graph.view(texture.value);
      if (!view.ok) return view;
      target = view.value;
      sourceTexture = texture.value;
    }
    const slots: GraphPassBinding[] = [
      { binding: 0, view: previous, sampleType: seed ? 'depth' : 'unfilterable-float' },
    ];
    if (seed) slots.push({ binding: 2, buffer: input.view, size: VIEW_UNIFORM_BYTES });
    const bindings = new GraphPassBindings(slots);
    let state: RasterState | undefined;
    const added = addFullscreenRasterStage(
      graph,
      name,
      bindings,
      [target],
      (frame: RenderGraphFrame) => {
        const sources = (frame as RenderPipelineFrame).depthPyramidShaders;
        const code = seed ? sources?.seedFragment : sources?.reduceFragment;
        if (code === undefined || (seed && input.view === undefined))
          throw computePipelineError(`${name} published fragment source and View`);
        const label = `depth_pyramid_${seed ? 'seed' : 'reduce'}_fragment`;
        state ??= createRasterState(
          frame,
          code,
          label,
          bindings.layout(2),
          'depth_pyramid_fullscreen',
          `depth_pyramid_${seed ? 'seed' : 'reduce'}${suffix}${seed && input.paddedView ? '_padded' : ''}_fragment`,
          [pyramid.plan.format],
        );
        return state;
      },
    );
    if (!added.ok) return added;
    passNames.push(name);
    previous = target;
    if (!scratch) continue;
    const copied = graph.addCopyPass(`${name}.publish`, {
      accesses: [
        { resource: target, usage: 'copy-src' },
        { resource: destination, usage: 'copy-dst' },
      ],
      encodeDirect: (encoder, _frame, resources) => {
        encoder.copyTextureToTexture(
          { texture: resources.texture(sourceTexture).unwrap() },
          { texture: resources.texture(pyramid.texture).unwrap(), mipLevel: level.level },
          { width: level.width, height: level.height, depthOrArrayLayers: 1 },
        );
      },
    });
    if (!copied.ok) return copied;
    passNames.push(`${name}.publish`);
  }
  return ok({ pyramid, passNames: Object.freeze(passNames) });
}
