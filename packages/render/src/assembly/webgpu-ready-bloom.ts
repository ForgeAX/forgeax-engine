import type { CompiledRenderGraphInfo } from '@forgeax/engine-render-graph';
import type { RenderPipeline, RhiDevice } from '@forgeax/engine-rhi';
import { RhiError } from '@forgeax/engine-rhi';
import { GPU_BUFFER_USAGE_COPY_DST, GPU_BUFFER_USAGE_UNIFORM } from '../gpu-usage';
import { type BloomInspection, emptyBloomInspection } from '../inspection-types';
import type { DeviceScope, RhiErrorListenerRegistry } from '../lifecycle';
import { bloomFilterFormat, inspectStandardBloomGraph } from '../pipeline/standard-post';
import type { PipelineCache, PipelineDeviceProvider } from '../pipeline-spec';
import type { BloomFrameReceipts } from '../record/frame-snapshot';
import type { BloomPersistentBundle, PerPassResources } from '../record/render-context';
import { bglBuf, bglSamp, bglTex, STAGE_F } from './bgl-helpers';
import { runShimSyncStep } from './renderer-helpers';
import {
  BLOOM_COMPOSITE_PARAMS_BYTES,
  BLOOM_HORIZONTAL_PARAMS_BYTES,
  BLOOM_VERTICAL_PARAMS_BYTES,
  HDR_COLOR_ATTACHMENT_FORMAT,
} from './webgpu-ready-contract';
import { buildPipelineOrThrow, fullscreenPipelineSpec } from './webgpu-ready-passes';
import type { EngineShaderModules } from './webgpu-ready-shaders';

type BloomModule = NonNullable<EngineShaderModules['bloomHorizontal']>;

type BloomResourceOwner = Required<
  Pick<
    PerPassResources,
    | 'ensureBloomResources'
    | 'getBloomResources'
    | 'commitBloomResources'
    | 'commitBloomFrameReceipts'
    | 'discardBloomResources'
    | 'retireBloomResources'
    | 'drainBloomResources'
    | 'inspectBloomResources'
  >
>;

interface BloomPass {
  readonly pipeline: RenderPipeline;
  readonly bindGroupLayout: NonNullable<BloomPersistentBundle['bloomHorizontalBindGroupLayout']>;
  readonly paramsBuffer: NonNullable<BloomPersistentBundle['bloomHorizontalParamsBuffer']>;
}

const NO_BLOOM_PASS = { pipeline: null, bindGroupLayout: null, paramsBuffer: null } as const;

function shimStep<T>(
  fn: () => import('@forgeax/engine-rhi').Result<T, RhiError>,
  expected: string,
  hint: string,
): T {
  const res = runShimSyncStep(fn, 'webgpu-runtime-error', expected, hint);
  if (!res.ok) throw res.error;
  return res.value;
}

function createBloomPass(
  device: RhiDevice,
  provider: PipelineDeviceProvider,
  cache: PipelineCache,
  scope: DeviceScope,
  name: 'bloom-horizontal' | 'bloom-vertical' | 'bloom-composite',
  module: BloomModule | null,
  textureCount: number,
  paramsBytes: number,
): BloomPass | typeof NO_BLOOM_PASS {
  if (module === null) return NO_BLOOM_PASS;
  const entries = [
    ...Array.from({ length: textureCount }, (_, i) => bglTex(i, STAGE_F, 'float', '2d')),
    bglSamp(textureCount, STAGE_F, 'filtering'),
    bglBuf(textureCount + 1, STAGE_F),
  ];
  const bindGroupLayout = shimStep(
    () => device.createBindGroupLayout({ label: `${name}-bgl`, entries }),
    `createBindGroupLayout(${name}) succeeded`,
    'check device.limits.maxBindGroupsPerPipelineLayout',
  );
  scope._adopt('binding', bindGroupLayout, () => undefined);
  const layout = shimStep(
    () => device.createPipelineLayout({ label: `${name}-pl`, bindGroupLayouts: [bindGroupLayout] }),
    `createPipelineLayout(${name}) succeeded`,
    `verify ${name} BindGroupLayout matches shader @group(0) bindings`,
  );
  scope._adopt('binding', layout, () => undefined);
  const pipeline = buildPipelineOrThrow(
    fullscreenPipelineSpec(
      `forgeax::post::${name}`,
      'post-process',
      name === 'bloom-composite' ? HDR_COLOR_ATTACHMENT_FORMAT : bloomFilterFormat(device.caps),
      1,
    ),
    provider,
    cache,
    { vertex: module, fragment: module, layout },
    `createRenderPipeline (${name} fullscreen) failed; inspect gpuMessage`,
  );
  scope._adopt('pipeline', pipeline, () => undefined);
  const paramsBuffer = shimStep(
    () =>
      device.createBuffer({
        label: `${name}-params-ubo`,
        size: paramsBytes,
        usage: GPU_BUFFER_USAGE_UNIFORM | GPU_BUFFER_USAGE_COPY_DST,
        mappedAtCreation: false,
      }),
    `createBuffer (${name} params UBO) succeeded`,
    'check device.limits.maxUniformBufferBindingSize',
  );
  scope._adopt('buffer', paramsBuffer, (value) => {
    device.destroyBuffer(value);
  });
  return { pipeline, bindGroupLayout, paramsBuffer };
}

function buildBloomBundle(
  device: RhiDevice,
  provider: PipelineDeviceProvider,
  cache: PipelineCache,
  scope: DeviceScope,
  modules: EngineShaderModules,
  generation: number,
): BloomPersistentBundle {
  const { bloomHorizontal, bloomVertical, bloomComposite } = modules;
  const sampler =
    bloomHorizontal !== null || bloomVertical !== null || bloomComposite !== null
      ? (() => {
          const s = shimStep(
            () =>
              device.createSampler({
                label: 'bloom-sampler',
                magFilter: 'linear',
                minFilter: 'linear',
                mipmapFilter: 'linear',
                addressModeU: 'clamp-to-edge',
                addressModeV: 'clamp-to-edge',
              }),
            'createSampler (bloom) succeeded',
            'check device.limits.maxSamplersPerShaderStage',
          );
          scope._adopt('binding', s, () => undefined);
          return s;
        })()
      : null;
  const horizontal = createBloomPass(
    device,
    provider,
    cache,
    scope,
    'bloom-horizontal',
    bloomHorizontal,
    1,
    BLOOM_HORIZONTAL_PARAMS_BYTES,
  );
  const vertical = createBloomPass(
    device,
    provider,
    cache,
    scope,
    'bloom-vertical',
    bloomVertical,
    2,
    BLOOM_VERTICAL_PARAMS_BYTES,
  );
  const composite = createBloomPass(
    device,
    provider,
    cache,
    scope,
    'bloom-composite',
    bloomComposite,
    2,
    BLOOM_COMPOSITE_PARAMS_BYTES,
  );
  return {
    scope,
    generation,
    bloomHorizontalPipeline: horizontal.pipeline,
    bloomVerticalPipeline: vertical.pipeline,
    bloomCompositePipeline: composite.pipeline,
    bloomHorizontalBindGroupLayout: horizontal.bindGroupLayout,
    bloomVerticalBindGroupLayout: vertical.bindGroupLayout,
    bloomCompositeBindGroupLayout: composite.bindGroupLayout,
    bloomSampler: sampler,
    bloomHorizontalParamsBuffer: horizontal.paramsBuffer,
    bloomVerticalParamsBuffer: vertical.paramsBuffer,
    bloomCompositeParamsBuffer: composite.paramsBuffer,
  };
}

function reportBloomFenceFailure(errorRegistry: RhiErrorListenerRegistry, cause: unknown): void {
  errorRegistry.fire(
    cause instanceof RhiError
      ? cause
      : RhiError.runtimeFailure(
          'Bloom queue completion resolves after the submitted frame retires',
          'inspect renderer errors for the queue completion cause',
          {
            error: {
              code: 'bloom-fence-rejected',
              message: String(cause),
              ...(cause instanceof Error ? { name: cause.name } : {}),
            },
          },
        ),
  );
}

function activeBloomInspection(
  graph: CompiledRenderGraphInfo | undefined,
  receipts: BloomFrameReceipts | undefined,
  resourceCount: number,
  generation: number,
): BloomInspection {
  const inspection = inspectStandardBloomGraph(graph);
  return {
    graphStatus: inspection.status,
    enabled: true,
    levelCount: inspection.levelCount,
    levelDimensions: inspection.levelDimensions,
    horizontalPassCount: inspection.horizontalPassCount,
    verticalPassCount: inspection.verticalPassCount,
    targetCount: inspection.targetCount,
    targetBytes: inspection.targetBytes,
    resourceCount,
    passCount: inspection.passCount,
    encodeCount: receipts?.encodeCount ?? 0,
    bindGroupCount: receipts?.bindGroupCount ?? 0,
    uploadCount: receipts?.uploadCount ?? 0,
    residentChildBytes: inspection.status !== 'valid' ? 0 : inspection.targetBytes,
    generation,
    state: 'active',
  };
}

export function createBloomResourceOwner(
  device: RhiDevice,
  rendererScope: DeviceScope,
  errorRegistry: RhiErrorListenerRegistry,
  provider: PipelineDeviceProvider,
  cache: PipelineCache,
  modules: EngineShaderModules,
  enabled: boolean,
  prepareModules?: () => void,
): BloomResourceOwner {
  return ownBloomGenerations(
    rendererScope,
    `${rendererScope.owner}:standard-bloom`,
    errorRegistry,
    () => {
      if (!enabled) return undefined;
      prepareModules?.();
      return modules;
    },
    (scope, generation, shaders) =>
      buildBloomBundle(device, provider, cache, scope, shaders, generation),
  );
}

export function ownBloomGenerations<Input>(
  parent: DeviceScope,
  label: string,
  errors: RhiErrorListenerRegistry,
  prepare: () => Input | undefined,
  build: (scope: DeviceScope, generation: number, input: Input) => BloomPersistentBundle,
): BloomResourceOwner {
  let active: BloomPersistentBundle | undefined;
  let candidate: BloomPersistentBundle | undefined;
  let generation = 0;
  let lastReceipts: BloomFrameReceipts | undefined;
  const retiring = new Set<BloomPersistentBundle>();

  return {
    ensureBloomResources: () => {
      if (candidate !== undefined || active !== undefined) return;
      const input = prepare();
      if (input === undefined) return;
      const scope = parent.createChild(label);
      try {
        candidate = build(scope, generation + 1, input);
      } catch (cause) {
        scope.abandon();
        throw cause;
      }
    },
    getBloomResources: () => candidate ?? active ?? null,
    commitBloomResources: () => {
      if (candidate === undefined) return;
      active = candidate;
      candidate = undefined;
      generation = active.generation;
    },
    commitBloomFrameReceipts: (receipts) => {
      lastReceipts = receipts;
    },
    discardBloomResources: () => {
      candidate?.scope.abandon();
      candidate = undefined;
    },
    retireBloomResources: (completion) => {
      const bundle = active;
      if (bundle === undefined) return;
      active = undefined;
      retiring.add(bundle);
      bundle.scope.beginRetire();
      const finish = () => {
        if (retiring.delete(bundle)) bundle.scope.retire();
      };
      void completion.then(finish, (cause) => {
        if (retiring.has(bundle)) reportBloomFenceFailure(errors, cause);
        finish();
      });
    },
    drainBloomResources: () => {
      candidate?.scope.abandon();
      candidate = undefined;
      active?.scope.retire();
      active = undefined;
      for (const bundle of retiring) bundle.scope.retire();
      retiring.clear();
    },
    inspectBloomResources: (graph) => {
      const current = active?.scope.isAlive() ? active : undefined;
      let newest = 0;
      let count = current?.scope.resourceDelta() ?? 0;
      for (const bundle of retiring) {
        if (bundle.scope.state !== 'retiring') continue;
        newest = Math.max(newest, bundle.generation);
        count += bundle.scope.resourceDelta();
      }
      if (current !== undefined)
        return activeBloomInspection(graph, lastReceipts, count, current.generation);
      return newest === 0
        ? emptyBloomInspection()
        : {
            ...emptyBloomInspection(),
            resourceCount: count,
            generation: newest,
            state: 'retiring',
          };
    },
  };
}
