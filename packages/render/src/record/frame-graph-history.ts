import type {
  GraphAccess,
  GraphBuffer,
  GraphTextureView,
  RenderGraphBuilder,
  RenderGraphError,
} from '@forgeax/engine-render-graph';
import type {
  BindGroup,
  RenderPipeline,
  RhiRenderPassEncoder,
  Sampler,
  Texture,
  TextureFormat,
  TextureView,
} from '@forgeax/engine-rhi';
import { ok, type Result } from '@forgeax/engine-types';
import type { CloudTransportFormat } from '../cloud/reconstruction/history';
import { isTemporalAntialias } from '../components/camera';
import { addAtmosphereBackground } from '../environment/background';
import { recordAtmosphereCaptureBackground } from '../environment/capture';
import { motionBlurTemporalDemand } from '../features/motion-blur/motion-blur-params';
import {
  GPU_TEXTURE_USAGE_COPY_DST,
  GPU_TEXTURE_USAGE_COPY_SRC,
  GPU_TEXTURE_USAGE_RENDER_ATTACHMENT,
  GPU_TEXTURE_USAGE_STORAGE_BINDING,
  GPU_TEXTURE_USAGE_TEXTURE_BINDING,
} from '../gpu-texture-usage';
import { GPU_BUFFER_USAGE_UNIFORM } from '../gpu-usage';
import { pmremExtent } from '../ibl/pmrem';
import { SKY_SH_BYTES } from '../ibl/sky-sh';
import { type ProbeBackgroundResources, recordProbeBackground } from '../reflection/background';
import { addPmremArrayMigrations, type PmremArrayMigration } from '../reflection/pmrem-array';
import type { CameraSnapshot } from '../render-contract';
import {
  importHistorySurface,
  type RenderPipelineBuildContext,
  type RenderPipelineFrame,
  type RenderPipelineTarget,
} from '../render-pipeline';
import { ssrColorExtent, writeFullSsrColorViewport } from '../ssr/scene-color-input';
import { WATER_SSR_DEFAULT_PROFILE, WATER_SSR_PARAMS_BYTES } from '../ssr/water-profile';
import {
  CLOUD_HISTORY_FORMATS,
  getTemporalGpuState,
  stageTemporalGpuWrite,
  TEMPORAL_HISTORY_FORMATS,
  type TemporalGpuState,
  temporalReadIndex,
  temporalWriteIndex,
} from '../temporal/gpu';
import { recordContext } from '../world/view-record-context';
import { buildPerFrameBindGroups } from './frame-lighting';
import { unwrapRhi } from './helpers';
import { encodeMainPass } from './main-pass';
import { resolveReflectionProbeAtmosphereBindings } from './reflection-probe-atmosphere-bindings';
import { addReflectionProbePmremPasses } from './reflection-probe-pmrem';
import type { _InternalRenderPipelineContext, RenderSystemInternals } from './render-context';
import { type CaptureScenePasses, registerScenePass, scenePassContext } from './scene-pass-work';

const HISTORY_RW_USAGE =
  GPU_TEXTURE_USAGE_COPY_SRC |
  GPU_TEXTURE_USAGE_COPY_DST |
  GPU_TEXTURE_USAGE_RENDER_ATTACHMENT |
  GPU_TEXTURE_USAGE_TEXTURE_BINDING;

/** Both declared and physical faces use the capture view's direct geometry and lighting. */
export function encodeProbeFaceDraws(
  frame: _InternalRenderPipelineContext,
  pass: RhiRenderPassEncoder,
  camera: CameraSnapshot,
  offset: number,
  outputFormat: TextureFormat,
  viewBindGroup: BindGroup | null,
  environmentIbl = frame.environmentIbl,
): void {
  const colorFormat = outputFormat as GPUTextureFormat;
  const capture = {
    ...frame,
    viewBindGroup,
    ...(environmentIbl === undefined ? {} : { environmentIbl }),
    foldDispatchPlan: null,
    camera,
    viewBindGroupDynamicOffset: offset,
    transparentColorFormat: colorFormat,
    msaaActive: false,
    splitLdrSprite: false,
  };
  delete capture.reflectionProbes;
  delete capture.gpuDrivenSelection;
  delete capture.gpuDrivenStandardPbrFrameResources;
  encodeMainPass(capture, pass, undefined, { colorFormats: [colorFormat], passKind: 'forward' });
}

export function importTemporalHistoryTargets(
  graph: RenderGraphBuilder<RenderPipelineFrame>,
  algorithm: 'taa' | 'tsr',
  compute: boolean,
): NonNullable<RenderPipelineBuildContext<RenderPipelineFrame>['taaHistory']> {
  const usage =
    HISTORY_RW_USAGE | (algorithm === 'tsr' && compute ? GPU_TEXTURE_USAGE_STORAGE_BINDING : 0);
  const imp = (
    label: string,
    kind: 'color' | 'temporal' | 'stability' | 'flicker',
    role: 'read' | 'write',
  ): RenderPipelineTarget =>
    unwrapRhi(
      importHistorySurface(
        graph,
        algorithm === 'tsr' ? label.replace('taa-', 'tsr-') : label,
        {
          format:
            algorithm === 'tsr' && kind === 'stability'
              ? 'rgba8unorm'
              : TEMPORAL_HISTORY_FORMATS[kind],
          size: 'surface',
          usage,
        },
        (frame) => {
          const internal = frame as _InternalRenderPipelineContext;
          const state = getTemporalGpuState(
            internal.frameState,
            internal.runtime.device,
            recordContext(internal.runtime).deviceScope,
            frame.targetW,
            frame.targetH,
            false,
            frame.camera,
          );
          const pair = state[kind];
          if (pair === undefined)
            throw new Error(`temporal ${kind} history resolved for ${algorithm}`);
          return pair[role === 'read' ? temporalReadIndex(state) : temporalWriteIndex(state)];
        },
        `${label}.view`,
      ),
    );
  return {
    currentColor: imp('taa-history-current-color', 'color', 'write'),
    currentStability: imp('taa-history-current-stability', 'stability', 'write'),
    previousStability: imp('taa-history-previous-stability', 'stability', 'read'),
    previousColor: imp('taa-history-previous-color', 'color', 'read'),
    currentTemporal: imp('taa-history-current-temporal', 'temporal', 'write'),
    previousTemporal: imp('taa-history-previous-temporal', 'temporal', 'read'),
    ...(algorithm === 'taa'
      ? {
          currentFlicker: imp('taa-history-current-flicker', 'flicker', 'write'),
          previousFlicker: imp('taa-history-previous-flicker', 'flicker', 'read'),
        }
      : {}),
  };
}

type CloudHistoryKind = keyof typeof CLOUD_HISTORY_FORMATS;
const CLOUD_HISTORY_FIELD = {
  radiance: 'cloudRadiance',
  transmittance: 'cloudTransmittance',
  depth: 'cloudDepth',
} as const satisfies Record<CloudHistoryKind, keyof TemporalGpuState>;

function cloudHistoryState(frame: _InternalRenderPipelineContext) {
  return getTemporalGpuState(
    frame.frameState,
    frame.runtime.device,
    recordContext(frame.runtime).deviceScope,
    frame.targetW,
    frame.targetH,
    true,
    frame.camera,
    isTemporalAntialias(frame.camera.antialias)
      ? frame.camera.antialias === 'tsr'
        ? 'tsr'
        : 'taa'
      : 'scene-color',
  );
}

/** Stage the same ping-pong state that backs the imported cloud attachments. */
export function stageCloudHistoryWrite(frame: _InternalRenderPipelineContext): void {
  stageTemporalGpuWrite(frame.frameState, cloudHistoryState(frame));
}

export function importCloudHistoryTargets(
  graph: RenderGraphBuilder<RenderPipelineFrame>,
  transportFormat: CloudTransportFormat,
  depthFormat: CloudTransportFormat = CLOUD_HISTORY_FORMATS.depth,
): NonNullable<RenderPipelineBuildContext<RenderPipelineFrame>['cloudHistory']> {
  const imp = (
    label: string,
    kind: CloudHistoryKind,
    role: 'read' | 'write',
    format: CloudTransportFormat,
  ): RenderPipelineTarget =>
    unwrapRhi(
      importHistorySurface(
        graph,
        label,
        { format, size: 'half-surface', usage: HISTORY_RW_USAGE, domain: 'linear-hdr' },
        (frame) => {
          const state = cloudHistoryState(frame as _InternalRenderPipelineContext);
          if (!state.cloudHistoryEnabled)
            throw new Error('cloud history target resolved without a cloud-enabled temporal state');
          const pair = state[CLOUD_HISTORY_FIELD[kind]];
          if (pair === undefined) throw new Error(`cloud ${kind} history is unavailable`);
          return pair[role === 'read' ? temporalReadIndex(state) : temporalWriteIndex(state)];
        },
      ),
    );
  return {
    currentRadiance: imp('cloud-history-radiance-current', 'radiance', 'write', transportFormat),
    previousRadiance: imp('cloud-history-radiance-previous', 'radiance', 'read', transportFormat),
    currentTransmittance: imp(
      'cloud-history-transmittance-current',
      'transmittance',
      'write',
      transportFormat,
    ),
    previousTransmittance: imp(
      'cloud-history-transmittance-previous',
      'transmittance',
      'read',
      transportFormat,
    ),
    currentDepth: imp('cloud-history-depth-current', 'depth', 'write', depthFormat),
    previousDepth: imp('cloud-history-depth-previous', 'depth', 'read', depthFormat),
  };
}

export function importWaterSsrInputParams(
  graph: RenderGraphBuilder<RenderPipelineFrame>,
): GraphBuffer {
  const params = unwrapRhi(
    graph.createBuffer('water-ssr-input-params', { size: WATER_SSR_PARAMS_BYTES }),
  );
  const payload = new Float32Array(WATER_SSR_PARAMS_BYTES / 4);
  const values = new DataView(payload.buffer);
  unwrapRhi(
    graph.addCopyPass('water-ssr-input-params-upload', {
      accesses: [{ resource: params, usage: 'copy-dst' }],
      encodeDirect: (_encoder, frame, resources) => {
        const internal = frame as _InternalRenderPipelineContext;
        const { activeTemporalGpuState: history, temporalView } = internal.frameState;
        const valid =
          isTemporalAntialias(internal.camera.antialias) &&
          history?.valid === true &&
          history.device === frame.runtime.device &&
          history.mode === internal.camera.antialias &&
          history.width === frame.targetW &&
          history.height === frame.targetH &&
          temporalView.accepted?.input.historyVersion === internal.camera.historyVersion;
        const colorSize = ssrColorExtent({ width: frame.targetW, height: frame.targetH });
        writeFullSsrColorViewport(values, 32, colorSize.width, colorSize.height);
        payload.set([Number(valid), 1, WATER_SSR_DEFAULT_PROFILE.intensity, 0], 16);
        unwrapRhi(
          frame.runtime.device.queue.writeBuffer(unwrapRhi(resources.buffer(params)), 0, payload),
        );
      },
    }),
  );
  return params;
}

/** Without temporal AA, opaque Forward SSR samples the previous post-transparency scene at half resolution. */
export function importSsrSceneColorTargets(
  graph: RenderGraphBuilder<RenderPipelineFrame>,
  width: number,
  height: number,
): Result<
  {
    readonly ssrSceneColorHistory: RenderPipelineTarget;
    readonly ssrSceneColorOutput: RenderPipelineTarget;
  },
  RenderGraphError
> {
  const size = ssrColorExtent({ width, height });
  const bind = (
    label: string,
    indexOf: typeof temporalReadIndex,
  ): Result<RenderPipelineTarget, RenderGraphError> => {
    const resolve = (frame: RenderPipelineFrame) => {
      const internal = frame as _InternalRenderPipelineContext;
      const state = getTemporalGpuState(
        internal.frameState,
        internal.runtime.device,
        recordContext(internal.runtime).deviceScope,
        frame.targetW,
        frame.targetH,
        false,
        internal.camera,
        'scene-color',
      );
      return state.color[indexOf(state)];
    };
    const texture = graph.importTexture(
      label,
      {
        format: 'rgba16float',
        size,
        mipLevelCount: 1,
        usage:
          GPU_TEXTURE_USAGE_COPY_SRC |
          GPU_TEXTURE_USAGE_RENDER_ATTACHMENT |
          GPU_TEXTURE_USAGE_TEXTURE_BINDING,
        domain: 'linear-hdr',
      },
      (frame) => resolve(frame).texture,
    );
    if (!texture.ok) return texture;
    const view = graph.importView(
      texture.value,
      { dimension: '2d', label: `${label}.view`, mipLevelCount: 1 },
      (frame) => resolve(frame).view,
    );
    return view.ok
      ? ok({
          texture: texture.value,
          view: view.value,
          format: 'rgba16float',
          sampleCount: 1,
          domain: 'linear-hdr',
        })
      : view;
  };
  const read = bind('ssr-hit-color-history', temporalReadIndex);
  if (!read.ok) return read;
  const write = bind('ssr-scene-color-output', temporalWriteIndex);
  return write.ok
    ? ok({ ssrSceneColorHistory: read.value, ssrSceneColorOutput: write.value })
    : write;
}

export function shouldUseTemporalFrameTransaction(
  antialias: CameraSnapshot['antialias'],
  temporalDemand = false,
): boolean {
  return isTemporalAntialias(antialias) || temporalDemand;
}

export function isMotionBlurTemporalDemand(
  motionBlur: CameraSnapshot['motionBlur'] | undefined,
): boolean {
  return (
    motionBlur !== undefined &&
    motionBlurTemporalDemand({
      shutterAngle: motionBlur.shutterAngle,
      maxRadiusPixels: motionBlur.maxRadiusPixels,
      sampleCount: motionBlur.sampleCount,
      targetFps: motionBlur.targetFps ?? 60,
    })
  );
}

export interface ReflectionProbeFilterGraphWork {
  readonly probeIndex: number;
  readonly faceIndex: number;
  readonly mipLevel: number;
}

export interface ReflectionProbeFilterGraphState {
  readonly work: readonly ReflectionProbeFilterGraphWork[];
  readonly maxStepsPerFrame: number;
}

export interface ReflectionProbeGraphWork {
  readonly captureGeneration?: number;
  readonly atmosphere?: import('../environment/storage').AtmosphereStorage | undefined;
  readonly background?: ProbeBackgroundResources;
  readonly probeIndex: number;
  readonly rawTexture: Texture;
  readonly rawCubeView: TextureView;
  readonly rawFaceViews: readonly TextureView[];
  readonly rawDepthTexture: Texture;
  readonly rawCaptureFace: number | undefined;
  readonly rawDepthView: TextureView;
  readonly rawSize: number;
  readonly faceCamera?: CameraSnapshot;
  readonly viewBindGroupDynamicOffset?: number;
  readonly filteredTexture: Texture;
  readonly filteredView: TextureView;
  readonly filterScratchTexture: Texture;
  readonly filterScratchView: TextureView;
  readonly outputFormat: TextureFormat;
  readonly sampler: Sampler;
  readonly filterPipeline: RenderPipeline;
  readonly filterGroup0: readonly BindGroup[] | undefined;
  readonly filterGroup1: BindGroup;
  readonly filteredSize: number;
  readonly filteredLayer?: number;
  readonly filteredArrayLayers?: number;
  readonly filteredGeneration?: number;
  readonly step: ReflectionProbeFilterGraphWork | undefined;
}

export interface ReflectionProbeGraphState {
  readonly work: readonly ReflectionProbeGraphWork[];
  readonly migrations?: readonly PmremArrayMigration[] | undefined;
}

export function boundedReflectionProbeFilterWork(
  state: ReflectionProbeFilterGraphState,
): readonly ReflectionProbeFilterGraphWork[] {
  return state.work.slice(0, Math.max(0, state.maxStepsPerFrame));
}

function importProbeTexture2d(
  builder: RenderGraphBuilder<RenderPipelineFrame>,
  name: string,
  format: TextureFormat,
  width: number,
  height: number,
  depthOrArrayLayers: number,
  usage: number,
  resolve: () => Texture,
) {
  return builder.importTexture(
    name,
    {
      format,
      size: { width, height, depthOrArrayLayers },
      mipLevelCount: 1,
      sampleCount: 1,
      dimension: '2d',
      usage,
    },
    resolve,
  );
}

/** Import the retained medium generation rather than the live display generation. */
function importProbeAtmosphereTables(
  builder: RenderGraphBuilder<RenderPipelineFrame>,
  work: ReflectionProbeGraphWork,
  clusters:
    | import('../pipeline/standard-lighting/graph').StandardClusterGraphBuffers
    | null
    | undefined,
): Result<
  { readonly views: Record<string, GraphTextureView>; readonly skySh?: GraphBuffer },
  RenderGraphError
> {
  const frozen = work.atmosphere;
  const frozenViews: Record<string, GraphTextureView> = {};
  if (frozen === undefined) return ok({ views: frozenViews });
  for (const [name, width, height, layers, usage] of [
    ['sky', 128, 128, 6, 0x14],
    ['prefilter', 336, 256, 1, 0x17],
    ['distantSkyLight', 1, 1, 1, 0x0c],
    ['transmittance', 256, 64, 1, 0x0c],
    ['multipleScattering', 32, 32, 1, 0x0c],
  ] as const) {
    const texture = builder.importTexture(
      `reflection-probe.${work.probeIndex}.atmosphere.${name}`,
      {
        format: 'rgba16float',
        size: { width, height, depthOrArrayLayers: layers },
        mipLevelCount: 1,
        usage: clusters?.kind === 'texture' ? (usage & ~0x08) | 0x10 : usage,
      },
      () => frozen[name],
    );
    if (!texture.ok) return texture;
    const view = builder.view(texture.value, { dimension: layers === 6 ? 'cube' : '2d' });
    if (!view.ok) return view;
    frozenViews[name] = view.value;
  }
  const skySh = builder.importBuffer(
    `reflection-probe.${work.probeIndex}.sky-sh`,
    { size: SKY_SH_BYTES, usage: GPU_BUFFER_USAGE_UNIFORM },
    () => frozen.skySh,
  );
  return skySh.ok ? ok({ views: frozenViews, skySh: skySh.value }) : skySh;
}

function importReflectionProbeTargets(
  builder: RenderGraphBuilder<RenderPipelineFrame>,
  work: ReflectionProbeGraphWork,
) {
  const p = `reflection-probe.${work.probeIndex}`;
  const raw = importProbeTexture2d(
    builder,
    `${p}.raw`,
    work.outputFormat,
    work.rawSize,
    work.rawSize,
    6,
    0x15,
    () => work.rawTexture,
  );
  if (!raw.ok) return raw;
  const rawCube = builder.importView(
    raw.value,
    { label: `${p}.raw-cube`, dimension: 'cube', arrayLayerCount: 6 },
    () => work.rawCubeView,
  );
  if (!rawCube.ok) return rawCube;
  const ext = pmremExtent(work.filteredSize);
  const filtered = importProbeTexture2d(
    builder,
    `${p}.filtered`,
    work.outputFormat,
    ext.width,
    ext.height,
    work.filteredArrayLayers ?? 1,
    0x15,
    () => work.filteredTexture,
  );
  if (!filtered.ok) return filtered;
  const filteredAtlas = builder.importView(
    filtered.value,
    {
      label: `${p}.filtered-atlas`,
      dimension: '2d',
      baseArrayLayer: work.filteredLayer ?? 0,
      arrayLayerCount: 1,
    },
    () => work.filteredView,
  );
  return filteredAtlas.ok
    ? ok({
        raw: raw.value,
        rawCube: rawCube.value,
        filtered: filtered.value,
        filteredAtlas: filteredAtlas.value,
      })
    : filteredAtlas;
}

function addReflectionProbeCaptureFacePass(
  builder: RenderGraphBuilder<RenderPipelineFrame>,
  work: ReflectionProbeGraphWork,
  face: number,
  raw: import('@forgeax/engine-render-graph').GraphTexture,
  frozenViews: Record<string, GraphTextureView>,
  frozenSkySh: GraphBuffer | undefined,
  environmentCube: import('../environment/ibl').GraphEnvironment | undefined,
  captureShadows: import('../typed-shadow-passes').TypedShadowTargets | undefined,
  clusters:
    | import('../pipeline/standard-lighting/graph').StandardClusterGraphBuffers
    | null
    | undefined,
  scenePass: CaptureScenePasses['probe'] | undefined,
): Result<void, RenderGraphError> {
  const p = `reflection-probe.${work.probeIndex}`;
  const view = builder.importView(
    raw,
    {
      label: `${p}.capture-face-${face}`,
      dimension: '2d',
      baseArrayLayer: face,
      arrayLayerCount: 1,
    },
    () => work.rawFaceViews[face] as TextureView,
  );
  if (!view.ok) return view;
  const depthTexture = importProbeTexture2d(
    builder,
    `${p}.capture-depth`,
    'depth32float-stencil8',
    work.rawSize,
    work.rawSize,
    1,
    0x10,
    () => work.rawDepthTexture,
  );
  if (!depthTexture.ok) return depthTexture;
  const depth = builder.importView(
    depthTexture.value,
    { label: `${p}.capture-depth-view`, dimension: '2d' },
    () => work.rawDepthView,
  );
  if (!depth.ok) return depth;
  const frozen = work.atmosphere;
  const atmosphereBackground = captureShadows !== undefined && frozen !== undefined;
  if (atmosphereBackground) {
    const prepared = addAtmosphereBackground(
      builder,
      { texture: raw, view: view.value, format: work.outputFormat, sampleCount: 1 },
      { directional: captureShadows.directional?.view },
      { mode: 'full', clusters },
    );
    if (!prepared.ok) return prepared;
  }
  const request = registerScenePass(
    builder,
    scenePass ?? {
      selector: undefined,
      excludeSelector: undefined,
      recordMode: undefined,
      passKind: 'forward',
      gpu: false,
      gpuFilter: undefined,
      late: false,
      capture: true,
      camera: () => work.faceCamera,
    },
  );
  const accesses: GraphAccess[] = [];
  for (const res of [
    captureShadows?.directional?.view,
    captureShadows?.spot?.view,
    captureShadows?.point?.view,
    ...Object.values(frozenViews),
    environmentCube?.sky,
    environmentCube?.prefilter,
  ]) {
    if (res !== undefined) accesses.push({ resource: res, usage: 'sampled-read' });
  }
  const skySh = frozenSkySh ?? environmentCube?.skySh;
  if (skySh !== undefined) accesses.push({ resource: skySh, usage: 'uniform-read' });
  accesses.push(
    { resource: view.value, usage: 'color-attachment' },
    { resource: depth.value, usage: 'depth-stencil-write' },
  );
  const added = builder.addRasterPass(`${p}.capture.${face}`, {
    accesses,
    colorAttachments: [
      {
        view: view.value,
        loadOp: atmosphereBackground ? 'load' : 'clear',
        storeOp: 'store',
        clearValue: { r: 0, g: 0, b: 0, a: 1 },
      },
    ],
    depthStencilAttachment: {
      view: depth.value,
      depthClearValue: 0,
      depthLoadOp: 'clear',
      depthStoreOp: 'store',
      stencilClearValue: 0,
      stencilLoadOp: 'clear',
      stencilStoreOp: 'store',
    },
    encodeDirect: (pass, frame, resources) => {
      const internal = scenePassContext(frame as _InternalRenderPipelineContext, request);
      if (work.faceCamera === undefined || work.viewBindGroupDynamicOffset === undefined) return;
      const captured = (name: string) => {
        const v = frozenViews[name];
        if (v === undefined) throw new Error(`Missing frozen atmosphere view: ${name}`);
        return unwrapRhi(resources.textureView(v));
      };
      if (frozen !== undefined && captureShadows === undefined) {
        recordAtmosphereCaptureBackground(
          frame,
          pass,
          work.outputFormat,
          work.viewBindGroupDynamicOffset,
          captured('transmittance'),
          captured('transmittance'),
          captured('multipleScattering'),
        );
      } else if (frozen === undefined) {
        recordProbeBackground(
          work.background,
          internal,
          work.faceCamera,
          pass,
          environmentCube === undefined
            ? undefined
            : unwrapRhi(resources.textureView(environmentCube.sky)),
        );
      }
      const captureViews =
        frozen === undefined
          ? undefined
          : resolveReflectionProbeAtmosphereBindings(
              {
                atmosphereAvailable: internal.pipelineState.atmosphereAvailable === true,
                atmosphereFallbackView: internal.pipelineState.atmosphereFallbackView,
              },
              () => ({
                distantSkyLight: captured('distantSkyLight'),
                transmittance: captured('transmittance'),
                multipleScattering: captured('multipleScattering'),
              }),
            );
      const capturedGroups = buildPerFrameBindGroups(
        internal.runtime as RenderSystemInternals,
        internal.frameState,
        internal.pipelineState,
        true,
        internal.bindGroupCounts,
        {
          atmosphere: captureViews,
          directionalShadow:
            captureShadows?.directional === undefined
              ? (internal.frameState.frameOutputs.directionalShadowView ?? undefined)
              : unwrapRhi(resources.textureView(captureShadows.directional.view)),
          spotShadow:
            captureShadows === undefined
              ? (internal.frameState.frameOutputs.spotShadowView ?? undefined)
              : captureShadows.spot === undefined
                ? undefined
                : unwrapRhi(resources.textureView(captureShadows.spot.view)),
        },
        true,
        internal.standardLighting,
      );
      const requireEnv = () => {
        if (environmentCube === undefined) throw new Error('Missing capture environment cube');
        return environmentCube;
      };
      const environmentIbl =
        environmentCube === undefined && frozen === undefined
          ? internal.environmentIbl
          : {
              skySh: unwrapRhi(resources.buffer(frozenSkySh ?? requireEnv().skySh)),
              prefilter:
                frozen === undefined
                  ? unwrapRhi(resources.textureView(requireEnv().prefilter))
                  : captured('prefilter'),
            };
      encodeProbeFaceDraws(
        internal,
        pass,
        work.faceCamera,
        work.viewBindGroupDynamicOffset,
        work.outputFormat,
        capturedGroups.viewBindGroup,
        environmentIbl,
      );
    },
  });
  return added.ok ? ok(undefined) : added;
}

export function addReflectionProbeGraphPasses(
  builder: RenderGraphBuilder<RenderPipelineFrame>,
  state: ReflectionProbeGraphState,
  environmentCube?: import('../environment/ibl').GraphEnvironment,
  captureShadows?: import('../typed-shadow-passes').TypedShadowTargets,
  clusters?: import('../pipeline/standard-lighting/graph').StandardClusterGraphBuffers | null,
  scenePasses?: CaptureScenePasses,
): Result<readonly GraphAccess[], RenderGraphError> {
  const accesses: GraphAccess[] = [];
  const migrated = addPmremArrayMigrations(builder, state.migrations ?? []);
  if (!migrated.ok) return migrated;
  for (const work of state.work) {
    const tables = importProbeAtmosphereTables(builder, work, clusters);
    if (!tables.ok) return tables;
    const targets = importReflectionProbeTargets(builder, work);
    if (!targets.ok) return targets;
    const { raw, rawCube, filtered, filteredAtlas } = targets.value;
    if (work.rawCaptureFace !== undefined) {
      const cap = addReflectionProbeCaptureFacePass(
        builder,
        work,
        work.rawCaptureFace,
        raw,
        tables.value.views,
        tables.value.skySh,
        environmentCube,
        captureShadows,
        clusters,
        state.work.length === 1 ? scenePasses?.probe : undefined,
      );
      if (!cap.ok) return cap;
    }
    const filteredStep = addReflectionProbePmremPasses(
      builder,
      work,
      rawCube,
      filtered,
      filteredAtlas,
    );
    if (!filteredStep.ok) return filteredStep;
    accesses.push({ resource: filteredAtlas, usage: 'sampled-read' });
  }
  return ok(accesses);
}
