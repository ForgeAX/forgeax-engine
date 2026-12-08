import type {
  GraphBuffer,
  GraphTexture,
  GraphTextureView,
  RenderGraphError,
} from '@forgeax/engine-render-graph';
import { RenderGraphError as GraphError } from '@forgeax/engine-render-graph';
import { AUTO_EXPOSURE_FRAGMENT_WGSL } from '@forgeax/engine-shader';
import { err, ok, type Result } from '@forgeax/engine-types';
import {
  type GraphPassBinding,
  GraphPassBindings,
  resolvedGraphBuffer,
} from '../../../compute-graph-state';
import {
  addFullscreenRasterStage,
  createRasterState,
  type RasterState,
} from '../../../raster-graph-state';
import type { RenderPipelineBuildContext, RenderPipelineFrame } from '../../../render-pipeline';
import type { AutoExposureGraphProjection } from './gpu';

/** Capacity is frozen independently of observed timings; counts remain exact u32. */
export function planFragmentExposure(width: number, height: number) {
  if (
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    width < 1 ||
    height < 1 ||
    width > 4096 ||
    height > 4096 ||
    width * height > 4096 * 2160
  )
    throw new RangeError(
      'fragment exposure requires positive dimensions <=4096 and <=8847360 pixels',
    );
  const sampleWidth = Math.ceil(width / 4);
  const sampleHeight = Math.ceil(height / 4);
  const tileCount = Math.ceil(sampleWidth / 16) * Math.ceil(sampleHeight / 16);
  const rows = [tileCount];
  while ((rows[rows.length - 1] ?? 0) > 1) rows.push(Math.ceil((rows[rows.length - 1] ?? 0) / 16));
  const bytes =
    sampleWidth * sampleHeight * 16 + rows.reduce((sum, row) => sum + row * 64 * 16, 0) + 16;
  return { sampleWidth, sampleHeight, rows, bytes };
}

/** GPU-only integer histogram, bounded gather reduction and the shared V1 adapt. */
export function addAutoExposureFragmentPasses(
  context: RenderPipelineBuildContext<RenderPipelineFrame>,
  projection: AutoExposureGraphProjection,
): Result<void, RenderGraphError> {
  const graph = context.graph;
  let plan: ReturnType<typeof planFragmentExposure>;
  try {
    plan = planFragmentExposure(projection.width, projection.height);
  } catch (cause) {
    return err(
      new GraphError({
        code: 'resource-descriptor-invalid',
        expected: 'fragment exposure fits its declared input and integer capacity',
        hint: 'reduce the metered render extent to the qualified portable budget',
        detail: {
          resourceLabel: 'auto-exposure-meter',
          field: 'extent',
          expected: '<=4096 per axis and <=8847360 pixels',
          actual: cause instanceof Error ? cause.message : String(cause),
        },
      }),
    );
  }
  const create = (
    name: string,
    width: number,
    height: number,
    format: 'rgba32uint' | 'rgba32float',
  ) => {
    const texture = graph.createTexture(name, { format, size: { width, height } });
    if (!texture.ok) return texture;
    const view = graph.view(texture.value);
    return view.ok ? ok({ texture: texture.value, view: view.value }) : view;
  };
  const classified = create(
    'auto-exposure-classified',
    plan.sampleWidth,
    plan.sampleHeight,
    'rgba32uint',
  );
  if (!classified.ok) return classified;
  const add = (
    name: string,
    entry: string,
    source: GraphTextureView,
    sourceBinding: number,
    target: GraphTextureView,
    adapt = false,
  ): Result<void, RenderGraphError> => {
    let state: RasterState | undefined;
    const slots: GraphPassBinding[] = [
      {
        binding: sourceBinding,
        view: source,
        sampleType: sourceBinding === 0 ? 'unfilterable-float' : 'uint',
      },
    ];
    if (adapt) slots.push({ binding: 3, buffer: projection.resources.state });
    if (adapt || sourceBinding <= 1 || entry === 'auto_exposure_reduce_tiles')
      slots.push({ binding: 4, buffer: projection.resources.parameters });
    const bindings = new GraphPassBindings(slots);
    return addFullscreenRasterStage(graph, name, bindings, [target], (frame) => {
      state ??= createRasterState(
        frame,
        AUTO_EXPOSURE_FRAGMENT_WGSL,
        `auto-exposure.${entry}`,
        bindings.layout(2),
        'auto_exposure_fullscreen',
        entry,
        [adapt ? 'rgba32float' : 'rgba32uint'],
      );
      return state;
    });
  };
  const classification = add(
    'auto-exposure-classify',
    projection.halfResolution === true ? 'auto_exposure_classify_half' : 'auto_exposure_classify',
    projection.source.view,
    0,
    classified.value.view,
  );
  if (!classification.ok) return classification;
  let previous = classified.value.view;
  let finalHistogramTexture: GraphTexture | undefined;
  for (const [level, rows] of plan.rows.entries()) {
    const histogram = create(`auto-exposure-histogram-${level}`, 64, rows, 'rgba32uint');
    if (!histogram.ok) return histogram;
    const reduced = add(
      level === 0 ? 'auto-exposure-histogram' : `auto-exposure-reduce-${level}`,
      level === 0
        ? 'auto_exposure_tile_histogram'
        : level === 1
          ? 'auto_exposure_reduce_tiles'
          : 'auto_exposure_reduce_histogram',
      previous,
      level === 0 ? 1 : 2,
      histogram.value.view,
    );
    if (!reduced.ok) return reduced;
    previous = histogram.value.view;
    finalHistogramTexture = histogram.value.texture;
  }
  const histogramTexture = finalHistogramTexture;
  if (histogramTexture === undefined) throw new Error('exposure histogram plan has no final level');
  const publishBuffer = (
    name: string,
    srcView: GraphTextureView,
    srcTexture: GraphTexture,
    dst: GraphBuffer,
    width: number,
  ) =>
    graph.addCopyPass(name, {
      accesses: [
        { resource: srcView, usage: 'copy-src' },
        { resource: dst, usage: 'copy-dst' },
      ],
      encodeDirect: (encoder, _frame, resolver) =>
        encoder.copyTextureToBuffer(
          { texture: resolver.texture(srcTexture).unwrap() },
          { buffer: resolvedGraphBuffer(resolver, dst) },
          { width, height: 1, depthOrArrayLayers: 1 },
        ),
    });
  const published = publishBuffer(
    'auto-exposure-publish-histogram',
    previous,
    histogramTexture,
    projection.resources.histogram,
    64,
  );
  if (!published.ok) return published;
  const adapted = create('auto-exposure-adapted', 1, 1, 'rgba32float');
  if (!adapted.ok) return adapted;
  const adapt = add(
    'auto-exposure-adapt',
    'auto_exposure_adapt_fragment',
    previous,
    2,
    adapted.value.view,
    true,
  );
  if (!adapt.ok) return adapt;
  return publishBuffer(
    'auto-exposure-publish-candidate',
    adapted.value.view,
    adapted.value.texture,
    projection.resources.candidate,
    1,
  );
}
