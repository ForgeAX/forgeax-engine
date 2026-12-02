import type {
  GraphExtent,
  GraphResourceResolver,
  GraphTextureView,
  RenderGraphBuilder,
  RenderGraphError,
  RenderGraphNativePass,
} from '@forgeax/engine-render-graph';
import type {
  BindGroup,
  BindGroupLayout,
  RenderPipeline,
  RhiRenderPassEncoder,
  TextureView,
} from '@forgeax/engine-rhi';
import { RhiError } from '@forgeax/engine-rhi';
import { ok, type Result } from '@forgeax/engine-types';
import { bglTex, bgView, createFullscreenRenderPipeline, STAGE_F } from '../assembly/bgl-helpers';
import { type TransparencyImages, transparencyTargetsFor } from '../oit/current-targets';
import { OIT_COMPOSITE_EPSILON } from '../oit/weight';
import { prepareMainPassPipelines, selectMainPassMaterials } from '../record/main-pass';
import { getOrCreateFromChain } from '../record/mesh-ssbo';
import type { _InternalRenderPipelineContext } from '../record/render-context';
import { SceneColorDraws } from '../record/scene-color-draws';
import { scenePassContext, scenePassMaterialRows } from '../record/scene-pass-work';
import {
  createRenderPipelineTarget,
  type RenderPipelineFrame,
  type RenderPipelineTarget,
  type RenderPipelineTopology,
} from '../render-pipeline';
import { FORWARD_PASS_SELECTOR, TRANSMISSION_BACK_PASS_SELECTOR } from '../systems/pass-selector';
import { addTransmissionBackdropPasses, standardTransmissionRoute } from '../transmission/backdrop';
import { currentTransmissionRaster } from '../transmission/current-backdrop';
import {
  addTypedScenePass,
  type PhysicalSceneRaster,
  type TypedScenePassOptions,
} from '../typed-render-graph-primitives';

import { renderInternalCopySize } from './render-extent';
import {
  addSingleLayerMediumPasses,
  addSingleLayerMediumRawDepthProducer,
  requireSingleLayerMediumInputs,
  type SingleLayerMediumMsaaPair,
  type SingleLayerMediumNearestTargets,
  type SingleLayerMediumPassInput,
} from './single-layer-medium-passes';
import type { StandardPipelineBuildContext } from './standard-build-context';
import type { ReadViewHzb } from './standard-view-hzb';

/** Pass names owned by the weighted blended OIT lane. */
export const OIT_ACCUMULATE_PASS = 'oit-accumulate';
export const OIT_COMPOSITE_PASS = 'oit-composite';

/** Shared scene-pass facts of the transparent set; the helper owns the rest. */
export type StandardTransparentPassTemplate = Omit<
  TypedScenePassOptions,
  | 'name'
  | 'color'
  | 'depth'
  | 'resolve'
  | 'recordMode'
  | 'colorTargets'
  | 'colorLoadOp'
  | 'depthLoadOp'
  | 'colorClearValues'
  | 'clearColor'
  | 'transparentDepthWrite'
  | 'selector'
>;

export interface StandardTransparencyInput {
  /** Scene color attachment (the MSAA target when `resolve` is present). */
  readonly color: RenderPipelineTarget;
  /** Single-sample scene color paired with an MSAA `color`. */
  readonly resolve?: RenderPipelineTarget | undefined;
  /** Later scene features may still write the original multisampled color. */
  readonly retainMsaaComposite?: boolean;
  readonly depth: RenderPipelineTarget;
  readonly size: GraphExtent;
  readonly transparency: RenderPipelineTopology['transparency'];
  readonly currentTransparency?: boolean | undefined;
  readonly currentTransmission?: true;
  readonly template: StandardTransparentPassTemplate;
}

export interface StandardMediumInputs
  extends Pick<SingleLayerMediumPassInput, 'gpuDriven' | 'temporal'> {
  readonly nearestTargets: SingleLayerMediumNearestTargets | undefined;
  readonly opaquePair?: SingleLayerMediumMsaaPair | undefined;
  readonly targetCaptures?: GraphTextureView | undefined;
  /** The opaque depth pyramid of an admitted SSR trace; the medium reflects through it. */
  readonly reflectionHzb?: ReadViewHzb | undefined;
}

function addMaterialMedium(
  context: StandardPipelineBuildContext,
  input: StandardTransparencyInput,
  medium: StandardMediumInputs,
  backdrop: GraphTextureView | undefined,
) {
  const reflectionHzb = medium.reflectionHzb?.();
  if (reflectionHzb !== undefined && !reflectionHzb.ok) return reflectionHzb;
  const inputs = requireSingleLayerMediumInputs(
    medium.nearestTargets,
    medium.opaquePair?.color.view ?? backdrop,
  );
  if (!inputs.ok) return inputs;
  const raw =
    medium.opaquePair === undefined
      ? addSingleLayerMediumRawDepthProducer({
          graph: context.graph,
          sourceColor: input.resolve ?? input.color,
          sourceDepth: input.depth,
          size: input.size,
        })
      : ok(medium.opaquePair.depth);
  if (!raw.ok) return raw;
  const reads = input.template.extraAccesses;
  return addSingleLayerMediumPasses({
    graph: context.graph,
    size: input.size,
    ...inputs.value.nearestTargets,
    ...(reflectionHzb === undefined ? {} : { reflectionDepthPyramid: reflectionHzb.value.pyramid }),
    ...input.template,
    color: input.color,
    colorResolve: input.resolve,
    depth: input.depth,
    extraAccesses:
      medium.targetCaptures === undefined
        ? reads
        : [...(reads ?? []), { resource: medium.targetCaptures, usage: 'sampled-read' }],
    surfacePair: {
      opaqueColor: inputs.value.backdrop,
      rawDepth: { status: 'available', view: raw.value.view },
    },
    temporal: medium.temporal,
    gpuDriven: medium.gpuDriven,
  });
}

/** Overlay transmitting backs and sorted surfaces onto the shared opaque backdrop in draw order. */
export function addStandardMaterialTranslucency(
  context: StandardPipelineBuildContext,
  topology: RenderPipelineTopology,
  input: StandardTransparencyInput,
  medium: StandardMediumInputs,
): Result<void, RenderGraphError> {
  const { graph } = context;
  const route = standardTransmissionRoute(topology);
  if (!route.backdropActive) return addRemainingTransparentPasses(context, input);
  const copy = {
    graph,
    source: input.resolve ?? input.color,
    copySize: renderInternalCopySize(topology),
    surfaceSize: topology.surface,
    encodeRoughMip: context.encodeTransmissionMip,
    includeConsumerPasses: false,
  };
  const template = {
    ...input.template,
    color: input.color,
    depth: input.depth,
    resolve: input.resolve,
    colorLoadOp: 'load',
    depthLoadOp: 'load',
    transparentDepthWrite: true,
  } as const;
  if (route.sorted) {
    if (route.demand.needsBackPass === true) {
      const backdrop = addTransmissionBackdropPasses({
        ...copy,
        name: 'transmission-backdrop-backs',
        demand: route.demand,
      });
      if (!backdrop.ok) return backdrop;
      const backs = addTypedScenePass(graph, {
        ...template,
        name: 'transmission-backs',
        selector: TRANSMISSION_BACK_PASS_SELECTOR,
        recordMode: 'transmission',
        transmissionBackdrop: backdrop.value.backdrop?.view,
      });
      if (!backs.ok) return backs;
    }
    const prefix = addTypedScenePass(graph, {
      ...template,
      name: 'transparent-before-transmission',
      selector: FORWARD_PASS_SELECTOR,
      recordMode: 'translucent-before-transmission',
    });
    if (!prefix.ok) return prefix;
  }
  const copied = addTransmissionBackdropPasses({
    ...copy,
    demand: medium.opaquePair === undefined ? route.backdropDemand : route.demand,
  });
  if (!copied.ok) return copied;
  // The complete view carries the rough refraction mips. Mip zero is only the copy destination.
  const backdrop = copied.value.backdrop?.view;
  if (topology.singleLayerMedium === true) {
    const surface = addMaterialMedium(context, input, medium, backdrop);
    if (!surface.ok) return surface;
  }
  if (route.transmissionActive) {
    const transmitting = addTypedScenePass(graph, {
      ...template,
      name: 'transmission-forward',
      selector: FORWARD_PASS_SELECTOR,
      recordMode: route.sorted ? 'translucent' : 'transmission',
      transmissionBackdrop: backdrop,
    });
    if (!transmitting.ok) return transmitting;
  }
  return route.sorted ? ok(undefined) : addRemainingTransparentPasses(context, input);
}

function addRemainingTransparentPasses(
  context: StandardPipelineBuildContext,
  input: StandardTransparencyInput,
) {
  return addStandardTransparentPasses(
    context.graph,
    input.resolve === undefined
      ? input
      : {
          ...input,
          retainMsaaComposite: context.hasFeatureWork?.(undefined, 'scene') !== false,
        },
  );
}

/** Decide the single-sample view's material stages from its current queue. Each
 * transmitting face samples the scene contents immediately before its draw. */
export function addCurrentStandardTranslucency(
  graph: RenderGraphBuilder<RenderPipelineFrame>,
  input: StandardTransparencyInput,
): Result<void, RenderGraphError> {
  if (
    input.template.writer === undefined &&
    input.depth.currentMaterialDepthExtent !== undefined &&
    input.depth.format.includes('stencil') &&
    input.depth.sampleCount === 1 &&
    input.color.sampleCount === 1 &&
    input.color.resolveTarget === undefined &&
    input.resolve === undefined &&
    (input.template.colorStoreOp ?? 'store') === 'store'
  ) {
    const draws = new SceneColorDraws(input.color.view, input.depth.view);
    const sceneReads = graph.consumerReads('render-feature.scene');
    if (
      sceneReads.every((read) => draws.admitsRead(read)) &&
      (input.template.extraAccesses?.every((read) => draws.admitsRead(read)) ?? true) &&
      (input.template.sampled?.every(({ view }) =>
        draws.admitsRead({ resource: view, usage: 'sampled-read' }),
      ) ??
        true)
    ) {
      const recorded = recordCurrentTranslucency(graph, {
        ...input,
        template: { ...input.template, writer: draws },
      });
      if (!recorded.ok) return recorded;
      return draws.install(graph, 'standard-translucency');
    }
  }
  return recordCurrentTranslucency(graph, input);
}

function recordCurrentTranslucency(
  graph: RenderGraphBuilder<RenderPipelineFrame>,
  input: StandardTransparencyInput,
): Result<void, RenderGraphError> {
  const { color, depth } = input;
  const template = {
    ...input.template,
    color,
    depth,
    colorLoadOp: 'load',
    depthLoadOp: 'load',
    transparentDepthWrite: true,
  } as const;
  const backs = addTypedScenePass(
    graph,
    {
      ...template,
      name: 'transmission-backs',
      selector: TRANSMISSION_BACK_PASS_SELECTOR,
      recordMode: 'transmission',
      currentTransparencyPass: 'backs',
    },
    currentTransmissionRaster(color, depth, true),
  );
  if (!backs.ok) return backs;
  const prefix = addTypedScenePass(graph, {
    ...template,
    name: 'transparent-before-transmission',
    selector: FORWARD_PASS_SELECTOR,
    recordMode: 'translucent-before-transmission',
    currentTransparencyPass: 'prefix',
  });
  if (!prefix.ok) return prefix;
  const fronts = (weighted: boolean) =>
    addTypedScenePass(
      graph,
      {
        ...template,
        name: weighted ? 'weighted-transmission-front' : 'transmission-forward',
        selector: FORWARD_PASS_SELECTOR,
        recordMode: weighted ? 'transmission' : 'translucent',
        currentTransparencyPass: weighted ? 'weighted-front' : 'sorted-front',
      },
      currentTransmissionRaster(
        color,
        depth,
        false,
        weighted ? 'weighted-transmission' : 'sorted-transmission',
      ),
    );
  const sorted = fronts(false);
  if (!sorted.ok) return sorted;
  if (input.currentTransparency) {
    const weighted = fronts(true);
    if (!weighted.ok) return weighted;
  }
  return addStandardTransparentPasses(graph, { ...input, currentTransmission: true });
}

/**
 * The one transparent composition for a Standard view, shared by the forward
 * lane and both deferred topology branches.
 *
 * - `sorted` (or no eligible draw): the `transparent` pass, skipped per frame
 *   when its CPU selection is empty and it owns neither GPU work nor a resolve.
 * - `weighted-blended` with eligible draws: `transparent` adds ineligible
 *   draws to the background, `oit-accumulate` gathers eligible draws, and
 *   `oit-composite` blends the weighted result over scene color.
 */
export function addStandardTransparentPasses(
  graph: RenderGraphBuilder<RenderPipelineFrame>,
  input: StandardTransparencyInput,
): Result<void, RenderGraphError> {
  // The weighted contribution is already resolved before compositing. Blending
  // the same contribution into each scene sample commutes with resolving it.
  const compositeColor = input.retainMsaaComposite ? input.color : (input.resolve ?? input.color);
  const sorted = (recordMode: 'transparent' | 'oit-residual') => {
    // A residual is the last multisampled scene writer before a 1x composite.
    const resolve =
      recordMode === 'transparent' || compositeColor !== input.color ? input.resolve : undefined;
    return addTypedScenePass(
      graph,
      {
        ...input.template,
        name: 'transparent',
        ...(input.currentTransmission
          ? { currentTransparencyPass: 'ordinary' as const }
          : input.currentTransparency
            ? { currentTransparencyPass: 'residual' as const }
            : {}),
        color: input.color,
        depth: input.depth,
        ...(resolve === undefined ? {} : { resolve }),
        ...(recordMode === 'oit-residual' && resolve === undefined
          ? { colorStoreOp: 'store' as const }
          : {}),
        selector: FORWARD_PASS_SELECTOR,
        executeIf:
          input.template.executeIf === undefined &&
          (resolve !== undefined ||
            input.color.resolveTarget !== undefined ||
            input.template.depthStoreOp === 'discard' ||
            (input.template.gpuDriven !== undefined &&
              input.template.gpuDriven.currentCameraWork === undefined))
            ? undefined
            : (frame, request) => {
                if (input.template.executeIf?.(frame, request) === false) return false;
                // An empty load/store pass needlessly opens the full-size color/depth
                // attachments. The recorder's selector is the membership authority;
                // never infer GPU emptiness from it or discard an attachment resolve.
                if (
                  (input.template.gpuDriven !== undefined &&
                    (input.template.gpuDriven.currentCameraWork?.() ?? true)) ||
                  resolve !== undefined ||
                  input.color.resolveTarget !== undefined
                )
                  return true;
                const internal = frame as _InternalRenderPipelineContext;
                const context = scenePassMaterialRows(internal, request);
                const selected = selectMainPassMaterials(
                  context,
                  FORWARD_PASS_SELECTOR,
                  recordMode,
                  input.template.excludeSelector,
                );
                if (selected?.size !== 0) return true;
                if (
                  internal.scenePassWork !== undefined &&
                  (internal.pipelinePreparationEntries?.length ?? 0) === 0
                )
                  return false;
                prepareMainPassPipelines(
                  scenePassContext(internal, request),
                  FORWARD_PASS_SELECTOR,
                  {
                    recordMode,
                    transparentDepthWrite: true,
                    ...(input.template.excludeSelector === undefined
                      ? {}
                      : { excludeSelector: input.template.excludeSelector }),
                  },
                  input.color.sampleCount,
                  [input.color.format as GPUTextureFormat],
                );
                return false;
              },
        colorLoadOp: 'load',
        depthLoadOp: 'load',
        recordMode,
        transparentDepthWrite: true,
      },
      input.currentTransparency ? currentResidualRaster(input) : undefined,
    );
  };
  if (input.currentTransparency) {
    const background = sorted('oit-residual');
    if (!background.ok) return background;
    return addCurrentWeightedPasses(graph, input);
  }
  if (input.transparency?.weightedBlended !== true) return sorted('transparent');
  if (input.transparency.residual) {
    const background = sorted('oit-residual');
    if (!background.ok) return background;
  }

  const msaa = input.color.sampleCount === 4;
  const accumTarget = (label: string, format: 'rgba16float' | 'r16float') => {
    const resolved = createRenderPipelineTarget(graph, label, {
      format,
      size: input.size,
      domain: 'linear-hdr',
    });
    if (!resolved.ok || !msaa) return resolved;
    const multisampled = createRenderPipelineTarget(graph, `${label}-msaa`, {
      format,
      size: input.size,
      sampleCount: 4,
      domain: 'linear-hdr',
    });
    if (!multisampled.ok) return multisampled;
    return ok({ ...multisampled.value, resolveTarget: resolved.value.view });
  };
  const accum = accumTarget('oit-accum', 'rgba16float');
  if (!accum.ok) return accum;
  const weight = accumTarget('oit-weight', 'r16float');
  if (!weight.ok) return weight;
  const accumulate = addTypedScenePass(graph, {
    ...input.template,
    name: OIT_ACCUMULATE_PASS,
    color: accum.value,
    colorTargets: [accum.value, weight.value],
    depth: input.depth,
    selector: FORWARD_PASS_SELECTOR,
    colorLoadOp: 'clear',
    colorClearValues: [
      [0, 0, 0, 1],
      [0, 0, 0, 0],
    ],
    depthLoadOp: 'load',
    recordMode: 'oit-accumulate',
    transparentDepthWrite: false,
  });
  if (!accumulate.ok) return accumulate;
  return addOitCompositePass(graph, {
    color: compositeColor,
    colorStoreOp: input.template.colorStoreOp,
    ...(compositeColor === input.color && input.resolve !== undefined
      ? { resolve: input.resolve }
      : {}),
    accum: accum.value.resolveTarget ?? accum.value.view,
    weight: weight.value.resolveTarget ?? weight.value.view,
  });
}

const OIT_COMPOSITE_WGSL = /* wgsl */ `
@group(0) @binding(0) var oitAccum : texture_2d<f32>;
@group(0) @binding(1) var oitWeight : texture_2d<f32>;

@vertex
fn vs_oit_composite(@builtin(vertex_index) index : u32) -> @builtin(position) vec4<f32> {
  let p = vec2<f32>(f32((index << 1u) & 2u), f32(index & 2u));
  return vec4<f32>(p * 2.0 - 1.0, 0.0, 1.0);
}

// Weighted average color over the exact coverage 1 - prod(1 - a). The pipeline
// blends it over scene color with straight-alpha over.
@fragment
fn fs_oit_composite(@builtin(position) position : vec4<f32>) -> @location(0) vec4<f32> {
  let pixel = vec2<i32>(position.xy);
  let accum = textureLoad(oitAccum, pixel, 0);
  let revealage = accum.a;
  if (revealage >= 1.0) {
    discard;
  }
  let weight = textureLoad(oitWeight, pixel, 0).r;
  return vec4<f32>(accum.rgb / max(weight, ${OIT_COMPOSITE_EPSILON.toExponential()}), 1.0 - revealage);
}
`;

function addOitCompositePass(
  graph: RenderGraphBuilder<RenderPipelineFrame>,
  input: {
    readonly color: RenderPipelineTarget;
    readonly colorStoreOp?: GPUStoreOp | 'auto' | undefined;
    readonly resolve?: RenderPipelineTarget;
    readonly accum: GraphTextureView;
    readonly weight: GraphTextureView;
  },
): Result<void, RenderGraphError> {
  const encode = oitCompositeEncoder(input.color);
  return graph.addRasterPass(OIT_COMPOSITE_PASS, {
    accesses: [
      { resource: input.accum, usage: 'sampled-read' },
      { resource: input.weight, usage: 'sampled-read' },
      { resource: input.color.view, usage: 'color-attachment' },
      ...(input.resolve === undefined
        ? []
        : [{ resource: input.resolve.view, usage: 'color-attachment' as const }]),
    ],
    colorAttachments: [
      {
        view: input.color.view,
        ...(input.resolve === undefined ? {} : { resolveTarget: input.resolve.view }),
        loadOp: 'load',
        storeOp: input.colorStoreOp ?? 'store',
      },
    ],
    encodeDirect: (pass, frame, resources) => {
      encode(
        pass,
        frame,
        resources.textureView(input.accum).unwrap(),
        resources.textureView(input.weight).unwrap(),
      );
    },
  });
}

function oitCompositeEncoder(color: RenderPipelineTarget) {
  let state:
    | { pipeline: RenderPipeline; layout: BindGroupLayout; groups: WeakMap<object, unknown> }
    | undefined;
  return (
    pass: RhiRenderPassEncoder,
    frame: RenderPipelineFrame,
    accum: TextureView,
    weight: TextureView,
    pair?: TransparencyImages,
  ): void => {
    const device = frame.runtime.device;
    if (state === undefined) {
      // Same-frame built-in producer: the handle-first factory never reports
      // a pending module on the first OIT frame.
      const factory =
        frame.runtime.immediateShaderModuleFactory ?? frame.runtime.shaderModuleFactory;
      if (factory === undefined)
        throw RhiError.unavailable(
          'OIT composite shader module factory',
          'construct the renderer through a backend pack with shader module support',
        );
      const module = factory
        .createShaderModule({ code: OIT_COMPOSITE_WGSL, label: 'oit_composite' })
        .unwrap();
      const layout = device
        .createBindGroupLayout({
          label: 'oit-composite-bgl',
          entries: [
            bglTex(0, STAGE_F, 'unfilterable-float', '2d'),
            bglTex(1, STAGE_F, 'unfilterable-float', '2d'),
          ],
        })
        .unwrap();
      const pipelineLayout = device
        .createPipelineLayout({ label: 'oit-composite-pl', bindGroupLayouts: [layout] })
        .unwrap();
      const pipeline = createFullscreenRenderPipeline(device, {
        label: 'oit_composite',
        layout: pipelineLayout,
        module,
        vertexEntry: 'vs_oit_composite',
        fragmentEntry: 'fs_oit_composite',
        targets: [
          {
            format: color.format,
            blend: {
              color: {
                operation: 'add',
                srcFactor: 'src-alpha',
                dstFactor: 'one-minus-src-alpha',
              },
              alpha: { operation: 'add', srcFactor: 'one', dstFactor: 'one-minus-src-alpha' },
            },
          },
        ],
        sampleCount: color.sampleCount,
      }).unwrap();
      state = { pipeline, layout, groups: new WeakMap() };
    }
    const layout = state.layout;
    let group: BindGroup;
    if (pair?.composite?.layout === layout) group = pair.composite.group;
    else {
      const buildGroup = () =>
        device
          .createBindGroup({
            label: 'oit-composite-bg',
            layout,
            entries: [bgView(0, accum), bgView(1, weight)],
          })
          .unwrap();
      const counts = (frame as _InternalRenderPipelineContext).bindGroupCounts;
      if (pair === undefined)
        group = getOrCreateFromChain(
          state.groups,
          [accum, weight],
          'oit-composite',
          buildGroup,
          counts,
        );
      else {
        group = buildGroup();
        pair.composite = { layout, group };
        counts.createBindGroup++;
        counts.keys.push('oit-composite');
      }
    }
    pass.setPipeline(state.pipeline);
    pass.setBindGroup(0, group);
    pass.draw(3);
  };
}

function requiredActiveView<T>(value: T | undefined, label: string): T {
  if (value === undefined) throw new Error(`${label} requires an active view`);
  return value;
}

function loadStoreDepthStencil(format: string, view: () => TextureView) {
  return {
    get view() {
      return view();
    },
    depthLoadOp: 'load' as const,
    depthStoreOp: 'store' as const,
    ...(format.includes('stencil')
      ? { stencilLoadOp: 'load' as const, stencilStoreOp: 'store' as const }
      : {}),
  };
}

/** The stock single-sample pass owns both transient images. The scene depth/color
 * and all scene bindings remain declared graph ports; both draws use the same
 * geometry and composite encoders as the authored raster passes. */
function addCurrentWeightedPasses(
  graph: RenderGraphBuilder<RenderPipelineFrame>,
  input: StandardTransparencyInput,
): Result<void, RenderGraphError> {
  return addTypedScenePass(
    graph,
    {
      ...input.template,
      name: OIT_ACCUMULATE_PASS,
      depth: input.depth,
      selector: FORWARD_PASS_SELECTOR,
      currentTransparencyPass: 'accumulate',
      depthLoadOp: 'load',
      recordMode: 'oit-accumulate',
      transparentDepthWrite: false,
    },
    {
      colorFormats: ['rgba16float', 'r16float'],
      add(builder, accesses, enabled, encodeScene) {
        accesses.push({ resource: input.color.view, usage: 'color-attachment' });
        const composite = oitCompositeEncoder(input.color);
        let frame: RenderPipelineFrame | undefined;
        let resources: GraphResourceResolver | undefined;
        let images: TransparencyImages | undefined;
        let sceneDepth: TextureView | undefined;
        let sceneColor: TextureView | undefined;
        const req = <T>(v: T | undefined) => requiredActiveView(v, 'Weighted transparency');
        const accumulatePass: RenderGraphNativePass = {
          kind: 'raster',
          name: OIT_ACCUMULATE_PASS,
          descriptor: {
            label: OIT_ACCUMULATE_PASS,
            colorAttachments: [
              {
                get view() {
                  return req(images).accum.view;
                },
                loadOp: 'clear',
                storeOp: 'store',
                clearValue: { r: 0, g: 0, b: 0, a: 1 },
              },
              {
                get view() {
                  return req(images).weight.view;
                },
                loadOp: 'clear',
                storeOp: 'store',
                clearValue: { r: 0, g: 0, b: 0, a: 0 },
              },
            ],
            depthStencilAttachment: loadStoreDepthStencil(input.depth.format, () =>
              req(sceneDepth),
            ),
          },
          encode(pass) {
            encodeScene(pass, req(frame), req(resources));
          },
        };
        const compositePass: RenderGraphNativePass = {
          kind: 'raster',
          name: OIT_COMPOSITE_PASS,
          descriptor: {
            label: OIT_COMPOSITE_PASS,
            colorAttachments: [
              {
                get view() {
                  return req(sceneColor);
                },
                loadOp: 'load',
                storeOp: input.template.colorStoreOp === 'discard' ? 'discard' : 'store',
              },
            ],
          },
          encode(pass) {
            const pair = req(images);
            composite(pass, req(frame), pair.accum.view, pair.weight.view, pair);
          },
        };
        return builder.addSubgraphPass('weighted-transparency', {
          accesses,
          profilePasses: () => [accumulatePass, compositePass],
          executeIf: enabled,
          appendPassNames(current, names) {
            if (enabled(current)) names.push(OIT_ACCUMULATE_PASS, OIT_COMPOSITE_PASS);
          },
          commandsDirect(activeFrame, resolved, issue, recording) {
            try {
              frame = activeFrame;
              resources = resolved;
              sceneDepth = resources.textureView(input.depth.view).unwrap();
              sceneColor = resources.textureView(input.color.view).unwrap();
              const size =
                input.depth.currentMaterialDepthExtent ??
                resources.textureViewExtent(input.depth.view).unwrap();
              images = transparencyTargetsFor(frame as _InternalRenderPipelineContext).acquire(
                size.width,
                size.height,
              );
              issue(recording, accumulatePass);
              issue(recording, compositePass);
            } finally {
              frame = resources = images = sceneDepth = sceneColor = undefined;
            }
          },
        });
      },
    },
  );
}

/** The residual is an ordinary color/depth draw. It has no descriptor or material
 * work when every transparent draw in this frame belongs to the weighted phase. */
function currentResidualRaster(input: StandardTransparencyInput): PhysicalSceneRaster {
  return {
    colorFormats: [input.color.format as GPUTextureFormat],
    add(graph, accesses, enabled, encodeScene) {
      let frame: RenderPipelineFrame | undefined;
      let resources: GraphResourceResolver | undefined;
      let depth: TextureView | undefined;
      let color: TextureView | undefined;
      const req = <T>(v: T | undefined) => requiredActiveView(v, 'Residual transparency');
      const pass: RenderGraphNativePass = {
        kind: 'raster',
        name: 'transparent',
        descriptor: {
          label: 'transparent',
          colorAttachments: [
            {
              get view() {
                return req(color);
              },
              loadOp: 'load',
              storeOp: 'store',
            },
          ],
          depthStencilAttachment: loadStoreDepthStencil(input.depth.format, () => req(depth)),
        },
        encode(encoder) {
          encodeScene(encoder, req(frame), req(resources));
        },
      };
      let issued = false;
      return graph.addSubgraphPass('residual-transparency', {
        accesses,
        profilePasses: () => [pass],
        executeIf(current) {
          issued = enabled(current);
          return issued;
        },
        appendPassNames(_frame, names) {
          if (issued) names.push(pass.name);
        },
        commandsDirect(activeFrame, resolved, issue, recording) {
          try {
            frame = activeFrame;
            resources = resolved;
            color = resources.textureView(input.color.view).unwrap();
            depth = resources.textureView(input.depth.view).unwrap();
            issue(recording, pass);
          } finally {
            frame = resources = depth = color = undefined;
          }
        },
      });
    },
  };
}
