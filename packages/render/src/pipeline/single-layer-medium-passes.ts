import {
  type GraphAccess,
  type GraphTextureDescriptor,
  type GraphTextureView,
  type RenderGraphBuilder,
  RenderGraphError,
} from '@forgeax/engine-render-graph';
import {
  SINGLE_LAYER_MEDIUM_MSAA_PAIRED_WGSL,
  SINGLE_LAYER_MEDIUM_RAW_DEPTH_WGSL,
} from '@forgeax/engine-shader';
import { err, ok, type Result } from '@forgeax/engine-types';
import type { GraphEnvironment } from '../environment/ibl';
import type {
  RenderPipelineFrame,
  RenderPipelineGpuDrivenProjection,
  RenderPipelineSurfaceMediumPair,
  RenderPipelineTarget,
} from '../render-pipeline';
import { createRenderPipelineTarget } from '../render-pipeline';
import { FORWARD_PASS_SELECTOR } from '../systems/pass-selector';
import { addTypedFullscreenPass, addTypedScenePass } from '../typed-render-graph-primitives';
import type { WaterInfoGraphTargets } from './standard-build-context';

const MSAA_SURFACE_RESOLVE = 'forgeax.single-layer-medium-msaa-surface';
const MSAA_DEPTH_RESOLVE = 'forgeax.single-layer-medium-msaa-depth';
const MSAA_SELECTED_COLOR = 'forgeax.single-layer-medium-msaa-selected-color';
const MSAA_SELECTED_COLOR_FALLBACK = 'forgeax.single-layer-medium-msaa-selected-color-fallback';
const MSAA_FULLSCREEN_VERTEX = `
struct VertexOutput { @builtin(position) position: vec4<f32> };
@vertex fn vs_main(@builtin(vertex_index) vertex: u32) -> VertexOutput {
  var positions = array<vec2<f32>, 3>(vec2<f32>(-1.0, -1.0), vec2<f32>(3.0, -1.0), vec2<f32>(-1.0, 3.0));
  return VertexOutput(vec4<f32>(positions[vertex], 0.0, 1.0));
}`;

const selectedColorSource = (fallback: boolean): string => `${MSAA_FULLSCREEN_VERTEX}
@group(1) @binding(0) var color: texture_multisampled_2d<f32>;
@group(1) @binding(1) var colorSampler: sampler;
@group(1) @binding(2) var selectedSample: texture_2d<u32>;
${fallback ? '@group(1) @binding(3) var fallback: texture_multisampled_2d<f32>;\nstruct Output { @location(0) color: vec4<f32>, @location(1) fallback: vec4<f32> };' : ''}
@fragment fn fs_main(input: VertexOutput) -> ${fallback ? 'Output' : '@location(0) vec4<f32>'} {
  let pixel = vec2<i32>(input.position.xy);
  let sampleIndex = i32(textureLoad(selectedSample, pixel, 0).r);
  ${fallback ? 'return Output(textureLoad(color, pixel, sampleIndex), textureLoad(fallback, pixel, sampleIndex));' : 'return textureLoad(color, pixel, sampleIndex);'}
}`;

const surfaceResolveProgram = (motion: boolean) => ({
  name: motion ? MSAA_SURFACE_RESOLVE : MSAA_DEPTH_RESOLVE,
  kind: 'fullscreen' as const,
  depthOutput: 'depth32float-stencil8' as const,
  reads: [
    { key: 'input', sampleType: 'multisampled-float' as const },
    { key: 'depth', sampleType: 'depth' as const },
    ...(motion ? [{ key: 'temporal', sampleType: 'multisampled-float' as const }] : []),
  ],
  source: `${MSAA_FULLSCREEN_VERTEX}
@group(1) @binding(0) var color: texture_multisampled_2d<f32>;
@group(1) @binding(1) var colorSampler: sampler;
@group(1) @binding(3) var depth: texture_depth_multisampled_2d;
@group(1) @binding(4) var depthSampler: sampler;
${motion ? '@group(1) @binding(5) var temporal: texture_multisampled_2d<f32>;' : ''}
struct Output {
  @location(0) selectedSample: u32,
  ${motion ? '@location(1) temporal: vec4<f32>,' : ''}
  @location(${motion ? 2 : 1}) rawDepth: f32,
  @builtin(frag_depth) depth: f32,
};
@fragment fn fs_main(input: VertexOutput) -> Output {
  let pixel = vec2<i32>(input.position.xy);
  var selected = 0;
  var nearest = textureLoad(depth, pixel, 0);
  for (var sampleIndex = 1; sampleIndex < 4; sampleIndex++) {
    let candidate = textureLoad(depth, pixel, sampleIndex);
    if (candidate > nearest) { nearest = candidate; selected = sampleIndex; }
  }
  return Output(u32(selected), ${motion ? 'textureLoad(temporal, pixel, selected), ' : ''}nearest, nearest);
}`,
});

export const SINGLE_LAYER_MEDIUM_MSAA_SURFACE_PROGRAMS = [
  surfaceResolveProgram(true),
  {
    name: MSAA_SELECTED_COLOR,
    kind: 'fullscreen' as const,
    source: selectedColorSource(false),
    reads: [
      { key: 'input', sampleType: 'multisampled-float' as const },
      { key: 'selected-sample', sampleType: 'uint' as const },
    ],
  },
  {
    name: MSAA_SELECTED_COLOR_FALLBACK,
    kind: 'fullscreen' as const,
    source: selectedColorSource(true),
    reads: [
      { key: 'input', sampleType: 'multisampled-float' as const },
      { key: 'selected-sample', sampleType: 'uint' as const },
      { key: 'fallback', sampleType: 'multisampled-float' as const },
    ],
  },
  surfaceResolveProgram(false),
];

const invalidMediumDescriptor = (
  resourceLabel: string,
  field: string,
  expected: string,
  actual: string,
  expectedMsg: string,
  hint: string,
) =>
  err(
    new RenderGraphError({
      code: 'resource-descriptor-invalid',
      expected: expectedMsg,
      hint,
      detail: { resourceLabel, field, expected, actual },
    }),
  );

export function addSingleLayerMediumMsaaSurfaceProducer(input: {
  readonly graph: RenderGraphBuilder<RenderPipelineFrame>;
  readonly sourceColor: RenderPipelineTarget;
  readonly sourceDepth: RenderPipelineTarget;
  readonly sourceTemporal?: RenderPipelineTarget;
  readonly sourceFallback?: RenderPipelineTarget;
  readonly size: GraphTextureDescriptor['size'];
}): Result<
  {
    readonly selectedSample: RenderPipelineTarget;
    readonly temporal?: RenderPipelineTarget;
    readonly rawDepth: RenderPipelineTarget;
    readonly depth: RenderPipelineTarget;
    readonly color: RenderPipelineTarget;
    readonly fallback?: RenderPipelineTarget;
    readonly resolveColor: () => Result<void, RenderGraphError>;
  },
  RenderGraphError
> {
  const sources = [
    input.sourceColor,
    input.sourceDepth,
    ...(input.sourceTemporal === undefined ? [] : [input.sourceTemporal]),
    ...(input.sourceFallback === undefined ? [] : [input.sourceFallback]),
  ];
  if (sources.some((t) => t.sampleCount !== 4))
    return invalidMediumDescriptor(
      'single-layer-medium-msaa-surface',
      'source.sampleCount',
      '4',
      sources.map((s) => s.sampleCount).join(','),
      'matched 4x opaque color, depth and temporal inputs',
      'produce all opaque surface facts at four samples before resolving them',
    );
  const make = (label: string, format: RenderPipelineTarget['format']) =>
    createRenderPipelineTarget(input.graph, label, { format, size: input.size, sampleCount: 1 });
  const selectedSample = make('water-opaque-selected-sample', 'r32uint');
  if (!selectedSample.ok) return selectedSample;
  const temporal =
    input.sourceTemporal === undefined ? undefined : make('standard-scene-temporal', 'rgba16float');
  if (temporal !== undefined && !temporal.ok) return temporal;
  const rawDepth = make('water-opaque-raw-depth', 'r32float');
  if (!rawDepth.ok) return rawDepth;
  const depth = make('water-opaque-depth', 'depth32float-stencil8');
  if (!depth.ok) return depth;
  const color = make('water-opaque-nearest-color', input.sourceColor.format);
  if (!color.ok) return color;
  const fallback =
    input.sourceFallback === undefined
      ? undefined
      : make('water-opaque-fallback', input.sourceFallback.format);
  if (fallback !== undefined && !fallback.ok) return fallback;
  const produced = addTypedFullscreenPass(input.graph, {
    name: 'water-opaque-msaa-surface-resolve',
    shader: temporal === undefined ? MSAA_DEPTH_RESOLVE : MSAA_SURFACE_RESOLVE,
    input: input.sourceColor,
    depth: input.sourceDepth,
    outputs: [
      selectedSample.value,
      ...(temporal === undefined ? [] : [temporal.value]),
      rawDepth.value,
    ],
    depthOutput: depth.value,
    ...(input.sourceTemporal === undefined
      ? {}
      : { additionalReads: [{ key: 'temporal', target: input.sourceTemporal }] }),
  });
  if (!produced.ok) return produced;
  return ok({
    selectedSample: selectedSample.value,
    ...(temporal === undefined ? {} : { temporal: temporal.value }),
    rawDepth: rawDepth.value,
    depth: depth.value,
    color: color.value,
    ...(fallback?.ok !== true ? {} : { fallback: fallback.value }),
    resolveColor: () =>
      addTypedFullscreenPass(input.graph, {
        name: 'water-opaque-msaa-color-resolve',
        shader: fallback === undefined ? MSAA_SELECTED_COLOR : MSAA_SELECTED_COLOR_FALLBACK,
        input: input.sourceColor,
        outputs: [color.value, ...(fallback?.ok !== true ? [] : [fallback.value])],
        additionalReads: [
          { key: 'selected-sample', target: selectedSample.value },
          ...(input.sourceFallback === undefined
            ? []
            : [{ key: 'fallback', target: input.sourceFallback }]),
        ],
      }),
  });
}

export const SINGLE_LAYER_MEDIUM_RAW_DEPTH_POST_PROCESS_ID =
  'forgeax.single-layer-medium-raw-depth' as const;
const SINGLE_LAYER_MEDIUM_MSAA_PAIRED_POST_PROCESS_ID =
  'forgeax.single-layer-medium-msaa-paired' as const;

export const SINGLE_LAYER_MEDIUM_PRODUCER_PROGRAMS = [
  {
    name: SINGLE_LAYER_MEDIUM_RAW_DEPTH_POST_PROCESS_ID,
    kind: 'fullscreen',
    source: SINGLE_LAYER_MEDIUM_RAW_DEPTH_WGSL,
    reads: ['input', { key: 'scene-depth', sampleType: 'depth' }],
  },
  {
    name: SINGLE_LAYER_MEDIUM_MSAA_PAIRED_POST_PROCESS_ID,
    kind: 'fullscreen',
    source: SINGLE_LAYER_MEDIUM_MSAA_PAIRED_WGSL,
    reads: [
      { key: 'input', sampleType: 'multisampled-float' },
      { key: 'scene-depth', sampleType: 'depth' },
    ],
  },
] as const;

export interface SingleLayerMediumMsaaPair {
  readonly color: RenderPipelineTarget;
  readonly depth: RenderPipelineTarget;
}

export function addSingleLayerMediumRawDepthProducer(input: {
  readonly graph: RenderGraphBuilder<RenderPipelineFrame>;
  readonly label?: string | undefined;
  readonly sourceColor: RenderPipelineTarget;
  readonly sourceDepth: RenderPipelineTarget;
  readonly size: GraphTextureDescriptor['size'];
}): Result<RenderPipelineTarget, RenderGraphError> {
  const label = input.label ?? 'single-layer-medium-raw-depth';
  if (input.sourceDepth.sampleCount !== 1)
    return invalidMediumDescriptor(
      label,
      'sourceDepth.sampleCount',
      '1',
      String(input.sourceDepth.sampleCount),
      'single-layer medium raw-depth producer has a single-sample source depth',
      'select a resolved 1x depth producer; MSAA depth resolve is not admitted yet',
    );
  const rawDepth = createRenderPipelineTarget(input.graph, label, {
    format: 'r32float',
    size: input.size,
    sampleCount: 1,
  });
  if (!rawDepth.ok) return rawDepth;
  const producer = addTypedFullscreenPass(input.graph, {
    name: `${label}-producer`,
    shader: SINGLE_LAYER_MEDIUM_RAW_DEPTH_POST_PROCESS_ID,
    input: input.sourceColor,
    outputs: [rawDepth.value],
    depth: input.sourceDepth,
  });
  return producer.ok ? rawDepth : producer;
}

export function addSingleLayerMediumMsaaPairProducer(input: {
  readonly graph: RenderGraphBuilder<RenderPipelineFrame>;
  readonly label: string;
  readonly sourceColor: RenderPipelineTarget;
  readonly sourceDepth: RenderPipelineTarget;
  readonly size: GraphTextureDescriptor['size'];
}): Result<SingleLayerMediumMsaaPair, RenderGraphError> {
  if (input.sourceColor.sampleCount !== 4 || input.sourceDepth.sampleCount !== 4)
    return invalidMediumDescriptor(
      input.label,
      'source.sampleCount',
      'color=4,depth=4',
      `color=${input.sourceColor.sampleCount},depth=${input.sourceDepth.sampleCount}`,
      'single-layer medium paired MSAA producer has 4x color and depth inputs',
      'route 1x inputs through the single-sample raw-depth producer',
    );
  const color = createRenderPipelineTarget(input.graph, `${input.label}-color`, {
    format: input.sourceColor.format,
    size: input.size,
    sampleCount: 1,
    ...(input.sourceColor.domain === undefined ? {} : { domain: input.sourceColor.domain }),
  });
  if (!color.ok) return color;
  const depth = createRenderPipelineTarget(input.graph, `${input.label}-depth`, {
    format: 'r32float',
    size: input.size,
    sampleCount: 1,
  });
  if (!depth.ok) return depth;
  const resolve = addTypedFullscreenPass(input.graph, {
    name: input.label,
    shader: SINGLE_LAYER_MEDIUM_MSAA_PAIRED_POST_PROCESS_ID,
    input: input.sourceColor,
    outputs: [color.value, depth.value],
    depth: input.sourceDepth,
  });
  return resolve.ok ? ok({ color: color.value, depth: depth.value }) : resolve;
}

export interface SingleLayerMediumNearestTargets {
  readonly nearestLayer: RenderPipelineTarget;
  readonly nearestDepth: RenderPipelineTarget;
}

export function declareSingleLayerMediumTargets(
  graph: RenderGraphBuilder<RenderPipelineFrame>,
  size: GraphTextureDescriptor['size'],
  sampleCount: 1 | 4,
): Result<SingleLayerMediumNearestTargets, RenderGraphError> {
  const nearestLayer = createRenderPipelineTarget(graph, 'single-layer-medium-nearest-layer', {
    format: 'rgba16float',
    size,
    sampleCount,
  });
  if (!nearestLayer.ok) return nearestLayer;
  const nearestDepth = createRenderPipelineTarget(graph, 'single-layer-medium-nearest-depth', {
    format: 'depth32float-stencil8',
    size,
    sampleCount,
  });
  return nearestDepth.ok
    ? ok({ nearestLayer: nearestLayer.value, nearestDepth: nearestDepth.value })
    : nearestDepth;
}

export function requireSingleLayerMediumInputs(
  nearestTargets: SingleLayerMediumNearestTargets | undefined,
  backdrop: GraphTextureView | undefined,
): Result<
  { readonly nearestTargets: SingleLayerMediumNearestTargets; readonly backdrop: GraphTextureView },
  RenderGraphError
> {
  if (nearestTargets === undefined || backdrop === undefined)
    return invalidMediumDescriptor(
      'single-layer-medium',
      'backdrop',
      'resolved graph texture view',
      'missing',
      'single-layer medium graph has nearest targets and an opaque backdrop',
      'keep the shared transmission backdrop copy ahead of the Surface passes',
    );
  return ok({ nearestTargets, backdrop });
}

export interface SingleLayerMediumPassInput {
  readonly graph: RenderGraphBuilder<RenderPipelineFrame>;
  readonly size: GraphTextureDescriptor['size'];
  readonly nearestLayer: RenderPipelineTarget;
  readonly nearestDepth: RenderPipelineTarget;
  readonly color: RenderPipelineTarget;
  readonly colorResolve?: RenderPipelineTarget | undefined;
  readonly depth: RenderPipelineTarget;
  readonly sampled?: readonly RenderPipelineTarget[] | undefined;
  readonly directionalShadow?: RenderPipelineTarget | undefined;
  readonly spotShadow?: RenderPipelineTarget | undefined;
  readonly cloudShadow?: RenderPipelineTarget | undefined;
  readonly ssao?: RenderPipelineTarget | undefined;
  readonly extraAccesses?: readonly GraphAccess[] | undefined;
  readonly surfacePair: RenderPipelineSurfaceMediumPair;
  readonly gpuDriven?: RenderPipelineGpuDrivenProjection | undefined;
  readonly waterInfoTargets?: WaterInfoGraphTargets | undefined;
  readonly temporal?: RenderPipelineTarget | undefined;
  /**
   * The frame's environment. The colour pass fogs and reflects through the same
   * atmosphere tables and prefiltered sky as every other forward receiver.
   */
  readonly environment?: GraphEnvironment | undefined;
  /**
   * The opaque depth pyramid of an admitted SSR view. The colour pass traces it for
   * screen-space reflections and reads each hit from `surfacePair.opaqueColor`.
   */
  readonly reflectionDepthPyramid?: GraphTextureView | undefined;
}

export function addSingleLayerMediumPasses(
  input: SingleLayerMediumPassInput,
): Result<void, RenderGraphError> {
  const pair = input.surfacePair;
  if (pair.rawDepth.status === 'unavailable')
    return invalidMediumDescriptor(
      'single-layer-medium',
      'surfacePair.rawDepth',
      'available sampled depth view',
      pair.rawDepth.reason,
      'single-layer medium consumes a graph-paired sampled raw depth',
      'enable an owner-approved depth-copy producer before admitting the Surface passes',
    );
  const sampled = input.sampled ?? [];
  const shared = {
    selector: FORWARD_PASS_SELECTOR,
    transmissionBackdrop: pair.opaqueColor,
    surfacePair: pair,
    ...(input.extraAccesses === undefined ? {} : { extraAccesses: input.extraAccesses }),
    ...(input.waterInfoTargets === undefined ? {} : { waterInfoTargets: input.waterInfoTargets }),
  };
  const sharedLit = {
    ...shared,
    gpuDrivenFilter: 'single-layer-medium' as const,
    ...(input.environment === undefined ? {} : { environment: input.environment }),
    ...(input.directionalShadow === undefined
      ? {}
      : { directionalShadow: input.directionalShadow }),
    ...(input.spotShadow === undefined ? {} : { spotShadow: input.spotShadow }),
    ...(input.cloudShadow === undefined ? {} : { cloudShadow: input.cloudShadow }),
    ...(input.ssao === undefined ? {} : { ssao: input.ssao }),
    ...(input.gpuDriven === undefined ? {} : { gpuDriven: input.gpuDriven }),
  };
  const nearest = addTypedScenePass(input.graph, {
    ...sharedLit,
    name: 'single-layer-medium-nearest-layer',
    color: input.nearestLayer,
    depth: input.nearestDepth,
    sampled,
    colorLoadOp: 'clear',
    depthLoadOp: 'clear',
    recordMode: 'single-layer-medium-nearest-layer',
  });
  if (!nearest.ok) return nearest;

  let nearestPair: Result<SingleLayerMediumMsaaPair, RenderGraphError>;
  if (input.nearestLayer.sampleCount === 4) {
    nearestPair = addSingleLayerMediumMsaaPairProducer({
      graph: input.graph,
      label: 'single-layer-medium-nearest-resolve',
      sourceColor: input.nearestLayer,
      sourceDepth: input.nearestDepth,
      size: input.size,
    });
  } else {
    const depth = addSingleLayerMediumRawDepthProducer({
      graph: input.graph,
      label: 'single-layer-medium-nearest-depth-sampled',
      sourceColor: input.nearestLayer,
      sourceDepth: input.nearestDepth,
      size: input.size,
    });
    nearestPair = depth.ok ? ok({ color: input.nearestLayer, depth: depth.value }) : depth;
  }
  if (!nearestPair.ok) return nearestPair;

  const nearestViews = {
    surfaceNearestLayer: nearestPair.value.color.view,
    surfaceNearestDepth: nearestPair.value.depth.view,
  };
  const color = addTypedScenePass(input.graph, {
    ...sharedLit,
    ...nearestViews,
    name: 'single-layer-medium-color',
    color: input.color,
    ...(input.colorResolve === undefined ? {} : { resolve: input.colorResolve }),
    depth: input.depth,
    sampled: [...sampled, nearestPair.value.color],
    colorLoadOp: 'load',
    depthLoadOp: 'load',
    recordMode: 'single-layer-medium-color',
    ...(input.reflectionDepthPyramid === undefined
      ? {}
      : { ssrSource: { hiZ: input.reflectionDepthPyramid, color: pair.opaqueColor } }),
  });
  if (!color.ok) return color;
  if (input.temporal !== undefined) {
    const velocity = addTypedScenePass(input.graph, {
      ...shared,
      ...nearestViews,
      name: 'single-layer-medium-velocity',
      color: input.temporal,
      depth: input.depth,
      recordMode: 'single-layer-medium-color',
      passKind: 'temporal',
      colorLoadOp: 'load',
      depthLoadOp: 'load',
    });
    if (!velocity.ok) return velocity;
  }
  return ok(undefined);
}
