import type {
  GraphBuffer,
  GraphTextureView,
  RenderGraphBuilder,
  RenderGraphError,
} from '@forgeax/engine-render-graph';
import { SCENE_VELOCITY_RECONSTRUCTION_WGSL } from '@forgeax/engine-shader';
import { ok, type Result } from '@forgeax/engine-types';
import type { DepthPyramid } from '../depth-pyramid/graph';
import { addSingleLayerMediumRawDepthProducer } from '../pipeline/single-layer-medium-passes';
import type { StandardForwardReceiverInputs } from '../pipeline/standard-forward-receiver';
import { viewHzb } from '../pipeline/standard-view-hzb';
import type {
  RenderPipelineBuildContext,
  RenderPipelineBuildError,
  RenderPipelineFrame,
  RenderPipelineTarget,
  RenderPipelineTopology,
} from '../render-pipeline';
import { createRenderPipelineTarget } from '../render-pipeline';
import { addSsrSpatialPasses } from '../ssr/graph';
import { addSsrHitColor } from '../ssr/hit-color';
import { isWaterSsrAdmitted } from '../ssr/water-profile';
import { FORWARD_PASS_SELECTOR } from '../systems/pass-selector';
import {
  addTypedFullscreenPass,
  addTypedScenePass,
  type TemporalSecondaryReactivity,
  type TypedScenePassOptions,
} from '../typed-render-graph-primitives';
import { addWaterFluidGraph } from './fluid-graph';
import { addWaterSlwCompositePass, type WaterSlwCompositeEnvironment } from './slw-composite';
import { addWaterTileClassificationPasses } from './slw-tiles';

export interface WaterSlwDeferredGBuffer {
  readonly normal: RenderPipelineTarget;
  readonly material: RenderPipelineTarget;
  readonly compact: boolean;
}

interface WaterSlwGraphBaseInputs {
  readonly graph: RenderGraphBuilder<RenderPipelineFrame>;
  readonly topology: RenderPipelineTopology;
  readonly context: RenderPipelineBuildContext<RenderPipelineFrame>;
  readonly color: RenderPipelineTarget;
  /** Nearest opaque sample supplies refraction; color keeps the average display resolve. */
  readonly refractionColor?: RenderPipelineTarget;
  readonly opaqueRawDepth?: RenderPipelineTarget;
  readonly depth: RenderPipelineTarget;
  readonly depthSampleView?: GraphTextureView;
  readonly opaqueTemporal?: RenderPipelineTarget;
  readonly sceneVelocity?: RenderPipelineTarget;
  readonly environment?: WaterSlwCompositeEnvironment | undefined;
  readonly receiver: StandardForwardReceiverInputs;
  readonly view: GraphBuffer;
  readonly depthPyramid?: DepthPyramid;
  readonly width: number;
  readonly height: number;
  readonly foamSimulation:
    | { readonly kind: 'no-simulation' }
    | { readonly kind: 'produced'; readonly view: GraphTextureView };
  readonly beforeSceneColorCopy?: () => Result<void, RenderPipelineBuildError>;
}

/** SingleLayerWater writes directly on Forward or into Deferred GBuffer A/B. */
export type WaterSlwGraphInputs = WaterSlwGraphBaseInputs &
  (
    | { readonly forward: true; readonly gbuffer?: undefined }
    | { readonly forward?: false; readonly gbuffer: WaterSlwDeferredGBuffer }
  );

/** Graph identities are immutable; physical generation and completion belong to FrameReceipt. */
export interface WaterSlwGraphResources {
  readonly noWaterColor: RenderPipelineTarget;
  readonly depth: RenderPipelineTarget;
  readonly sampledDepth: GraphTextureView;
  readonly foamSimulation: GraphTextureView;
  readonly reflection?: GraphTextureView;
  readonly tileList?: GraphBuffer;
  readonly tileIndirect?: GraphBuffer;
  readonly transmissionReactivity?: TemporalSecondaryReactivity;
}

const OPAQUE_MOTION = 'forgeax.water-opaque-motion';
const TRANSMISSION_REACTIVITY = 'forgeax.water-transmission-reactivity';
const EMPTY_FULLSCREEN_PARAMS = {
  byteSize: 16,
  defaultValue: new Uint8Array(16),
} as const;

export const WATER_SLW_POST_PROCESS_PROGRAMS = [
  {
    name: OPAQUE_MOTION,
    reads: [{ key: 'input', sampleType: 'uint' as const }],
    source: `${SCENE_VELOCITY_RECONSTRUCTION_WGSL}
struct WaterReactivityVertex { @builtin(position) position: vec4f };
@vertex fn vs_main(@builtin(vertex_index) index: u32) -> WaterReactivityVertex {
  let uv = vec2f(f32((index << 1u) & 2u), f32(index & 2u));
  return WaterReactivityVertex(vec4f(uv * 2.0 - 1.0, 0.0, 1.0));
}
@group(1) @binding(0) var opaqueVelocity: texture_2d<u32>;
@fragment fn fs_main(in: WaterReactivityVertex) -> @location(0) f32 {
  let motion = textureLoad(opaqueVelocity, vec2i(in.position.xy), 0).r;
  if (motion == 0u) { return 0.0; }
  if (motion == SCENE_VELOCITY_INVALID_MOTION) { return 1.0; }
  let pixels = decodeSceneVelocity(motion) * vec2f(textureDimensions(opaqueVelocity));
  // A subpixel source displacement changes transmitted radiance while the
  // frontmost Water surface keeps its own geometry motion.
  return smoothstep(0.0625, 0.5, length(pixels));
}
`,
  },
  {
    name: TRANSMISSION_REACTIVITY,
    params: EMPTY_FULLSCREEN_PARAMS,
    reads: [
      { key: 'input', sampleType: 'unfilterable-float' as const },
      { key: 'opaque-raw-depth', sampleType: 'unfilterable-float' as const },
      { key: 'scene-depth', sampleType: 'depth' as const },
    ],
    source: `
struct WaterReactivityVertex { @builtin(position) position: vec4f };
@vertex fn vs_main(@builtin(vertex_index) index: u32) -> WaterReactivityVertex {
  let uv = vec2f(f32((index << 1u) & 2u), f32(index & 2u));
  return WaterReactivityVertex(vec4f(uv * 2.0 - 1.0, 0.0, 1.0));
}
@group(1) @binding(0) var opaqueMotion: texture_2d<f32>;
@group(1) @binding(3) var waterSceneDepth: texture_depth_2d;
@group(1) @binding(5) var opaqueRawDepth: texture_2d<f32>;
@fragment fn fs_main(in: WaterReactivityVertex) -> @location(0) f32 {
  let pixel = vec2i(in.position.xy);
  let motion = textureLoad(opaqueMotion, pixel, 0).r;
  if (motion <= 0.0) { return 0.0; }
  let waterDepth = textureLoad(waterSceneDepth, pixel, 0);
  let opaqueDepth = textureLoad(opaqueRawDepth, pixel, 0).r;
  return select(0.0, motion, waterDepth > opaqueDepth);
}
`,
  },
] as const;

function addForwardWaterOpaqueMotion(
  input: WaterSlwGraphInputs,
): Result<RenderPipelineTarget | undefined, RenderGraphError> {
  const { graph, width, height, sceneVelocity } = input;
  if (input.topology.camera?.antialias !== 'taa' || sceneVelocity?.format !== 'r32uint')
    return ok(undefined);
  const output = createRenderPipelineTarget(graph, 'water-opaque-motion', {
    format: 'r8unorm',
    size: { width, height },
  });
  if (!output.ok) return output;
  const pass = addTypedFullscreenPass(graph, {
    name: 'water-opaque-motion',
    shader: OPAQUE_MOTION,
    input: sceneVelocity,
    outputs: [output.value],
  });
  return pass.ok ? ok(output.value) : pass;
}

function addForwardWaterTransmissionReactivity(
  input: WaterSlwGraphInputs,
  opaqueMotion: RenderPipelineTarget | undefined,
  opaqueRawDepth: RenderPipelineTarget,
): Result<TemporalSecondaryReactivity | undefined, RenderGraphError> {
  if (opaqueMotion === undefined) return ok(undefined);
  const { graph, width, height, depth } = input;
  const format = 'r8unorm';
  const output = createRenderPipelineTarget(graph, 'water-transmission-reactivity', {
    format,
    size: { width, height },
  });
  if (!output.ok) return output;
  const pass = addTypedFullscreenPass(graph, {
    name: 'water-transmission-reactivity',
    shader: TRANSMISSION_REACTIVITY,
    input: opaqueMotion,
    outputs: [output.value],
    depth,
    additionalReads: [{ key: 'opaque-raw-depth', target: opaqueRawDepth }],
  });
  return pass.ok ? ok({ view: output.value.view, width, height, format }) : pass;
}

/** Publish the full-resolution water backdrop for refraction and SSR hit color. */
function copyWaterBackdrop(input: WaterSlwGraphInputs, noWaterColor: RenderPipelineTarget) {
  const { graph, width, height, color } = input;
  const source = input.refractionColor ?? color;
  return graph.addCopyPass('water-no-water-color-copy', {
    accesses: [
      { resource: source.view, usage: 'copy-src' },
      { resource: noWaterColor.view, usage: 'copy-dst' },
    ],
    encodeDirect: (encoder, _frame, resources) => {
      encoder.copyTextureToTexture(
        { texture: resources.texture(source.texture).unwrap() },
        { texture: resources.texture(noWaterColor.texture).unwrap() },
        { width, height, depthOrArrayLayers: 1 },
      );
    },
  });
}

function prepareWaterBackdrops(input: WaterSlwGraphInputs, noWaterColor: RenderPipelineTarget) {
  const { context, topology, width, height } = input;
  const underwaterTransparency = input.beforeSceneColorCopy?.();
  if (underwaterTransparency !== undefined && !underwaterTransparency.ok)
    return underwaterTransparency;
  const copied = copyWaterBackdrop(input, noWaterColor);
  if (!copied.ok) return copied;
  const useSsr =
    input.forward === true
      ? topology.inlineSsr === true &&
        !(topology.waterView?.kind === 'available' && topology.waterView.underwater)
      : isWaterSsrAdmitted(topology.ssr);
  return useSsr
    ? addSsrHitColor(context, noWaterColor, { width, height }, 'water-ssr-color')
    : ok(undefined);
}

type WaterSlwFoamInput = WaterSlwGraphInputs['foamSimulation'];
type WaterSsrAdmission = NonNullable<RenderPipelineTopology['ssr']>;
type WaterFluidGraphResources = Extract<
  ReturnType<typeof addWaterFluidGraph>,
  { ok: true }
>['value'];

function resolveWaterFoamSimulationView(
  graph: RenderGraphBuilder<RenderPipelineFrame>,
  foamInput: WaterSlwFoamInput,
): Result<GraphTextureView, RenderGraphError> {
  if (foamInput.kind === 'produced') return ok(foamInput.view);
  const target = createRenderPipelineTarget(graph, 'water-foam-simulation', {
    format: 'rgba16float',
    size: { width: 1, height: 1 },
    sampleCount: 1,
  });
  if (!target.ok) return target;
  const initialized = graph.addRasterPass('water-foam-no-simulation-initialize', {
    accesses: [{ resource: target.value.view, usage: 'color-attachment' }],
    colorAttachments: [
      {
        view: target.value.view,
        loadOp: 'clear',
        storeOp: 'store',
        clearValue: { r: 0, g: 0, b: 0, a: 1 },
      },
    ],
    encodeDirect: () => {},
  });
  if (!initialized.ok) return initialized;
  return ok(target.value.view);
}

function selectDeferredWaterRecordMode(
  compact: boolean,
  sceneVelocity: RenderPipelineTarget | undefined,
  opaqueTemporal: RenderPipelineTarget | undefined,
): TypedScenePassOptions['recordMode'] {
  if (compact) {
    if (sceneVelocity !== undefined) return 'water-deferred-compact-velocity';
    if (opaqueTemporal !== undefined) return 'water-deferred-compact-temporal';
    return 'water-deferred-compact';
  }
  if (sceneVelocity !== undefined) return 'water-deferred-full-velocity';
  if (opaqueTemporal !== undefined) return 'water-deferred-full-temporal';
  return 'water-deferred-full';
}

function addDeferredWaterSsrTrace(
  input: WaterSlwGraphInputs,
  gbuffer: WaterSlwDeferredGBuffer,
  waterSsr: WaterSsrAdmission | undefined,
  hitColor: RenderPipelineTarget | undefined,
  depthSample: GraphTextureView,
  rawDepth: GraphTextureView,
  depthPyramid: DepthPyramid | undefined,
  tiles: { readonly tileList: GraphBuffer; readonly indirect: GraphBuffer },
): Result<GraphTextureView | undefined, RenderGraphError> {
  if (waterSsr === undefined || hitColor === undefined) return ok(undefined);
  const { graph, width, height, context } = input;
  const spatial = addSsrSpatialPasses(graph, {
    admission: waterSsr,
    label: 'water-ssr',
    width,
    height,
    gbufferV2: true,
    normal: gbuffer.normal.view,
    ...(gbuffer.compact ? { compactMaterial: gbuffer.material.view } : {}),
    scene: hitColor.view,
    ...(input.opaqueTemporal === undefined ? {} : { currentTemporal: input.opaqueTemporal.view }),
    origin: {
      kind: 'gbuffer',
      depth: depthSample,
      opaqueRawDepth: rawDepth,
      tiles,
      ...(context.waterSsr === undefined ? {} : { inputParams: context.waterSsr.inputParams }),
      ...(context.ssrSceneColorHistory === undefined
        ? {}
        : { sceneColorHistory: context.ssrSceneColorHistory.view }),
    },
    view: input.view,
    ...(depthPyramid === undefined ? {} : { depthPyramid }),
  });
  if (!spatial.ok) return spatial;
  return ok(spatial.value.resources?.trace.view);
}

function resolveWaterOpaqueRawDepth(
  input: WaterSlwGraphInputs,
  sourceDepth: RenderPipelineTarget,
): Result<RenderPipelineTarget, RenderGraphError> {
  if (input.opaqueRawDepth !== undefined) return ok(input.opaqueRawDepth);
  return addSingleLayerMediumRawDepthProducer({
    graph: input.graph,
    label: 'water-no-water-raw-depth',
    sourceColor: input.color,
    sourceDepth,
    size: { width: input.width, height: input.height },
  });
}

function resolveWaterFluidAndFoam(
  input: WaterSlwGraphInputs,
): Result<
  { readonly fluid: WaterFluidGraphResources; readonly foamSimulation: GraphTextureView },
  RenderPipelineBuildError
> {
  const fluid = addWaterFluidGraph(input.context);
  if (!fluid.ok) return fluid;
  const foamInput =
    fluid.value.foam === undefined
      ? input.foamSimulation
      : { kind: 'produced' as const, view: fluid.value.foam };
  const foamResult = resolveWaterFoamSimulationView(input.graph, foamInput);
  if (!foamResult.ok) return foamResult;
  return ok({ fluid: fluid.value, foamSimulation: foamResult.value });
}

function addDeferredGBufferWaterPasses(
  input: WaterSlwGraphInputs,
  gbuffer: WaterSlwDeferredGBuffer,
  noWaterColor: RenderPipelineTarget,
  waterSsr: WaterSsrAdmission | undefined,
): Result<WaterSlwGraphResources, RenderPipelineBuildError> {
  const { graph, color, depth, receiver, topology, context, width, height } = input;
  const size = { width, height };
  const depthSampleResult =
    input.depthSampleView !== undefined
      ? ok(input.depthSampleView)
      : graph.view(depth.texture, {
          aspect: 'depth-only',
          dimension: '2d',
          label: 'water-scene-depth.sample',
        });
  if (!depthSampleResult.ok) return depthSampleResult;
  const depthSample = depthSampleResult.value;
  // Build opaque Furthest HZB before underwater translucency or water writes depth.
  const hzb =
    input.depthPyramid !== undefined
      ? ok(input.depthPyramid)
      : waterSsr === undefined
        ? ok(undefined)
        : viewHzb(context, topology, depthSample, size, undefined, 'water-hzb')();
  if (!hzb.ok) return hzb;
  const hitColor = prepareWaterBackdrops(input, noWaterColor);
  if (!hitColor.ok) return hitColor;
  const rawDepth = resolveWaterOpaqueRawDepth(input, depth);
  if (!rawDepth.ok) return rawDepth;
  const surfaceSim = resolveWaterFluidAndFoam(input);
  if (!surfaceSim.ok) return surfaceSim;
  const { fluid, foamSimulation } = surfaceSim.value;
  const motion = input.sceneVelocity ?? input.opaqueTemporal;
  const deferredTargets = [
    color,
    gbuffer.normal,
    gbuffer.material,
    ...(motion === undefined ? [] : [motion]),
  ];
  const materialPass = addTypedScenePass(graph, {
    ...receiver,
    extraAccesses: [...receiver.extraAccesses, ...(context.getWaterMeshGraphAccesses?.() ?? [])],
    selector: FORWARD_PASS_SELECTOR,
    transmissionBackdrop: noWaterColor.view,
    surfacePair: {
      opaqueColor: noWaterColor.view,
      rawDepth: { status: 'available' as const, view: rawDepth.value.view },
    },
    surfaceFoamSimulation: foamSimulation,
    surfaceFluidSimulation: fluid,
    name: 'water-slw-inner-color',
    color,
    colorTargets: deferredTargets,
    depth,
    recordMode: selectDeferredWaterRecordMode(
      gbuffer.compact,
      input.sceneVelocity,
      input.opaqueTemporal,
    ),
    colorLoadOp: deferredTargets.map(() => 'load' as const),
    depthLoadOp: 'load',
  });
  if (!materialPass.ok) return materialPass;
  const tiles = addWaterTileClassificationPasses(graph, {
    width,
    height,
    compact: gbuffer.compact,
    gbufferSource: gbuffer.compact ? gbuffer.material.view : gbuffer.normal.view,
  });
  if (!tiles.ok) return tiles;
  const tileHandles = { tileList: tiles.value.tileList, indirect: tiles.value.indirect };
  const reflection = addDeferredWaterSsrTrace(
    input,
    gbuffer,
    waterSsr,
    hitColor.value,
    depthSample,
    rawDepth.value.view,
    hzb.value,
    tileHandles,
  );
  if (!reflection.ok) return reflection;
  const composed = addWaterSlwCompositePass(graph, {
    color,
    gbufferA: gbuffer.normal.view,
    gbufferB: gbuffer.material.view,
    waterDepth: depthSample,
    opaqueRawDepth: rawDepth.value.view,
    view: input.view,
    compact: gbuffer.compact,
    environment: input.environment,
    waterSsr: reflection.value,
    tiles: tileHandles,
  });
  if (!composed.ok) return composed;
  return ok({
    noWaterColor,
    depth,
    sampledDepth: depthSample,
    foamSimulation,
    ...(reflection.value === undefined ? {} : { reflection: reflection.value }),
    tileList: tiles.value.tileList,
    tileIndirect: tiles.value.indirect,
  });
}

function selectForwardWaterRecordMode(
  sceneVelocity: RenderPipelineTarget | undefined,
  opaqueTemporal: RenderPipelineTarget | undefined,
): TypedScenePassOptions['recordMode'] {
  if (sceneVelocity !== undefined) return 'water-forward-color-velocity';
  if (opaqueTemporal !== undefined) return 'water-forward-color-temporal';
  return 'water-forward-color';
}

function addDirectForwardWaterPasses(
  input: WaterSlwGraphInputs,
  noWaterColor: RenderPipelineTarget,
): Result<WaterSlwGraphResources, RenderPipelineBuildError> {
  const { graph, color, depth, receiver, topology, context, width, height } = input;
  const size = { width, height };
  const depthSampleResult =
    input.depthSampleView !== undefined
      ? ok(input.depthSampleView)
      : graph.view(depth.texture, {
          aspect: 'depth-only',
          dimension: '2d',
          label: 'water-scene-depth.sample',
        });
  if (!depthSampleResult.ok) return depthSampleResult;
  const depthSample = depthSampleResult.value;
  const inlineSsr =
    topology.inlineSsr === true &&
    !(topology.waterView?.kind === 'available' && topology.waterView.underwater);
  const hzb =
    input.depthPyramid !== undefined
      ? ok(input.depthPyramid)
      : !inlineSsr
        ? ok(undefined)
        : viewHzb(context, topology, depthSample, size, undefined, 'water-hzb')();
  if (!hzb.ok) return hzb;
  const hitColor = prepareWaterBackdrops(input, noWaterColor);
  if (!hitColor.ok) return hitColor;
  const rawDepth = resolveWaterOpaqueRawDepth(input, depth);
  if (!rawDepth.ok) return rawDepth;
  const surfaceSim = resolveWaterFluidAndFoam(input);
  if (!surfaceSim.ok) return surfaceSim;
  const { fluid, foamSimulation } = surfaceSim.value;
  // Snapshot opaque velocity before direct Forward Water overwrites scene-velocity.
  const opaqueMotion = addForwardWaterOpaqueMotion(input);
  if (!opaqueMotion.ok) return opaqueMotion;
  const motion = input.sceneVelocity ?? input.opaqueTemporal;
  const shaded = addTypedScenePass(graph, {
    ...receiver,
    extraAccesses: [...receiver.extraAccesses, ...(context.getWaterMeshGraphAccesses?.() ?? [])],
    selector: FORWARD_PASS_SELECTOR,
    transmissionBackdrop: noWaterColor.view,
    surfacePair: {
      opaqueColor: noWaterColor.view,
      rawDepth: { status: 'available' as const, view: rawDepth.value.view },
    },
    surfaceFoamSimulation: foamSimulation,
    surfaceFluidSimulation: fluid,
    ...(hitColor.value === undefined || hzb.value === undefined
      ? {}
      : { ssrSource: { hiZ: hzb.value.pyramid, color: hitColor.value.view } }),
    name: 'water-slw-inner-color',
    color,
    depth,
    colorTargets: motion === undefined ? [color] : [color, motion],
    recordMode: selectForwardWaterRecordMode(input.sceneVelocity, input.opaqueTemporal),
    colorLoadOp: 'load',
    depthLoadOp: 'load',
  });
  if (!shaded.ok) return shaded;
  const reactivity = addForwardWaterTransmissionReactivity(
    input,
    opaqueMotion.value,
    rawDepth.value,
  );
  if (!reactivity.ok) return reactivity;
  return ok({
    noWaterColor,
    depth,
    sampledDepth: depthSample,
    foamSimulation,
    ...(reactivity.value === undefined ? {} : { transmissionReactivity: reactivity.value }),
  });
}

/** Water receiver, opaque HZB and current scene color have distinct graph edges. */
export function addWaterSlwPasses(
  input: WaterSlwGraphInputs,
): Result<WaterSlwGraphResources, RenderPipelineBuildError> {
  const { graph, color, topology, width, height } = input;
  const colorCopy = createRenderPipelineTarget(graph, 'water-no-water-color-hdr', {
    format: color.format,
    size: { width, height },
    sampleCount: 1,
  });
  if (!colorCopy.ok) return colorCopy;
  if (input.forward === true) {
    return addDirectForwardWaterPasses(input, colorCopy.value);
  }
  const waterSsr = isWaterSsrAdmitted(topology.ssr) ? topology.ssr : undefined;
  return addDeferredGBufferWaterPasses(input, input.gbuffer, colorCopy.value, waterSsr);
}
