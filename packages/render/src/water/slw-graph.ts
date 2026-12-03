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
import type { SsrGBufferInput } from '../ssr/shader-layout';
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

export interface WaterSlwGraphInputs {
  readonly graph: RenderGraphBuilder<RenderPipelineFrame>;
  readonly topology: RenderPipelineTopology;
  readonly context: RenderPipelineBuildContext<RenderPipelineFrame>;
  readonly color: RenderPipelineTarget;
  readonly forward?: true;
  /** Nearest opaque sample supplies refraction; color keeps the average display resolve. */
  readonly refractionColor?: RenderPipelineTarget;
  readonly opaqueRawDepth?: RenderPipelineTarget;
  readonly depth: RenderPipelineTarget;
  readonly depthSampleView?: GraphTextureView;
  readonly opaqueTemporal?: RenderPipelineTarget;
  readonly sceneVelocity?: RenderPipelineTarget;
  readonly opaqueSurface?: SsrGBufferInput & {
    readonly normal: RenderPipelineTarget;
    readonly fallback: RenderPipelineTarget;
  };
  /** Deferred GBuffer A/B reused with ShadingModel ID 10 (Compact) or bit 20 (Full). */
  readonly gbuffer?: Readonly<{
    readonly normal: RenderPipelineTarget;
    readonly material: RenderPipelineTarget;
    readonly compact: boolean;
  }>;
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

/** Graph identities are immutable; physical generation and completion belong to FrameReceipt. */
export interface WaterSlwGraphResources {
  readonly noWaterColor: RenderPipelineTarget;
  readonly depth: RenderPipelineTarget;
  readonly sampledDepth: GraphTextureView;
  readonly normal?: RenderPipelineTarget;
  readonly coverage?: RenderPipelineTarget;
  readonly optics?: RenderPipelineTarget;
  readonly captureSky?: RenderPipelineTarget;
  readonly reflectionWeight?: RenderPipelineTarget;
  readonly foamSimulation: GraphTextureView;
  readonly reflection?: GraphTextureView;
  readonly tileList?: GraphBuffer;
  readonly tileIndirect?: GraphBuffer;
  readonly transmissionReactivity?: TemporalSecondaryReactivity;
}

const COMPOSITE_CAPTURE = 'forgeax.water-slw-capture-composite';
const COMPOSITE_SSR = 'forgeax.water-slw-ssr-composite';
const OPAQUE_MOTION = 'forgeax.water-opaque-motion';
const TRANSMISSION_REACTIVITY = 'forgeax.water-transmission-reactivity';
const EMPTY_FULLSCREEN_PARAMS = {
  byteSize: 16,
  defaultValue: new Uint8Array(16),
} as const;

function compositeSource(ssr: boolean): string {
  return `
struct VertexOutput { @builtin(position) position: vec4<f32> };
@group(1) @binding(0) var noWaterScene: texture_2d<f32>;
@group(1) @binding(1) var sceneSampler: sampler;
@group(1) @binding(2) var waterOptics: texture_2d<f32>;
@group(1) @binding(3) var waterCaptureSky: texture_2d<f32>;
@group(1) @binding(4) var waterReflectionWeight: texture_2d<f32>;
${ssr ? '@group(1) @binding(5) var waterSsr: texture_2d<f32>;' : ''}
@vertex fn vs_main(@builtin(vertex_index) vertex: u32) -> VertexOutput {
  var positions = array<vec2<f32>, 3>(vec2<f32>(-1.0, -1.0), vec2<f32>(3.0, -1.0), vec2<f32>(-1.0, 3.0));
  return VertexOutput(vec4<f32>(positions[vertex], 0.0, 1.0));
}
@fragment fn fs_main(input: VertexOutput) -> @location(0) vec4<f32> {
  let pixel = vec2<i32>(input.position.xy);
  let original = textureLoad(noWaterScene, pixel, 0);
  let optical = textureLoad(waterOptics, pixel, 0);
  let capture = textureLoad(waterCaptureSky, pixel, 0).rgb;
  let weight = textureLoad(waterReflectionWeight, pixel, 0).r;
  ${ssr ? 'let ssr = textureLoad(waterSsr, pixel, 0); let reflected = ssr.rgb + capture * (1.0 - ssr.a);' : 'let reflected = capture;'}
  return vec4<f32>(mix(original.rgb, optical.rgb + reflected * weight, optical.a), original.a);
}`;
}

export const WATER_SLW_POST_PROCESS_PROGRAMS = [
  {
    name: COMPOSITE_CAPTURE,
    source: compositeSource(false),
    reads: ['input', 'water-optics', 'water-capture-sky', 'water-reflection-weight'],
  },
  {
    name: COMPOSITE_SSR,
    source: compositeSource(true),
    reads: ['input', 'water-optics', 'water-capture-sky', 'water-reflection-weight', 'water-ssr'],
  },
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

/** Publish the full-resolution water backdrops for refraction and composition. */
function copyWaterBackdrops(
  input: WaterSlwGraphInputs,
  noWaterColor: RenderPipelineTarget,
  displayColor: RenderPipelineTarget,
) {
  const { graph, width, height, color } = input;
  return graph.addCopyPass('water-no-water-color-copy', {
    accesses: [
      { resource: (input.refractionColor ?? color).view, usage: 'copy-src' },
      { resource: noWaterColor.view, usage: 'copy-dst' },
      ...(displayColor === noWaterColor
        ? []
        : [
            { resource: color.view, usage: 'copy-src' as const },
            { resource: displayColor.view, usage: 'copy-dst' as const },
          ]),
    ],
    encodeDirect: (encoder, _frame, resources) => {
      encoder.copyTextureToTexture(
        { texture: resources.texture((input.refractionColor ?? color).texture).unwrap() },
        { texture: resources.texture(noWaterColor.texture).unwrap() },
        { width, height, depthOrArrayLayers: 1 },
      );
      if (displayColor !== noWaterColor)
        encoder.copyTextureToTexture(
          { texture: resources.texture(color.texture).unwrap() },
          { texture: resources.texture(displayColor.texture).unwrap() },
          { width, height, depthOrArrayLayers: 1 },
        );
    },
  });
}

function prepareWaterBackdrops(
  input: WaterSlwGraphInputs,
  noWaterColor: RenderPipelineTarget,
  displayColor: RenderPipelineTarget,
) {
  const { context, topology, width, height } = input;
  const underwaterTransparency = input.beforeSceneColorCopy?.();
  if (underwaterTransparency !== undefined && !underwaterTransparency.ok)
    return underwaterTransparency;
  const copied = copyWaterBackdrops(input, noWaterColor, displayColor);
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

/** Preserve the opaque depth only when an intervening stage can replace it. */
function prepareWaterDepth(input: WaterSlwGraphInputs, preserveOpaqueDepth: boolean) {
  const { graph, depth, width, height } = input;
  const createDepth = (name: string) =>
    createRenderPipelineTarget(graph, name, {
      format: depth.format,
      size: { width, height },
      sampleCount: 1,
    });
  const waterDepth = createDepth('water-prepass-depth');
  if (!waterDepth.ok) return waterDepth;
  // Underwater translucency can write scene depth before Water SSR reads it.
  const opaqueDepth = preserveOpaqueDepth ? createDepth('water-no-water-depth') : ok(depth);
  if (!opaqueDepth.ok) return opaqueDepth;
  const opaqueDepthView = graph.view(opaqueDepth.value.texture, {
    aspect: 'depth-only',
    dimension: '2d',
    label: 'water-opaque-depth.sample',
  });
  if (!opaqueDepthView.ok) return opaqueDepthView;
  const copiedDepths =
    opaqueDepth.value === depth ? [waterDepth.value] : [waterDepth.value, opaqueDepth.value];
  const copied = graph.addCopyPass('water-depth-copy', {
    accesses: [
      { resource: depth.view, usage: 'copy-src' },
      ...copiedDepths.map((target) => ({ resource: target.view, usage: 'copy-dst' as const })),
    ],
    encodeDirect: (encoder, _frame, resources) => {
      const source = resources.texture(depth.texture).unwrap();
      for (const target of copiedDepths)
        encoder.copyTextureToTexture(
          { texture: source },
          { texture: resources.texture(target.texture).unwrap() },
          { width, height, depthOrArrayLayers: 1 },
        );
    },
  });
  if (!copied.ok) return copied;
  return ok({
    waterDepth: waterDepth.value,
    opaqueDepth: opaqueDepth.value,
    opaqueDepthView: opaqueDepthView.value,
  });
}

type WaterSlwFoamInput = WaterSlwGraphInputs['foamSimulation'];
type WaterSlwDeferredGBuffer = NonNullable<WaterSlwGraphInputs['gbuffer']>;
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
  const hitColor = prepareWaterBackdrops(input, noWaterColor, noWaterColor);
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
  const hitColor = prepareWaterBackdrops(input, noWaterColor, noWaterColor);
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
  const { graph, color, depth, receiver, topology, context, width, height } = input;
  const waterSsr =
    input.forward !== true && isWaterSsrAdmitted(topology.ssr) ? topology.ssr : undefined;
  const size = { width, height };
  const make = (name: string, format: RenderPipelineTarget['format']) =>
    createRenderPipelineTarget(graph, name, { format, size, sampleCount: 1 });
  const colorCopy = make('water-no-water-color-hdr', color.format);
  if (!colorCopy.ok) return colorCopy;
  const noWaterColor = colorCopy.value;
  if (input.forward !== true && input.gbuffer !== undefined) {
    return addDeferredGBufferWaterPasses(input, input.gbuffer, noWaterColor, waterSsr);
  }
  if (input.forward === true) {
    return addDirectForwardWaterPasses(input, noWaterColor);
  }
  const display =
    input.refractionColor === undefined
      ? ok(noWaterColor)
      : make('water-no-water-display-hdr', color.format);
  if (!display.ok) return display;
  const displayColor = display.value;
  const depths = prepareWaterDepth(
    input,
    waterSsr !== undefined && input.beforeSceneColorCopy !== undefined,
  );
  if (!depths.ok) return depths;
  const { waterDepth, opaqueDepth, opaqueDepthView } = depths.value;
  const buildWaterHzb = (): Result<DepthPyramid | undefined, RenderGraphError> => {
    if (input.depthPyramid !== undefined) return ok(input.depthPyramid);
    if (waterSsr === undefined) return ok(undefined);
    return viewHzb(context, topology, opaqueDepthView, size, undefined, 'water-hzb')();
  };
  const hzb = buildWaterHzb();
  if (!hzb.ok) return hzb;
  const depthPyramid = hzb.value;
  const rawDepth = resolveWaterOpaqueRawDepth(input, opaqueDepth);
  if (!rawDepth.ok) return rawDepth;
  const surfaceSim = resolveWaterFluidAndFoam(input);
  if (!surfaceSim.ok) return surfaceSim;
  const fluid = ok(surfaceSim.value.fluid);
  const foamSimulation = surfaceSim.value.foamSimulation;
  const waterDepthView = graph.view(waterDepth.texture, {
    aspect: 'depth-only',
    dimension: '2d',
    label: 'water-prepass-depth.sample',
  });
  if (!waterDepthView.ok) return waterDepthView;
  const finishWaterSlwPasses = () => {
    const normal =
      waterSsr === undefined ? ok(undefined) : make('water-normal-roughness', 'r32uint');
    if (!normal.ok) return normal;
    const coverage = make('water-mask', 'rgba16float');
    if (!coverage.ok) return coverage;
    const depthMotion = input.sceneVelocity ?? input.opaqueTemporal;
    const depthAttachments = [
      ...(normal.value === undefined ? [] : [normal.value]),
      coverage.value,
      ...(depthMotion === undefined ? [] : [depthMotion]),
    ];
    const depthMode: TypedScenePassOptions['recordMode'] =
      normal.value !== undefined
        ? 'water-prepass'
        : depthMotion !== undefined && depthMotion === input.sceneVelocity
          ? 'water-depth-velocity'
          : depthMotion !== undefined
            ? 'water-visibility'
            : 'water-coverage';
    const surfacePair = {
      opaqueColor: noWaterColor.view,
      rawDepth: { status: 'available' as const, view: rawDepth.value.view },
    };
    const shared = {
      ...receiver,
      extraAccesses: [...receiver.extraAccesses, ...(context.getWaterMeshGraphAccesses?.() ?? [])],
      selector: FORWARD_PASS_SELECTOR,
      transmissionBackdrop: noWaterColor.view,
      surfacePair,
      surfaceFoamSimulation: foamSimulation,
      surfaceFluidSimulation: fluid.value,
    };
    const prepass = addTypedScenePass(graph, {
      ...shared,
      transmissionBackdrop: color.view,
      surfacePair: { ...surfacePair, opaqueColor: color.view },
      name: 'water-depth-prepass',
      color: normal.value ?? coverage.value,
      colorTargets: depthAttachments,
      depth: waterDepth,
      recordMode: depthMode,
      colorLoadOp: depthAttachments.map((target) => (target === depthMotion ? 'load' : 'clear')),
      depthLoadOp: 'load',
      colorClearValues: [
        ...(normal.value === undefined ? [] : [[0, 0, 0, 0] as const]),
        [0, 0, 0, 0],
        [0, 0, -1, 1],
      ],
    });
    if (!prepass.ok) return prepass;
    const hitColor = prepareWaterBackdrops(input, noWaterColor, displayColor);
    if (!hitColor.ok) return hitColor;
    const nearestDepth = addSingleLayerMediumRawDepthProducer({
      graph,
      label: 'water-nearest-raw-depth',
      sourceColor: coverage.value,
      sourceDepth: waterDepth,
      size,
    });
    if (!nearestDepth.ok) return nearestDepth;
    const addDeferredWaterShading = () => {
      const optics = make('water-slw-optics-hdr', 'rgba16float');
      if (!optics.ok) return optics;
      const captureSky = make('water-capture-sky-hdr', 'rgba16float');
      if (!captureSky.ok) return captureSky;
      const reflectionWeight = make('water-env-brdf-shore-weight', 'rgba16float');
      if (!reflectionWeight.ok) return reflectionWeight;
      let reflection: GraphTextureView | undefined;
      const addWaterSpatialReflection = () => {
        if (waterSsr !== undefined && normal.value !== undefined && hitColor.value !== undefined) {
          const spatial = addSsrSpatialPasses(graph, {
            admission: waterSsr,
            label: 'water-ssr',
            width,
            height,
            depth: opaqueDepthView,
            ...(input.opaqueSurface === undefined
              ? {}
              : {
                  ...input.opaqueSurface,
                  normal: input.opaqueSurface.normal.view,
                  fallback: input.opaqueSurface.fallback.view,
                }),
            scene: hitColor.value.view,
            ...(input.opaqueTemporal === undefined
              ? {}
              : { currentTemporal: input.opaqueTemporal.view }),
            origin: {
              depth: waterDepthView.value,
              normal: normal.value.view,
              coverage: coverage.value.view,
              ...(context.waterSsr === undefined
                ? {}
                : { inputParams: context.waterSsr.inputParams }),
              ...(context.ssrSceneColorHistory === undefined
                ? {}
                : { sceneColorHistory: context.ssrSceneColorHistory.view }),
            },
            view: input.view,
            ...(depthPyramid === undefined ? {} : { depthPyramid }),
          });
          if (!spatial.ok) return spatial;
          reflection = spatial.value.resources?.trace.view;
        }
        return undefined;
      };
      const spatialReflectionFailure = addWaterSpatialReflection();
      if (spatialReflectionFailure !== undefined) return spatialReflectionFailure;
      // Trace reads the original opaque depth before the optics pass can write it.
      // Empty optical pixels have no Water coverage; the composite retains the paired scene there.
      const optical = addTypedScenePass(graph, {
        ...shared,
        name: 'water-slw-inner-color',
        color: optics.value,
        colorTargets: [optics.value, captureSky.value, reflectionWeight.value],
        depth,
        recordMode: 'water-color',
        colorLoadOp: 'clear',
        clearColor: [0, 0, 0, 0],
        depthLoadOp: 'load',
        surfaceNearestLayer: coverage.value.view,
        surfaceNearestDepth: nearestDepth.value.view,
      });
      if (!optical.ok) return optical;
      const composeWaterSlwReflection = () => {
        const composed = addTypedFullscreenPass(graph, {
          name: 'water-reflection-composite',
          shader: reflection === undefined ? COMPOSITE_CAPTURE : COMPOSITE_SSR,
          input: displayColor,
          outputs: [color],
          additionalReads: [
            { key: 'water-optics', target: optics.value },
            { key: 'water-capture-sky', target: captureSky.value },
            { key: 'water-reflection-weight', target: reflectionWeight.value },
            ...(reflection === undefined
              ? []
              : [{ key: 'water-ssr', target: { ...captureSky.value, view: reflection } }]),
          ],
        });
        if (!composed.ok) return composed;
        return ok({
          noWaterColor,
          depth: waterDepth,
          ...(normal.value === undefined ? {} : { normal: normal.value }),
          coverage: coverage.value,
          sampledDepth: waterDepthView.value,
          optics: optics.value,
          captureSky: captureSky.value,
          reflectionWeight: reflectionWeight.value,
          foamSimulation,
          ...(reflection === undefined ? {} : { reflection }),
        });
      };
      return composeWaterSlwReflection();
    };
    return addDeferredWaterShading();
  };
  return finishWaterSlwPasses();
}
