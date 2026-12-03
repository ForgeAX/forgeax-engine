import type {
  GraphBuffer,
  GraphTextureView,
  RenderGraphBuilder,
  RenderGraphFrame,
} from '@forgeax/engine-render-graph';
import { RenderGraphError } from '@forgeax/engine-render-graph';
import { err, ok, type Result } from '@forgeax/engine-types';
import {
  computePipelineError,
  createComputeStatePreparation,
  type GraphPassBinding,
  GraphPassBindings,
  resolvedGraphBuffer,
} from '../compute-graph-state';
import type { DepthPyramid } from '../depth-pyramid/graph';
import { GPU_SHADER_STAGE_COMPUTE } from '../gpu-stage';
import {
  addFullscreenRasterStage,
  createRasterState,
  type RasterState,
} from '../raster-graph-state';
import { registerScenePipelinePreparation } from '../record/scene-pipeline-preparation';
import { VIEW_UNIFORM_BYTES } from '../record/view-ubo';
import type { RenderPipelineFrame } from '../render-pipeline';
import type { SsrSpatialAdmission } from './admission';
import {
  createSsrSpatialResources,
  estimateSsrSpatialMemory,
  type SsrSpatialResources,
} from './resources';
import {
  type SsrGBufferInput,
  ssrGBufferConstants,
  ssrShaderGBufferMismatch,
} from './shader-layout';
import { WATER_SSR_DEFAULT_PROFILE } from './water-profile';

interface SsrTracePlan {
  readonly resolution: 'full' | 'half';
  readonly hizIterations: number;
  readonly linearIterations: number;
  readonly refineSteps: number;
}

interface WaterSsrTracePlan extends SsrTracePlan {
  readonly resolution: 'full';
  readonly algorithm: 'furthest-hzb-fixed-steps';
  readonly refinement: 'depth-crossing';
  readonly profile: typeof WATER_SSR_DEFAULT_PROFILE;
}

export function buildSsrTracePlan(
  budget?: import('../quality').RenderQualityBudgets['ssr'],
): SsrTracePlan {
  return Object.freeze({
    resolution: budget?.resolutionScale === 0.5 ? 'half' : 'full',
    hizIterations: budget?.hizIterations ?? 64,
    linearIterations: budget?.linearIterations ?? 1024,
    refineSteps: budget?.refineSteps ?? 5,
  });
}

export interface SsrSpatialGraphInputs extends SsrGBufferInput {
  readonly quality?: import('../quality').RenderQualityBudgets['ssr'] | undefined;
  readonly execution?: 'compute' | 'fragment';
  readonly label?: string;
  /** Independent displaced receiver; hit admission still reads the opaque scene. */
  readonly origin?:
    | Readonly<{
        readonly kind?: 'legacy';
        depth: GraphTextureView;
        normal: GraphTextureView;
        coverage: GraphTextureView;
        inputParams?: GraphBuffer;
        sceneColorHistory?: GraphTextureView;
      }>
    | Readonly<{
        readonly kind: 'gbuffer';
        depth: GraphTextureView;
        opaqueRawDepth: GraphTextureView;
        inputParams?: GraphBuffer;
        sceneColorHistory?: GraphTextureView;
        tiles?: Readonly<{
          tileList: GraphBuffer;
          indirect: GraphBuffer;
        }>;
      }>;
  readonly admission: SsrSpatialAdmission;
  readonly width: number;
  readonly height: number;
  readonly depth?: GraphTextureView;
  /** Both receiver types trace the furthest bound of opaque scene depth. */
  readonly depthPyramid?: DepthPyramid;
  readonly normal?: GraphTextureView;
  /** Current radiance is the fallback when temporal scene color is unavailable. */
  readonly scene?: GraphTextureView;
  readonly sceneColorHistory?: GraphTextureView | undefined;
  readonly forwardSampleCount?: 1 | 4 | undefined;
  /** Standard temporal-v1 source metadata, needed by trace even without history. */
  readonly currentTemporal?: GraphTextureView;
  /** Lighting-owned exact material coverage in alpha; RGB stays with composition. */
  readonly fallback?: GraphTextureView;
  /** Shared Standard View UBO used to reconstruct world-space SSR rays. */
  readonly view?: GraphBuffer;
}

export interface SsrSpatialGraphProjection {
  readonly enabled: boolean;
  readonly passNames: readonly string[];
  readonly resources: SsrSpatialResources | undefined;
  readonly trace: SsrTracePlan | WaterSsrTracePlan | undefined;
  /** SSR source reactivity reconstructed onto the presentation lattice. */
  readonly reactivity: GraphTextureView | undefined;
  /** Lattice and storage of `reactivity`; consumers size derived copies from it. */
  readonly reactivitySurface:
    | {
        readonly width: number;
        readonly height: number;
        readonly format: 'rgba8unorm' | 'r32float';
      }
    | undefined;
}

function ssrDescriptorError(
  field: string,
  expected: string,
  hint: string,
  detailExpected: string,
  actual: string,
  resourceLabel = 'forgeax::ssr',
): RenderGraphError {
  return new RenderGraphError({
    code: 'resource-descriptor-invalid',
    expected,
    hint,
    detail: { resourceLabel, field, expected: detailExpected, actual },
  });
}

function missingInput(field: string, actual = 'missing'): Result<never, RenderGraphError> {
  return err(
    ssrDescriptorError(
      field,
      `admitted SSR spatial graph input '${field}'`,
      `provide the Standard '${field}' graph view before building SSR`,
      'typed graph view',
      actual,
    ),
  );
}

function shaderSource(
  frame: RenderGraphFrame,
  input: SsrGBufferInput = {},
): string | import('@forgeax/engine-types').ShaderSource | undefined {
  const sources = (frame as RenderPipelineFrame).ssrShaders;
  const mismatch = ssrShaderGBufferMismatch(sources, input);
  if (mismatch !== undefined)
    throw ssrDescriptorError(
      'gbuffer',
      `${mismatch.expected} SSR readers`,
      'Rebuild the Engine shader manifest.',
      mismatch.expected,
      mismatch.actual,
      'ssr',
    );
  return sources?.trace;
}

/**
 * Project the M1 spatial chain into the caller's typed graph.
 *
 * A non-admitted result exits before resource creation. The graph owns all
 * transient views and dependencies; this module never creates an encoder,
 * queue submission, public handle, or second renderer.
 */
function requiredSsrInputs(input: SsrSpatialGraphInputs) {
  const { depth, normal, scene, fallback, currentTemporal, depthPyramid, origin } = input;
  if (scene === undefined) return missingInput('scene');
  if (depthPyramid === undefined) return missingInput('depthPyramid');
  if (normal === undefined) return missingInput('normal');
  if (currentTemporal === undefined) return missingInput('currentTemporal');
  if (origin?.kind === 'gbuffer') {
    return ok({ scene, depthPyramid, depth, normal, fallback, currentTemporal });
  }
  if (depth === undefined) return missingInput('depth');
  if (fallback === undefined) return missingInput('fallback');
  return ok({ scene, depthPyramid, depth, normal, fallback, currentTemporal });
}

function admitSsrDescriptorCapacity(input: SsrSpatialGraphInputs) {
  const memory = estimateSsrSpatialMemory(input, {
    resolutionScale: input.origin === undefined ? input.quality?.resolutionScale : 1,
    water: input.origin !== undefined,
    execution: input.execution ?? 'compute',
    depthPyramidBytes: input.depthPyramid?.plan.levels.reduce(
      (bytes, level) => bytes + level.width * level.height * Float32Array.BYTES_PER_ELEMENT,
      0,
    ),
    forward: input.admission.lane === 'forward' || input.admission.lane === 'cpu-webgl2',
    ...(input.forwardSampleCount === undefined
      ? {}
      : { forwardSampleCount: input.forwardSampleCount }),
  });
  if (!memory.withinBudget)
    return err(
      ssrDescriptorError(
        'descriptorBytes',
        'SSR descriptors fit the 320 MiB per-view budget',
        'reduce the internal render extent before requesting SSR',
        `<=${memory.budgetBytes}`,
        String(memory.ssrOwnedBytes),
      ),
    );
  return ok(undefined);
}

/** Water keeps its own full-density receiver; opaque SSR uses its declared trace lattice. */
function createTraceResources<FrameCtx extends RenderGraphFrame>(
  graph: RenderGraphBuilder<FrameCtx>,
  input: SsrSpatialGraphInputs,
  label: string,
): Result<SsrSpatialResources, RenderGraphError> {
  return createSsrSpatialResources(
    graph,
    { width: input.width, height: input.height },
    label,
    input.origin === undefined ? input.quality?.resolutionScale : 1,
    input.origin !== undefined,
  );
}

function traceInputs(
  input: SsrSpatialGraphInputs,
  required: Extract<ReturnType<typeof requiredSsrInputs>, { ok: true }>['value'],
): GraphPassBinding[] {
  const { origin, compactMaterial } = input;
  if (origin?.kind === 'gbuffer') {
    const slots: GraphPassBinding[] = [
      { binding: 1, view: required.normal, sampleType: 'uint' },
      { binding: 2, view: required.scene, sampleType: 'unfilterable-float' },
      { binding: 3, view: required.depthPyramid.pyramid, sampleType: 'unfilterable-float' },
      { binding: 7, view: required.currentTemporal, sampleType: 'unfilterable-float' },
      { binding: 9, view: origin.depth, sampleType: 'depth' },
      { binding: 12, buffer: origin.inputParams },
      {
        binding: 13,
        view: origin.sceneColorHistory ?? input.sceneColorHistory ?? required.scene,
        sampleType: 'unfilterable-float',
      },
      { binding: 16, view: origin.opaqueRawDepth, sampleType: 'unfilterable-float' },
      { binding: 5, buffer: input.view, size: VIEW_UNIFORM_BYTES },
    ];
    if (compactMaterial !== undefined)
      slots.push({ binding: 14, view: compactMaterial, sampleType: 'uint' });
    if (origin.tiles !== undefined)
      slots.push({
        binding: 15,
        buffer: origin.tiles.tileList,
        storageAccess: 'storage-read',
        readOnlyStorage: true,
      });
    return slots;
  }
  const slots: GraphPassBinding[] = [
    { binding: 1, view: required.normal, sampleType: 'uint' },
    { binding: 2, view: required.scene, sampleType: 'unfilterable-float' },
    { binding: 3, view: required.depthPyramid.pyramid, sampleType: 'unfilterable-float' },
    { binding: 7, view: required.currentTemporal, sampleType: 'unfilterable-float' },
  ];
  if (required.depth !== undefined)
    slots.unshift({ binding: 0, view: required.depth, sampleType: 'depth' });
  if (required.fallback !== undefined)
    slots.push({ binding: 6, view: required.fallback, sampleType: 'unfilterable-float' });
  if (compactMaterial !== undefined)
    slots.push({ binding: 14, view: compactMaterial, sampleType: 'uint' });
  if (origin !== undefined)
    slots.push(
      { binding: 9, view: origin.depth, sampleType: 'depth' },
      { binding: 10, view: origin.normal, sampleType: 'uint' },
      { binding: 11, view: origin.coverage, sampleType: 'unfilterable-float' },
      { binding: 12, buffer: origin.inputParams },
    );
  slots.push(
    {
      binding: 13,
      view: origin?.sceneColorHistory ?? input.sceneColorHistory ?? required.scene,
      sampleType: 'unfilterable-float',
    },
    { binding: 5, buffer: input.view, size: VIEW_UNIFORM_BYTES },
  );
  return slots;
}

function ssrComputeEntryPoint(
  origin: SsrSpatialGraphInputs['origin'],
  compactMaterial: GraphTextureView | undefined,
): string {
  if (origin === undefined) {
    return compactMaterial === undefined ? 'ssr_trace' : 'ssr_trace_compact';
  }
  if (origin.kind === 'gbuffer') {
    const layout = compactMaterial !== undefined ? 'compact' : 'full';
    const tiled = origin.tiles !== undefined ? '_tiled' : '';
    const history = origin.sceneColorHistory !== undefined ? '_history' : '';
    return `ssr_water_trace_gbuffer_${layout}${tiled}${history}`;
  }
  return origin.sceneColorHistory === undefined ? 'ssr_water_trace' : 'ssr_water_trace_history';
}

function addSsrComputeTracePass<FrameCtx extends RenderGraphFrame>(
  graph: RenderGraphBuilder<FrameCtx>,
  input: SsrSpatialGraphInputs,
  name: string,
  slots: GraphPassBinding[],
  resources: SsrSpatialResources,
): Result<void, RenderGraphError> {
  const { trace, hitReactivity } = resources;
  const { origin, compactMaterial } = input;
  slots.push({ binding: 4, view: trace.view, storageFormat: 'rgba16float' });
  if (hitReactivity !== undefined) {
    slots.push({ binding: 8, view: hitReactivity, storageFormat: 'r32float' });
  }
  const bindings = new GraphPassBindings(slots);
  const traceEntryPoint = ssrComputeEntryPoint(origin, compactMaterial);
  const hasOriginParams = origin === undefined || origin.inputParams !== undefined;
  const prepareTrace = createComputeStatePreparation(
    (frame) =>
      input.view === undefined || !hasOriginParams ? undefined : shaderSource(frame, input),
    'ssr_trace',
    bindings.layout(GPU_SHADER_STAGE_COMPUTE),
    traceEntryPoint,
    ssrGBufferConstants(input),
  );
  registerScenePipelinePreparation(
    graph as unknown as RenderGraphBuilder<RenderPipelineFrame>,
    (frame) => {
      prepareTrace(frame);
      return false;
    },
    'utility',
  );
  const indirectBuffer = origin?.kind === 'gbuffer' ? origin.tiles?.indirect : undefined;
  return graph.addComputePass(name, {
    accesses: [
      ...bindings.accesses(),
      ...(indirectBuffer === undefined
        ? []
        : [{ resource: indirectBuffer, usage: 'indirect-read' as const }]),
    ],
    encode({ pass, frame, resources: resolver }) {
      // Structural inspection may omit the View; physical dispatch requires its current UBO.
      if (input.view === undefined || !hasOriginParams) {
        shaderSource(frame, input);
        return;
      }
      const state = prepareTrace(frame);
      if (state === undefined) return;
      pass.setPipeline(state.pipeline);
      pass.setBindGroup(0, bindings.bind(frame, resolver, state));
      if (indirectBuffer !== undefined) {
        pass.dispatchWorkgroupsIndirect(resolvedGraphBuffer(resolver, indirectBuffer), 0);
      } else {
        pass.dispatchWorkgroups(Math.ceil(trace.width / 8), Math.ceil(trace.height / 8), 1);
      }
    },
  });
}

export function addSsrSpatialPasses<FrameCtx extends RenderGraphFrame>(
  graph: RenderGraphBuilder<FrameCtx>,
  input: SsrSpatialGraphInputs,
): Result<SsrSpatialGraphProjection, RenderGraphError> {
  if (input.admission.status !== 'admitted') {
    return ok({
      enabled: false,
      passNames: Object.freeze([]),
      resources: undefined,
      trace: undefined,
      reactivity: undefined,
      reactivitySurface: undefined,
    });
  }
  const required = requiredSsrInputs(input);
  if (!required.ok) return required;
  const { depthPyramid } = required.value;
  const capacity = admitSsrDescriptorCapacity(input);
  if (!capacity.ok) return capacity;
  const label = input.label ?? 'ssr';
  const origin = input.origin;
  const compactMaterial = input.compactMaterial;
  if (compactMaterial !== undefined && input.gbufferV2 !== true)
    return missingInput('Default GBuffer B with its matching normal layout');
  if (depthPyramid.reduction !== 'furthest')
    return missingInput('furthest depthPyramid', depthPyramid.reduction);

  const resources = createTraceResources(graph, input, label);
  if (!resources.ok) return resources;
  const { trace, hitReactivity } = resources.value;
  const fragment = input.execution === 'fragment';
  const slots = traceInputs(input, required.value);
  const name = fragment ? 'ssr-trace' : `${label}-trace`;
  let added: Result<void, RenderGraphError>;
  if (fragment) {
    if (hitReactivity === undefined) return missingInput('compute execution for Water SSR');
    const bindings = new GraphPassBindings(slots);
    let state: RasterState | undefined;
    added = addFullscreenRasterStage(
      graph,
      name,
      bindings,
      [trace.view, hitReactivity],
      (frame: RenderGraphFrame) => {
        const sources = (frame as RenderPipelineFrame).ssrShaders;
        const mismatch = ssrShaderGBufferMismatch(sources, input);
        if (mismatch !== undefined)
          throw computePipelineError(
            `SSR ${mismatch.expected} source contract; rebuild the Engine shader manifest`,
          );
        if (sources?.traceFragment === undefined || input.view === undefined)
          throw computePipelineError(`${name} published source and View`);
        state ??= createRasterState(
          frame,
          sources.traceFragment,
          'ssr_trace_fragment',
          bindings.layout(2),
          'ssr_fullscreen',
          input.forwardSampleCount !== undefined && input.sceneColorHistory !== undefined
            ? 'ssr_trace_fragment_history'
            : compactMaterial === undefined
              ? 'ssr_trace_fragment'
              : 'ssr_trace_fragment_compact',
          ['rgba16float', 'r32float'],
          { ...ssrGBufferConstants(input) },
        );
        return state;
      },
    );
  } else {
    added = addSsrComputeTracePass(graph, input, name, slots, resources.value);
  }
  if (!added.ok) return added;
  return ok({
    enabled: true,
    passNames: Object.freeze([name]),
    resources: resources.value,
    trace:
      origin === undefined
        ? buildSsrTracePlan(input.quality)
        : {
            ...buildSsrTracePlan(input.quality),
            resolution: 'full',
            algorithm: 'furthest-hzb-fixed-steps',
            refinement: 'depth-crossing',
            profile: WATER_SSR_DEFAULT_PROFILE,
          },
    reactivity: hitReactivity,
    reactivitySurface:
      hitReactivity === undefined
        ? undefined
        : { width: trace.width, height: trace.height, format: 'r32float' },
  });
}
