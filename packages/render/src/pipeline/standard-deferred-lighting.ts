import type {
  GraphAccess,
  GraphBuffer,
  GraphResourceResolver,
  GraphTextureView,
  RenderGraphBuilder,
  RenderGraphError,
} from '@forgeax/engine-render-graph';
import {
  type BindGroupLayout,
  err,
  type RenderPipelineDescriptor,
  type Result,
  type RhiCommandEncoder,
  type RhiDevice,
  RhiError,
  type RenderPipeline as RhiPipeline,
  type RhiRenderPassEncoder,
  type ShaderModule,
  type TextureView,
} from '@forgeax/engine-rhi';
import {
  type CompactGBufferLayout,
  type MaterialGBufferLayout,
  ok,
  type ShaderReflection,
  type ShaderSource,
  shaderSourceDescriptor,
} from '@forgeax/engine-types';
import {
  bgBuf,
  bglBuf,
  bglSamp,
  bglTex,
  bgSamp,
  bgView,
  getOrInit,
  STAGE_F,
} from '../assembly/bgl-helpers';
import {
  buildCapsuleShadowFrame,
  capsuleTileTableWords,
  MAX_FRAME_CAPSULES,
} from '../capsule-shadow/frame';
import { WORLD_CAPSULE_STRIDE } from '../capsule-shadow/world-capsules';
import type { DeviceScope } from '../device/device-scope';
import { getOrCreateDirectDfgLut, materialUsesDirectDfgLut } from '../device/direct-dfg-lut';
import {
  projectAtmosphereViewLayout,
  projectViewLayout,
  viewEntryReads,
} from '../environment/bindings';
import { directionalPcssCapable } from '../environment/capability';
import type { GraphEnvironment } from '../environment/ibl';
import { GPU_BUFFER_USAGE_COPY_DST, GPU_BUFFER_USAGE_STORAGE } from '../gpu-usage';
import type { ClusterViewResources } from '../hdrp-buffers';
import {
  SKYLIGHT_UNIFORM_BYTES,
  type SkylightBindGroupResources,
} from '../ibl/skylight-bind-group';
import { buildViewBindGroup } from '../record/frame-lighting';
import { prepareMaterialSkylight } from '../record/main-pass-material';
import { getOrCreateFromChain } from '../record/mesh-ssbo';
import { reflectionProbeResources } from '../record/reflection-probe-material';
import type {
  _InternalRenderPipelineContext,
  RenderSystemInternals,
} from '../record/render-context';
import {
  registerScenePipelinePreparation,
  type ScenePipelineSourceContext,
} from '../record/scene-pipeline-preparation';
import type { RenderPipelineFrame, RenderPipelineTarget } from '../render-pipeline';
import { markPipelinePreparationPending } from '../render-system-presentation';
import { STANDARD_DEFERRED_SUBSURFACE_CONSTANTS } from '../standard-attachments';
import { recordContext } from '../world/view-record-context';
import {
  DEFERRED_REFLECTION_MAX_PROBE_INDEX,
  DEFERRED_REFLECTION_OVERFLOW_VERTEX,
  DEFERRED_REFLECTION_TABLE_BYTES,
  deferredReflectionArrayEntry,
  deferredReflectionOverflowEntry,
  prepareDeferredReflectionArrays,
  referencedDeferredProbes,
  resolveDeferredReflectionArrayBudget,
} from './deferred-reflection-coverage';
import type { StandardClusterGraphBuffers } from './standard-lighting/graph';

export const DEFERRED_PCF_LIGHTING_FEATURE = 1 << 3;
export const DEFERRED_SCREEN_AO_FEATURE = 1 << 4;
export const DEFERRED_CAPSULE_SHADOW_FEATURE = 1 << 5;
export const DEFERRED_LIGHTING_PARAMS_BYTES = 2 * 4 * Float32Array.BYTES_PER_ELEMENT;

export interface StandardSceneShaderSources {
  readonly gbuffer?: MaterialGBufferLayout;
  readonly compactGbuffer?: CompactGBufferLayout;
  readonly forwardDirectionalShadow?: string | ShaderSource | undefined;
  readonly forwardScreenCompose?: string | ShaderSource;
  readonly forwardContact?: string | ShaderSource;
  readonly compactDecals?: true;
  readonly decalProject?: string | ShaderSource;
  readonly decalApply?: string | ShaderSource;
  readonly subsurface?: string | ShaderSource;
  readonly deferredReflections?: ReadonlyMap<ShaderSource, ShaderReflection>;
  readonly prepareDeferredLighting?: (
    clustered: boolean,
    usesLut: boolean,
    features?: number,
  ) => boolean;
  readonly specializedDeferredLighting?: (
    clustered: boolean,
    usesLut: boolean,
    features: number,
  ) => ShaderSource;
  readonly deferred?: {
    readonly clustered: string | ShaderSource;
    readonly unclustered: string | ShaderSource;
    readonly clusteredLut?: string | ShaderSource | undefined;
    readonly unclusteredLut?: string | ShaderSource | undefined;
  };
}

interface DeferredPipelineCompilation {
  result?: Result<RhiPipeline, RhiError>;
}

interface DeferredLightingProgram {
  readonly compilation: DeferredPipelineCompilation;
  readonly usesLut: boolean;
  readonly arrayCount: number;
  readonly scope: DeviceScope;
  readonly device: RhiDevice;
  readonly viewLayout: BindGroupLayout;
  readonly source: string | ShaderSource;
  pipeline?: RhiPipeline;
  readonly overflow?: {
    readonly descriptor: RenderPipelineDescriptor;
    compilation?: DeferredPipelineCompilation;
  };
  readonly material: BindGroupLayout;
  readonly probe: BindGroupLayout | undefined;
}

function compileDeferredPipeline(
  device: RhiDevice,
  descriptor: RenderPipelineDescriptor,
): DeferredPipelineCompilation {
  const compilation: DeferredPipelineCompilation = {};
  const create = device.createRenderPipelineAsync;
  const result =
    create === undefined
      ? device.createRenderPipeline(descriptor)
      : create.call(device, descriptor);
  if (result instanceof Promise) {
    result.then(
      (completed) => {
        compilation.result = completed;
      },
      (cause: unknown) => {
        compilation.result = err(
          cause instanceof RhiError
            ? cause
            : RhiError.runtimeFailure(
                'deferred lighting native compilation completes',
                String(cause),
              ),
        );
      },
    );
  } else compilation.result = result;
  return compilation;
}

function deferredLightingSource(
  sources: StandardSceneShaderSources | undefined,
  clustered: boolean,
  usesLut: boolean,
  features: number,
) {
  if (features !== 0) return sources?.specializedDeferredLighting?.(clustered, usesLut, features);
  const d = sources?.deferred;
  return clustered
    ? usesLut
      ? d?.clusteredLut
      : d?.clustered
    : usesLut
      ? d?.unclusteredLut
      : d?.unclustered;
}

const hasDeferredLightingDemand = (internal: ScenePipelineSourceContext): boolean => {
  const admission = internal.frameState?.standardSceneSurfaceAdmission;
  return (
    admission?.deferredGBufferEmpty !== true ||
    admission.deviceGeneration !== recordContext(internal.runtime).deviceScope.generation
  );
};

const lightingPrograms = new WeakMap<
  DeviceScope,
  WeakMap<
    RhiDevice,
    WeakMap<BindGroupLayout, Map<string | ShaderSource, Map<string, DeferredLightingProgram>>>
  >
>();

function programsFor(
  scope: DeviceScope,
  device: RhiDevice,
  view: BindGroupLayout,
  source: string | ShaderSource,
) {
  const devices = getOrInit(lightingPrograms, scope, () => {
    const map = new WeakMap();
    scope._adopt('pipeline', map, () => {
      lightingPrograms.delete(scope);
    });
    return map;
  });
  const views = getOrInit(devices, device, () => new WeakMap());
  const sources = getOrInit(views, view, () => new Map());
  return getOrInit(sources, source, () => new Map());
}

function deferredAuxiliaryLayout(
  device: RhiDevice,
  arrayCount: number,
  lightProbes: boolean,
  diffuseGi: boolean,
) {
  if (arrayCount === 0 && !lightProbes && !diffuseGi) return;
  return device
    .createBindGroupLayout({
      entries: [
        ...(lightProbes ? [bglBuf(0, STAGE_F, 'read-only-storage', undefined, 256)] : []),
        ...(diffuseGi ? [bglBuf(4, STAGE_F, 'storage')] : []),
        ...Array.from({ length: arrayCount }, (_, i) =>
          bglTex(i + 1, STAGE_F, 'float', '2d-array'),
        ),
        ...(arrayCount > 0
          ? [bglBuf(3, STAGE_F, 'uniform', undefined, DEFERRED_REFLECTION_TABLE_BYTES)]
          : []),
      ],
    })
    .unwrap();
}

function bindDeferredAuxiliaryGroup(
  pass: RhiRenderPassEncoder,
  resources: GraphResourceResolver,
  state: DeferredLightingProgram & { readonly groups: WeakMap<object, unknown> },
  counts: _InternalRenderPipelineContext['bindGroupCounts'],
  lightProbes: GraphBuffer | undefined,
  diffuseGiBaseline: GraphBuffer | undefined,
  arrayTable: GraphBuffer | undefined,
  arrays: ReturnType<typeof prepareDeferredReflectionArrays>,
) {
  if (state.probe === undefined) return;
  const layout = state.probe;
  const tableBuffer =
    arrays === undefined || arrayTable === undefined
      ? undefined
      : resources.buffer(arrayTable).unwrap();
  const probeBuffer =
    lightProbes === undefined ? undefined : resources.buffer(lightProbes).unwrap();
  const baselineBuffer =
    diffuseGiBaseline === undefined ? undefined : resources.buffer(diffuseGiBaseline).unwrap();
  const probeGroup = (pmremViews: readonly TextureView[]) =>
    getOrCreateFromChain(
      state.groups,
      [
        layout,
        ...(probeBuffer === undefined ? [] : [probeBuffer]),
        ...pmremViews,
        ...(baselineBuffer === undefined ? [] : [baselineBuffer]),
        ...(tableBuffer === undefined ? [] : [tableBuffer]),
      ],
      'deferred-probe',
      () =>
        state.device
          .createBindGroup({
            layout,
            entries: [
              ...(probeBuffer === undefined ? [] : [bgBuf(0, probeBuffer)]),
              ...(baselineBuffer === undefined ? [] : [bgBuf(4, baselineBuffer)]),
              ...pmremViews.map((value, i) => bgView(i + 1, value)),
              ...(tableBuffer === undefined ? [] : [bgBuf(3, tableBuffer)]),
            ],
          })
          .unwrap(),
      counts,
    );
  pass.setBindGroup(3, probeGroup(arrays?.views ?? []));
  return probeGroup;
}

function createDeferredLightingInputLayout(
  device: RhiDevice,
  screenAo: boolean,
  capsuleBufferCount: number,
  receiverGeometry: boolean,
  usesLut: boolean,
): BindGroupLayout {
  return device
    .createBindGroupLayout({
      label: 'deferred-surface-environment',
      entries: [
        ...Array.from({ length: 5 + Number(screenAo) }, (_, b) =>
          bglTex(b, STAGE_F, b < 4 ? 'uint' : b === 4 ? 'depth' : 'float', '2d'),
        ),
        bglSamp(6, STAGE_F, 'filtering'),
        bglBuf(7, STAGE_F, 'uniform', undefined, DEFERRED_LIGHTING_PARAMS_BYTES),
        bglTex(9, STAGE_F, 'float', '2d'),
        bglBuf(12, STAGE_F, 'uniform', undefined, SKYLIGHT_UNIFORM_BYTES),
        ...Array.from({ length: capsuleBufferCount }, (_, i) =>
          bglBuf(13 + i, STAGE_F, 'read-only-storage'),
        ),
        ...(receiverGeometry ? [bglTex(15, STAGE_F, 'uint', '2d')] : []),
        ...(usesLut ? [bglTex(16, STAGE_F, 'float', '2d')] : []),
      ],
    })
    .unwrap();
}

interface DeferredCapsuleInput {
  readonly resource: GraphBuffer;
  readonly size: number;
}

function declareDeferredCapsules(
  graph: RenderGraphBuilder<RenderPipelineFrame>,
  size: { readonly width: number; readonly height: number },
  enabled: boolean,
): Result<readonly DeferredCapsuleInput[], RenderGraphError> {
  if (!enabled) return ok([]);
  const capsules = MAX_FRAME_CAPSULES * WORLD_CAPSULE_STRIDE * 4;
  const tiles = capsuleTileTableWords(size.width, size.height) * 4;
  const capsuleBuffer = graph.createBuffer('capsule-shadow-capsules', { size: capsules });
  if (!capsuleBuffer.ok) return capsuleBuffer;
  const tileBuffer = graph.createBuffer('capsule-shadow-tiles', { size: tiles });
  if (!tileBuffer.ok) return tileBuffer;
  return ok([
    { resource: capsuleBuffer.value, size: capsules },
    { resource: tileBuffer.value, size: tiles },
  ]);
}

function writeDeferredCapsules(
  inputs: readonly DeferredCapsuleInput[],
  frame: ReturnType<typeof buildCapsuleShadowFrame> | undefined,
  encoder: Pick<RhiCommandEncoder, 'clearBuffer'>,
  queue: RhiDevice['queue'],
  resources: GraphResourceResolver,
): void {
  if (inputs.length === 0) return;
  const populated = (frame?.capsules.length ?? 0) > 0;
  for (const [index, input] of inputs.entries()) {
    const data = populated ? (index === 0 ? frame?.capsules : frame?.tiles) : undefined;
    const buffer = resources.buffer(input.resource).unwrap();
    if (data !== undefined) queue.writeBuffer(buffer, 0, data).unwrap();
    const used = data?.byteLength ?? 0;
    if (used < input.size) encoder.clearBuffer(buffer, used, input.size - used);
  }
}

function deferredFragmentEntry(
  compact: boolean,
  hasFallback: boolean,
  hasDiffuse: boolean,
  hasReceiverGeometry: boolean,
  colorCount: number,
): string {
  if (compact) {
    const mode = hasFallback ? '_reflections' : hasDiffuse ? '_subsurface' : '';
    return `fs_standard_deferred_compact${mode}${hasReceiverGeometry ? '_channels' : ''}`;
  }
  if (hasDiffuse && !hasFallback) return 'fs_standard_deferred_subsurface';
  return colorCount === 1 ? 'fs_standard_deferred' : 'fs_standard_deferred_reflections';
}

const DEFERRED_ADDITIVE_BLEND: GPUBlendState = {
  color: { operation: 'add', srcFactor: 'one', dstFactor: 'one' },
  alpha: { operation: 'add', srcFactor: 'zero', dstFactor: 'one' },
};

const shaderCompileErr = (expected: string, hint: string) =>
  new RhiError({ code: 'shader-compile-failed', expected, hint });

const markDeferredPending = (frameState: _InternalRenderPipelineContext['frameState']) =>
  markPipelinePreparationPending(frameState, { code: 'scene-pipeline-preparation' });

function resolveDeferredOverflowDescriptor(
  descriptor: RenderPipelineDescriptor,
  module: ShaderModule,
  arrayCount: number,
  hasReflectionFallback: boolean,
  compact: boolean,
) {
  if (arrayCount === 0) return undefined;
  return {
    descriptor: {
      ...descriptor,
      label: 'standard-deferred-reflection-overflow',
      vertex: { module, entryPoint: DEFERRED_REFLECTION_OVERFLOW_VERTEX, buffers: [] },
      fragment: {
        module,
        entryPoint: deferredReflectionOverflowEntry(hasReflectionFallback, compact),
        targets: Array.from(descriptor.fragment?.targets ?? [], (target, index) =>
          target == null || index === 0 || (index === 1 && hasReflectionFallback)
            ? target
            : { ...target, writeMask: 0 },
        ),
      },
    },
  };
}

function collectDeferredEnvironments(
  sky: SkylightBindGroupResources,
  rows: ReturnType<typeof referencedDeferredProbes>,
  arrays: ReturnType<typeof prepareDeferredReflectionArrays>,
): SkylightBindGroupResources[] {
  const environments: SkylightBindGroupResources[] = [sky];
  for (const row of arrays === undefined ? rows : []) {
    if (row.index > DEFERRED_REFLECTION_MAX_PROBE_INDEX)
      throw RhiError.invalidDescriptor(
        'at most 255 deferred reflection environments',
        'reduce the resident reflection-probe roster',
      );
    environments.push(reflectionProbeResources(sky, row));
  }
  return environments;
}

function validateDeferredSceneShaders(
  shaders: StandardSceneShaderSources | undefined,
  compact: boolean,
  compactGbuffer: CompactGBufferLayout | undefined,
  clustered: boolean,
  usesLut: boolean,
  features: number,
): string | ShaderSource {
  if (shaders?.gbuffer !== 'standard-gbuffer/2')
    throw shaderCompileErr(
      'standard-gbuffer/2 Deferred readers',
      'Rebuild the Engine shader manifest for this GBuffer layout.',
    );
  if (compact && shaders.compactGbuffer !== compactGbuffer)
    throw shaderCompileErr(
      'standard-gbuffer/4 Deferred readers',
      'Rebuild the Engine shader manifest for the compact layout.',
    );
  const source = deferredLightingSource(shaders, clustered, usesLut, features);
  if (source === undefined)
    throw shaderCompileErr(
      'cooked Standard deferred lighting program',
      'rebuild the Engine shader manifest and reinitialize the Renderer',
    );
  return source;
}

export function addStandardDeferredLighting(
  graph: RenderGraphBuilder<RenderPipelineFrame>,
  input: {
    readonly color: RenderPipelineTarget;
    readonly gbuffer: readonly RenderPipelineTarget[];
    readonly receiverGeometry?: RenderPipelineTarget;
    readonly compactGbuffer?: CompactGBufferLayout;
    readonly projectedDirectionalPcf?: boolean;
    readonly pcfLighting?: boolean;
    readonly depth: GraphTextureView;
    readonly reflectionFallback?: RenderPipelineTarget;
    readonly composeReflection?: boolean;
    readonly localProbes: boolean;
    readonly lightProbes?: boolean;
    readonly response?: RenderPipelineTarget;
    readonly diffuse?: RenderPipelineTarget;
    readonly diffuseGiBaseline?: GraphBuffer;
    readonly ssao?: RenderPipelineTarget;
    readonly capsuleShadows?: boolean;
    readonly directionalShadow?: RenderPipelineTarget;
    readonly spotShadow: RenderPipelineTarget | undefined;
    readonly pointShadow?: RenderPipelineTarget;
    readonly cloudShadow?: RenderPipelineTarget;
    readonly environment?: GraphEnvironment;
    readonly perPixelAtmosphereTransmittance?: boolean | undefined;
    readonly cluster: StandardClusterGraphBuffers | null;
    readonly extraAccesses: readonly GraphAccess[];
    readonly size: { readonly width: number; readonly height: number };
  },
) {
  const compact = input.compactGbuffer === 'standard-gbuffer/4';
  const params = graph.createBuffer('deferred-lighting-params', {
    size: DEFERRED_LIGHTING_PARAMS_BYTES,
  });
  if (!params.ok) return params;
  const capsulePlan = declareDeferredCapsules(graph, input.size, input.capsuleShadows === true);
  if (!capsulePlan.ok) return capsulePlan;
  const capsuleBuffers = capsulePlan.value;
  const diffuseGiBaseline = input.diffuseGiBaseline;
  const features =
    Number(diffuseGiBaseline !== undefined) |
    (Number(input.lightProbes === true) << 1) |
    (Number(input.perPixelAtmosphereTransmittance === false) << 2) |
    (Number(input.pcfLighting === true) * DEFERRED_PCF_LIGHTING_FEATURE) |
    (Number(input.ssao !== undefined) * DEFERRED_SCREEN_AO_FEATURE) |
    (Number(input.capsuleShadows === true) * DEFERRED_CAPSULE_SHADOW_FEATURE);
  const probe =
    input.lightProbes !== true
      ? ok(undefined)
      : graph.importBuffer(
          'deferred-probe-records',
          { size: 256, usage: GPU_BUFFER_USAGE_STORAGE | GPU_BUFFER_USAGE_COPY_DST },
          (frame) => {
            const buffer = (frame as _InternalRenderPipelineContext).frameState
              .probeBlendRecordBuffer;
            if (buffer === undefined)
              throw RhiError.unavailable(
                'prepared Standard probe records',
                'prepare the deferred frame before recording lighting',
              );
            return buffer.handle;
          },
        );
  if (!probe.ok) return probe;
  const colors = [
    input.color,
    ...[input.reflectionFallback, input.response, input.diffuse].filter(
      (t): t is RenderPipelineTarget => t !== undefined,
    ),
  ];
  const fragmentEntry = deferredFragmentEntry(
    compact,
    input.reflectionFallback !== undefined,
    input.diffuse !== undefined,
    input.receiverGeometry !== undefined,
    colors.length,
  );
  const table = input.localProbes
    ? graph.createBuffer('deferred-reflection-table', { size: DEFERRED_REFLECTION_TABLE_BYTES })
    : ok(undefined);
  if (!table.ok) return table;
  const arrayTable = table.value;
  const environmentPlans = new WeakMap<
    _InternalRenderPipelineContext,
    {
      readonly rows: ReturnType<typeof referencedDeferredProbes>;
      readonly arrays: ReturnType<typeof prepareDeferredReflectionArrays>;
      readonly usesLut: boolean;
    }
  >();
  let lastBudget:
    | {
        readonly reflection: ShaderReflection;
        readonly viewLayout: BindGroupLayout;
        readonly usesLut: boolean;
        readonly value: 0 | 1 | 2;
      }
    | undefined;
  const clustered = input.cluster !== null;
  const lightingViewLayout = (
    internal: _InternalRenderPipelineContext,
    source: ShaderSource | string,
    entryPoint: string,
    hasOverflow: boolean,
  ) => {
    const device = internal.runtime.device;
    const base = internal.pipelineState.viewBindGroupLayout;
    const reflection =
      typeof source === 'object'
        ? internal.runtime.standardSceneShaders?.deferredReflections?.get(source)
        : undefined;
    const reads = viewEntryReads(reflection?.entryPoints, 'vs_standard_deferred', entryPoint);
    const overflowReads = hasOverflow
      ? viewEntryReads(
          reflection?.entryPoints,
          DEFERRED_REFLECTION_OVERFLOW_VERTEX,
          deferredReflectionOverflowEntry(input.reflectionFallback !== undefined, compact),
        )
      : undefined;
    if (reads === undefined || (hasOverflow && overflowReads === undefined))
      return projectAtmosphereViewLayout(
        device,
        base,
        input.perPixelAtmosphereTransmittance !== false,
        clustered,
      );
    if (overflowReads === undefined) return projectViewLayout(device, base, reads);
    const union = new Map(reads);
    for (const [slot, vis] of overflowReads) union.set(slot, (union.get(slot) ?? 0) | vis);
    return projectViewLayout(device, base, union);
  };
  const lutDemand = new WeakMap<ScenePipelineSourceContext['validatedOrdered'], boolean>();
  const useDirectDfgLut = (rows: ScenePipelineSourceContext['validatedOrdered']) => {
    if (rows === undefined) return false;
    return getOrInit(lutDemand, rows, () =>
      rows.some((entry) =>
        entry.source.materials.some((m) =>
          materialUsesDirectDfgLut(m.snapshot.materialParamSchema),
        ),
      ),
    );
  };
  const prepareSource = (internal: ScenePipelineSourceContext) => {
    const shaders = internal.runtime.standardSceneShaders;
    if (shaders?.prepareDeferredLighting !== undefined && hasDeferredLightingDemand(internal))
      shaders.prepareDeferredLighting(
        clustered,
        useDirectDfgLut(internal.validatedOrdered),
        features,
      );
  };
  const environmentPlan = (internal: _InternalRenderPipelineContext) => {
    const cached = environmentPlans.get(internal);
    if (cached !== undefined) return cached;
    if (!hasDeferredLightingDemand(internal)) return;
    const usesLut = useDirectDfgLut(internal.validatedOrdered);
    const shaders = internal.runtime.standardSceneShaders;
    if (shaders?.prepareDeferredLighting?.(clustered, usesLut, features) === false) {
      markDeferredPending(internal.frameState);
      return;
    }
    const rows = referencedDeferredProbes(internal.reflectionProbes);
    const source = deferredLightingSource(shaders, clustered, usesLut, features);
    const reflection =
      typeof source === 'object' ? shaders?.deferredReflections?.get(source) : undefined;
    let arrays: ReturnType<typeof prepareDeferredReflectionArrays>;
    if (arrayTable !== undefined && rows.length > 0 && reflection !== undefined) {
      const viewLayout = internal.pipelineState.viewBindGroupLayout;
      if (
        lastBudget?.reflection !== reflection ||
        lastBudget.viewLayout !== viewLayout ||
        lastBudget.usesLut !== usesLut
      ) {
        lastBudget = {
          reflection,
          viewLayout,
          usesLut,
          value: resolveDeferredReflectionArrayBudget(
            internal.runtime.device.limits,
            internal.pipelineState,
            reflection,
            fragmentEntry,
            clustered,
            usesLut,
            input.reflectionFallback !== undefined,
            compact,
            input.perPixelAtmosphereTransmittance !== false,
          ),
        };
      }
      arrays = prepareDeferredReflectionArrays(rows, lastBudget.value);
    }
    const plan = { rows, arrays, usesLut };
    environmentPlans.set(internal, plan);
    return plan;
  };
  const upload = graph.addCopyPass('deferred-lighting-prepare', {
    accesses: [
      { resource: params.value, usage: 'copy-dst' },
      ...(arrayTable === undefined ? [] : [{ resource: arrayTable, usage: 'copy-dst' as const }]),
      ...capsuleBuffers.map(({ resource }) => ({ resource, usage: 'copy-dst' as const })),
    ],
    encodeDirect: (encoder, frame, resources) => {
      const internal = frame as _InternalRenderPipelineContext;
      const queue = frame.runtime.device.queue;
      const arrays = environmentPlan(internal)?.arrays;
      if (arrays !== undefined && arrayTable !== undefined)
        queue.writeBuffer(resources.buffer(arrayTable).unwrap(), 0, arrays.data).unwrap();
      const noiseFrame = (frame.camera.temporal?.temporalFrameIndex ?? 0) % 64;
      const light = capsuleBuffers.length === 0 ? undefined : internal.capsuleShadowLight;
      const capsuleFrame =
        light === undefined
          ? undefined
          : buildCapsuleShadowFrame(
              light.renderables,
              internal.materialFrame,
              frame.camera,
              light.direction,
              light.coneHalfAngle,
              input.size.width,
              input.size.height,
              internal.runtime.demandCapsuleShadow ?? (() => undefined),
            );
      if (capsuleFrame !== undefined && frame.camera.captureProjection === undefined)
        internal.frameState.capsuleShadowSubmission = capsuleFrame.submission;
      writeDeferredCapsules(capsuleBuffers, capsuleFrame, encoder, queue, resources);
      queue
        .writeBuffer(
          resources.buffer(params.value).unwrap(),
          0,
          new Float32Array([
            input.ssao === undefined ? 0 : 1,
            noiseFrame,
            capsuleFrame?.submission.capsuleCount ?? 0,
            capsuleFrame?.coneHalfAngle ?? 0,
            0,
            0,
            0,
            internal.frameState.hwrtDirectionalShadowActive === true ? 1 : 0,
          ]),
        )
        .unwrap();
    },
  });
  if (!upload.ok) return upload;
  const solarTable =
    input.perPixelAtmosphereTransmittance === false
      ? undefined
      : input.environment?.atmosphere?.transmittance;
  const sampled = [
    ...input.gbuffer.map((t) => t.view),
    ...(input.receiverGeometry === undefined ? [] : [input.receiverGeometry.view]),
    input.depth,
    ...[
      input.ssao,
      input.directionalShadow,
      input.spotShadow,
      input.pointShadow,
      input.cloudShadow,
    ].flatMap((t) => (t === undefined ? [] : [t.view])),
    ...(input.environment === undefined ? [] : [input.environment.prefilter]),
    ...(solarTable === undefined ? [] : [solarTable]),
  ];
  const states = new Map<
    string,
    DeferredLightingProgram & {
      readonly groups: WeakMap<object, unknown>;
      readonly baseViewLayout: BindGroupLayout;
    }
  >();
  const subsurface = input.diffuse !== undefined;
  const targetKey = JSON.stringify(colors.map((t) => t.format));
  const prepareProgram = (internal: _InternalRenderPipelineContext) => {
    const environment = environmentPlan(internal);
    if (environment === undefined) return;
    const device = internal.runtime.device;
    const projectedPcf =
      input.projectedDirectionalPcf === true && directionalPcssCapable(device.caps.backendKind);
    const { usesLut, arrays } = environment;
    const arrayCount = arrays?.views.length ?? 0;
    const entryPoint =
      arrayCount === 0 ? fragmentEntry : deferredReflectionArrayEntry(fragmentEntry, arrayCount);
    const source = validateDeferredSceneShaders(
      internal.runtime.standardSceneShaders,
      compact,
      input.compactGbuffer,
      clustered,
      usesLut,
      features,
    );
    const scope = recordContext(internal.runtime).deviceScope;
    if (!scope.isAlive())
      throw RhiError.unavailable(
        'a live device scope for deferred lighting',
        'recreate the Renderer after device retirement',
      );
    const baseViewLayout = internal.pipelineState.viewBindGroupLayout;
    const stateKey = `${usesLut}:${arrayCount}`;
    let state = states.get(stateKey);
    if (
      state === undefined ||
      state.scope !== scope ||
      state.device !== device ||
      state.baseViewLayout !== baseViewLayout ||
      state.source !== source
    ) {
      const viewLayout = lightingViewLayout(internal, source, entryPoint, arrayCount > 0);
      const programs = programsFor(scope, device, viewLayout, source);
      const key = `${clustered}:${usesLut}:${entryPoint}:${projectedPcf}:${subsurface}:${targetKey}`;
      let program = programs.get(key);
      if (program === undefined) {
        const factory = internal.runtime.shaderModuleFactory;
        if (factory === undefined)
          throw RhiError.unavailable(
            'deferred shader module factory',
            'initialize the Renderer backend',
          );
        const moduleResult = factory.createShaderModule(
          shaderSourceDescriptor(source, `standard_deferred_${clustered}_${usesLut}`),
        );
        if (!moduleResult.ok && factory.isPending?.(moduleResult.error) === true) {
          markDeferredPending(internal.frameState);
          return;
        }
        const module = moduleResult.unwrap();
        const material = createDeferredLightingInputLayout(
          device,
          input.ssao !== undefined,
          capsuleBuffers.length,
          input.receiverGeometry !== undefined,
          usesLut,
        );
        const probeLayout = deferredAuxiliaryLayout(
          device,
          arrayCount,
          probe.value !== undefined,
          diffuseGiBaseline !== undefined,
        );
        const layout = device
          .createPipelineLayout({
            bindGroupLayouts:
              probeLayout === undefined
                ? [viewLayout, material]
                : [
                    viewLayout,
                    material,
                    device.createBindGroupLayout({ entries: [] }).unwrap(),
                    probeLayout,
                  ],
          })
          .unwrap();
        const descriptor: RenderPipelineDescriptor = {
          label: 'standard-deferred-lighting',
          layout,
          vertex: { module, entryPoint: 'vs_standard_deferred', buffers: [] },
          fragment: {
            module,
            entryPoint,
            constants: {
              ...(projectedPcf ? { '64005': 1 } : {}),
              ...(subsurface ? STANDARD_DEFERRED_SUBSURFACE_CONSTANTS : {}),
              ...(input.composeReflection === true ? { '64007': 1 } : {}),
            },
            targets: colors.map((target, index) =>
              index === 0
                ? { format: target.format, blend: DEFERRED_ADDITIVE_BLEND }
                : { format: target.format },
            ),
          },
          primitive: { topology: 'triangle-list', cullMode: 'none' },
        };
        const overflow = resolveDeferredOverflowDescriptor(
          descriptor,
          module,
          arrayCount,
          input.reflectionFallback !== undefined,
          compact,
        );
        program = {
          usesLut,
          arrayCount,
          scope,
          device,
          viewLayout,
          source,
          material,
          probe: probeLayout,
          compilation: compileDeferredPipeline(device, descriptor),
          ...(overflow === undefined ? {} : { overflow }),
        };
        programs.set(key, program);
      }
      if (program.compilation.result === undefined) {
        markDeferredPending(internal.frameState);
        return undefined;
      }
      if (!program.compilation.result.ok) {
        programs.delete(key);
        throw program.compilation.result.error;
      }
      program.pipeline = program.compilation.result.value;
      const created = { ...program, baseViewLayout, groups: new WeakMap() };
      states.set(stateKey, created);
      state = created;
    }
    if (state === undefined) return undefined;
    if (arrays !== undefined && arrays.overflow.length > 0) {
      const overflow = state.overflow;
      if (overflow === undefined)
        throw shaderCompileErr(
          'the matching Deferred reflection overflow program',
          'rebuild the Engine shader manifest',
        );
      overflow.compilation ??= compileDeferredPipeline(device, overflow.descriptor);
      const result = overflow.compilation.result;
      if (result === undefined) {
        markDeferredPending(internal.frameState);
        return;
      }
      if (!result.ok) {
        delete overflow.compilation;
        throw result.error;
      }
    }
    return state;
  };
  registerScenePipelinePreparation(
    graph,
    Object.assign(
      (context: _InternalRenderPipelineContext) => {
        prepareProgram(context);
        return false;
      },
      { prepareSource },
    ),
    'utility',
  );
  return graph.addRasterPass('lighting', {
    accesses: [
      ...(input.environment === undefined
        ? []
        : [{ resource: input.environment.skySh, usage: 'uniform-read' as const }]),
      ...sampled.map((resource) => ({ resource, usage: 'sampled-read' as const })),
      ...colors.map((target) => ({ resource: target.view, usage: 'color-attachment' as const })),
      { resource: params.value, usage: 'uniform-read' },
      ...(arrayTable === undefined
        ? []
        : [{ resource: arrayTable, usage: 'uniform-read' as const }]),
      ...(probe.value === undefined
        ? []
        : [{ resource: probe.value, usage: 'storage-read' as const }]),
      ...(diffuseGiBaseline === undefined
        ? []
        : [{ resource: diffuseGiBaseline, usage: 'storage-write' as const }]),
      ...capsuleBuffers.map(({ resource }) => ({ resource, usage: 'storage-read' as const })),
      ...input.extraAccesses,
    ],
    colorAttachments: colors.map((target, index) => ({
      view: target.view,
      loadOp: index === 0 ? ('load' as const) : ('clear' as const),
      storeOp: 'store' as const,
      clearValue: { r: 0, g: 0, b: 0, a: 0 },
    })),
    encodeDirect: (pass, frame, resources) => {
      const internal = frame as _InternalRenderPipelineContext;
      const state = prepareProgram(internal);
      if (state === undefined || state.pipeline === undefined) return;
      const current = state;
      const device = current.device;
      const directDfgLut = current.usesLut
        ? getOrCreateDirectDfgLut(device, recordContext(internal.runtime).deviceScope).unwrap()
        : undefined;
      const viewOf = (target: RenderPipelineTarget | undefined) =>
        target === undefined ? undefined : resources.textureView(target.view).unwrap();
      if (input.cluster?.kind === 'texture')
        throw RhiError.unavailable(
          'Deferred lighting requires storage-buffer capabilities',
          'use the Standard Forward path on this device',
        );
      const cluster: ClusterViewResources | undefined =
        input.cluster === null
          ? undefined
          : {
              kind: 'storage',
              lightDataBuffer: resources.buffer(input.cluster.lightData).unwrap(),
              clusterGridBuffer: resources.buffer(input.cluster.clusterGrid).unwrap(),
              lightIndexListBuffer: resources.buffer(input.cluster.lightIndexList).unwrap(),
              clusterUniformBuffer: resources.buffer(input.cluster.clusterUniform).unwrap(),
            };
      const sky = prepareMaterialSkylight(
        input.environment === undefined
          ? internal
          : {
              ...internal,
              environmentIbl: {
                skySh: resources.buffer(input.environment.skySh).unwrap(),
                prefilter: resources.textureView(input.environment.prefilter).unwrap(),
              },
            },
      ).skylightResources;
      const directionalShadow = viewOf(input.directionalShadow);
      const spotShadow = viewOf(input.spotShadow);
      if (internal.frameState.frameOutputs !== undefined) {
        if (directionalShadow !== undefined)
          internal.frameState.frameOutputs.directionalShadowView = directionalShadow;
        if (spotShadow !== undefined) internal.frameState.frameOutputs.spotShadowView = spotShadow;
      }
      const viewBindGroup = buildViewBindGroup(
        internal.runtime as RenderSystemInternals,
        internal.frameState,
        internal.pipelineState,
        internal.bindGroupCounts,
        {
          viewBindGroupLayout: state.viewLayout,
          sky,
          cluster,
          atmosphere:
            solarTable === undefined
              ? undefined
              : { transmittance: resources.textureView(solarTable).unwrap() },
          directionalShadow,
          spotShadow,
          cloudShadow: viewOf(input.cloudShadow),
          projector: internal.spotLightProjector?.view,
          projectorSampler: internal.spotLightProjector?.sampler,
        },
      );
      if (viewBindGroup === null)
        throw RhiError.unavailable(
          'Standard view/shadow resources',
          'repair the frame lighting resources',
        );
      pass.setPipeline(state.pipeline);
      pass.setBindGroup(0, viewBindGroup, [0]);
      const reflectionPlan = environmentPlan(internal);
      if (reflectionPlan === undefined) return;
      const { rows, arrays } = reflectionPlan;
      const probeGroup = bindDeferredAuxiliaryGroup(
        pass,
        resources,
        state,
        internal.bindGroupCounts,
        probe.value,
        diffuseGiBaseline,
        arrayTable,
        arrays,
      );
      const environments = collectDeferredEnvironments(sky, rows, arrays);
      const surfaces = [
        ...input.gbuffer.map((t) => resources.textureView(t.view).unwrap()),
        resources.textureView(input.depth).unwrap(),
        ...(input.ssao === undefined ? [] : [resources.textureView(input.ssao.view).unwrap()]),
      ];
      const paramsBuffer = resources.buffer(params.value).unwrap();
      const receiverView = viewOf(input.receiverGeometry);
      const capsuleResources = capsuleBuffers.map(({ resource }) =>
        resources.buffer(resource).unwrap(),
      );
      for (const env of environments) {
        const group = getOrCreateFromChain(
          current.groups,
          [
            ...surfaces,
            ...(receiverView === undefined ? [] : [receiverView]),
            env.irradianceSampler,
            paramsBuffer,
            ...capsuleResources,
            env.prefilterView,
            env.intensityBuffer,
            ...(directDfgLut === undefined ? [] : [directDfgLut.view]),
          ],
          'deferred-environment',
          () =>
            device
              .createBindGroup({
                layout: current.material,
                entries: [
                  ...(receiverView === undefined ? [] : [bgView(15, receiverView)]),
                  ...surfaces.map((v, binding) => bgView(binding, v)),
                  bgSamp(6, env.irradianceSampler),
                  bgBuf(7, paramsBuffer),
                  bgView(9, env.prefilterView),
                  bgBuf(12, env.intensityBuffer),
                  ...capsuleResources.map((b, i) => bgBuf(13 + i, b)),
                  ...(directDfgLut === undefined ? [] : [bgView(16, directDfgLut.view)]),
                ],
              })
              .unwrap(),
          internal.bindGroupCounts,
        );
        pass.setBindGroup(1, group);
        pass.draw(3);
      }
      const overflowPipeline = state.overflow?.compilation?.result;
      if (
        probeGroup === undefined ||
        arrays === undefined ||
        !overflowPipeline?.ok ||
        arrays.overflow.length === 0
      )
        return;
      pass.setPipeline(overflowPipeline.value);
      for (const { view: pmrem, sizeClass } of arrays.overflow) {
        pass.setBindGroup(
          3,
          probeGroup(arrays.views[1] === undefined ? [pmrem] : [pmrem, arrays.views[1]]),
        );
        pass.draw(3, 1, 0, sizeClass);
      }
    },
  });
}
