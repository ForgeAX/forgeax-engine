import type { GraphTextureDescriptor, RenderGraphError } from '@forgeax/engine-render-graph';
import { ok, type Result } from '@forgeax/engine-types';
import { standardBloomAdmitted } from '../bloom-admission';
import { isFxaaAntialias } from '../components/camera';
import { addOutlinePasses } from '../features/outline/graph';
import type {
  RenderPipeline,
  RenderPipelineBuildContext,
  RenderPipelineFrame,
  RenderPipelineTarget,
  RenderPipelineTopology,
} from '../render-pipeline';
import { createRenderPipelineTarget } from '../render-pipeline';
import {
  addObservationCapturePass,
  addTypedOutputTransformPass,
} from '../typed-render-graph-primitives';
import { renderInternalSize } from './render-extent';
import type { StandardPipelineBuildContext } from './standard-build-context';
import { premultipliedOutlineActive } from './standard-output/layout';
import { addNativeOutputParameters, addNativeOutputPass } from './standard-output/native-gpu';
import { buildStandard, standardPipeline } from './standard-pipeline';
import {
  addEncodedOutputEffects,
  addHdrOutputEffects,
  addStandardBloom,
  encodedPostEffects,
} from './standard-post';

/** Replace only Forward's color target and finishing graph; all scene work stays shared. */
export interface StandardForwardOutput {
  readonly format: GraphTextureDescriptor['format'];
  readonly domain: NonNullable<GraphTextureDescriptor['domain']>;
  /** The finishing pass samples this scene color even when only the clear is visible. */
  readonly samplesClearColor?: true;
  build(
    context: RenderPipelineBuildContext<RenderPipelineFrame>,
    topology: RenderPipelineTopology,
    color: RenderPipelineTarget,
    depth: RenderPipelineTarget,
    surface: { readonly display?: RenderPipelineTarget; readonly storage: RenderPipelineTarget },
  ): ReturnType<RenderPipeline['build']>;
}

const PREMULTIPLIED_FORWARD_DESCRIPTOR = Symbol.for(
  'forgeax.render.premultiplied-forward-pipeline',
);

interface PremultipliedForwardDescriptor {
  readonly format: 'rgba16float' | 'rgba8unorm';
  readonly targetName: string;
}

const standardForwardBuilders = new WeakSet<RenderPipeline['build']>();
const hydratedPremultipliedPipelines = new WeakMap<RenderPipeline, typeof standardPipeline>();

function readPremultipliedDescriptor(
  pipeline: RenderPipeline | undefined,
): PremultipliedForwardDescriptor | undefined {
  if (pipeline === undefined || pipeline === null || typeof pipeline !== 'object') {
    return undefined;
  }
  const record = pipeline as unknown as Record<symbol, unknown>;
  const desc = record[PREMULTIPLIED_FORWARD_DESCRIPTOR];
  if (
    typeof desc === 'object' &&
    desc !== null &&
    ((desc as { format?: unknown }).format === 'rgba16float' ||
      (desc as { format?: unknown }).format === 'rgba8unorm') &&
    typeof (desc as { targetName?: unknown }).targetName === 'string'
  ) {
    return desc as PremultipliedForwardDescriptor;
  }
  return undefined;
}

/** Hydrate a lightweight premultiplied forward descriptor into a concrete RenderPipeline. */
export function resolvePremultipliedForwardPipeline(pipeline: RenderPipeline): RenderPipeline {
  const desc = readPremultipliedDescriptor(pipeline);
  if (desc === undefined) return pipeline;
  let resolved = hydratedPremultipliedPipelines.get(pipeline);
  if (resolved === undefined) {
    resolved = createPremultipliedForwardPipeline(desc.format, desc.targetName);
    hydratedPremultipliedPipelines.set(pipeline, resolved);
  }
  return resolved;
}

/** The registered builder owns scene raster work even when presentation is replaced. */
export function ownsStandardForwardRaster(pipeline: RenderPipeline): boolean {
  const resolved = resolvePremultipliedForwardPipeline(pipeline);
  return resolved !== undefined && resolved !== null && standardForwardBuilders.has(resolved.build);
}

export function createStandardForwardPipeline(
  output: StandardForwardOutput,
): typeof standardPipeline {
  const build: RenderPipeline['build'] = (context, topology) =>
    buildStandard(
      { ...context, forwardOutput: output },
      // The replaced output exists only on the Forward lane.
      { ...topology, opaque: { ...topology.opaque, lane: 'forward' } },
    );
  standardForwardBuilders.add(build);
  return { identity: standardPipeline.identity, build };
}

/** A renderer-owned premultiplied finishing recipe can select the same current
 * scene and shadow commands as Standard. A caller-supplied build still sees
 * its complete original topology, including every contributor and value. */
export interface PremultipliedForwardOutput extends StandardForwardOutput {
  readonly targetName: string;
  readonly targetKey: string;
}
const premultipliedOutputs = new WeakMap<RenderPipeline, PremultipliedForwardOutput>();

/** Only this built-in finishing operation writes premultiplied linear scene color directly. */
export function premultipliedForwardOutput(
  pipeline: RenderPipeline,
): PremultipliedForwardOutput | undefined {
  return premultipliedOutputs.get(resolvePremultipliedForwardPipeline(pipeline));
}

export function standardForwardTargetKey(pipeline: RenderPipeline): string | undefined {
  return premultipliedForwardOutput(pipeline)?.targetKey;
}

export function standardViewRecording(pipeline: RenderPipeline): boolean {
  const resolved = resolvePremultipliedForwardPipeline(pipeline);
  return resolved === standardPipeline || premultipliedOutputs.has(resolved);
}

export function buildStandardViewRecording(
  pipeline: RenderPipeline,
  context: StandardPipelineBuildContext,
  topology: RenderPipelineTopology,
): ReturnType<RenderPipeline['build']> {
  const output = premultipliedForwardOutput(pipeline);
  if (output === undefined) return buildStandard(context, topology, true);
  return buildStandard(
    { ...context, forwardOutput: output },
    { ...topology, opaque: { ...topology.opaque, lane: 'forward' } },
    true,
  );
}

/** Render premultiplied linear geometry, then present unassociated encoded
 * color. The target name remains available for explicit output observation. */
export function createPremultipliedForwardPipeline(
  format: 'rgba16float' | 'rgba8unorm',
  targetName: string,
): typeof standardPipeline {
  const output: PremultipliedForwardOutput = {
    targetName,
    targetKey: JSON.stringify([format, targetName]),
    samplesClearColor: true,
    format,
    domain: 'linear-hdr',
    build(context, topology, color, depth, surface) {
      const outlined = premultipliedOutlineActive(topology.camera)
        ? addOutlinePasses(context.graph, color, depth, renderInternalSize(topology), {
            premultipliedScene: true,
          })
        : ok(color);
      if (!outlined.ok) return outlined;
      const hdr = addForwardOutputBloom(context, topology, outlined.value);
      if (!hdr.ok) return hdr;
      const effected =
        topology.camera.postProcessing && topology.clearOnly !== true
          ? addHdrOutputEffects(context, topology, hdr.value)
          : hdr;
      if (!effected.ok) return effected;
      const encodedEffects =
        topology.camera.postProcessing &&
        topology.clearOnly !== true &&
        encodedPostEffects(topology, topology.preTemporalEffects ?? []).length > 0;
      const applyEncodedEffects = encodedEffects
        ? (display: RenderPipelineTarget) => addEncodedOutputEffects(context, topology, display)
        : undefined;
      const capture = context.observationCaptureDomains?.includes('final-display') === true;
      const fxaa = isFxaaAntialias(topology.camera.antialias);
      if (
        topology.clearOnly !== true &&
        topology.camera.postProcessing !== false &&
        (fxaa || topology.camera.lensEffects === true || topology.output?.whiteBalance === true)
      )
        return finishPremultipliedGrade(
          context,
          effected.value,
          surface.storage,
          targetName,
          capture,
          fxaa,
          applyEncodedEffects,
        );
      return finishPremultipliedForwardOutput(
        context.graph,
        effected.value,
        surface.storage,
        targetName,
        (context as StandardPipelineBuildContext).directFinalColor === true,
        capture,
        applyEncodedEffects,
      );
    },
  };
  const pipeline = Object.freeze(createStandardForwardPipeline(output));
  premultipliedOutputs.set(pipeline, output);
  return pipeline;
}

function presentEncodedDisplay(
  graph: RenderPipelineBuildContext<RenderPipelineFrame>['graph'],
  display: RenderPipelineTarget,
  storage: RenderPipelineTarget,
  capture: boolean,
  encodedEffects?: (
    display: RenderPipelineTarget,
  ) => Result<RenderPipelineTarget, RenderGraphError>,
) {
  const finished = encodedEffects === undefined ? ok(display) : encodedEffects(display);
  if (!finished.ok) return finished;
  if (capture) {
    const observed = addObservationCapturePass(graph, finished.value, 'final-display');
    if (!observed.ok) return observed;
  }
  return addTypedOutputTransformPass(graph, finished.value, storage, {
    outputOnly: true,
    fragmentEntryPoint: 'fs_present',
    dither: false,
  });
}

/** Reuse Standard Grade and Final for explicit camera controls on premultiplied color. */
function finishPremultipliedGrade(
  context: RenderPipelineBuildContext<RenderPipelineFrame>,
  color: RenderPipelineTarget,
  storage: RenderPipelineTarget,
  targetName: string,
  capture: boolean,
  fxaa: boolean,
  encodedEffects?: (
    display: RenderPipelineTarget,
  ) => Result<RenderPipelineTarget, RenderGraphError>,
) {
  const { graph } = context;
  const needsIntermediate = capture || encodedEffects !== undefined;
  const display = needsIntermediate
    ? createRenderPipelineTarget(graph, targetName, {
        format: 'rgba8unorm',
        size: 'surface',
        domain: 'display-encoded',
      })
    : ok(storage);
  if (!display.ok) return display;
  const parameters = addNativeOutputParameters(graph, {
    bloomIntensity: 0,
    sharpen: 0,
    dither: false,
    finishInGrade: !fxaa,
    premultiplied: true,
  });
  if (!parameters.ok) return parameters;
  const grade = fxaa
    ? createRenderPipelineTarget(graph, 'standard-grade-output', {
        format: 'rgba16float',
        size: 'surface',
        domain: 'display-encoded',
      })
    : display;
  if (!grade.ok) return grade;
  const graded = addNativeOutputPass(
    graph,
    'standard-grade',
    color,
    grade.value,
    parameters.value,
    { kind: 'grade' },
  );
  if (!graded.ok) return graded;
  if (fxaa) {
    const final = addNativeOutputPass(
      graph,
      'standard-final',
      grade.value,
      display.value,
      parameters.value,
      { kind: 'final', fxaa },
    );
    if (!final.ok) return final;
  }
  return needsIntermediate
    ? presentEncodedDisplay(graph, display.value, storage, capture, encodedEffects)
    : ok(undefined);
}

/** A requested capture owns a readable encoded image through the observation and present. */
export function finishPremultipliedForwardOutput(
  graph: RenderPipelineBuildContext<RenderPipelineFrame>['graph'],
  color: RenderPipelineTarget,
  storage: RenderPipelineTarget,
  targetName: string,
  direct: boolean,
  capture: boolean,
  encodedEffects?: (
    display: RenderPipelineTarget,
  ) => Result<RenderPipelineTarget, RenderGraphError>,
) {
  if (
    direct &&
    !capture &&
    encodedEffects === undefined &&
    color.texture !== storage.texture &&
    (storage.format === 'rgba8unorm' || storage.format === 'bgra8unorm')
  )
    return addTypedOutputTransformPass(graph, color, storage, {
      dither: false,
      fragmentEntryPoint: 'fs_premultiplied',
    });
  const display = createRenderPipelineTarget(graph, targetName, {
    format: 'rgba8unorm',
    size: 'surface',
    domain: 'display-encoded',
  });
  if (!display.ok) return display;
  const transformed = addTypedOutputTransformPass(graph, color, display.value, {
    dither: false,
    fragmentEntryPoint: 'fs_premultiplied',
  });
  if (!transformed.ok) return transformed;
  return presentEncodedDisplay(graph, display.value, storage, capture, encodedEffects);
}

/** Give custom Forward outputs the Standard HDR Bloom stage before output encoding. */
export function addForwardOutputBloom(
  context: RenderPipelineBuildContext<RenderPipelineFrame>,
  topology: RenderPipelineTopology,
  color: RenderPipelineTarget,
) {
  return standardBloomAdmitted(topology.camera)
    ? addStandardBloom(context, topology, color)
    : ok(color);
}
