import { adaptDynamicTextureDevice, DynamicTextureStore } from '@forgeax/engine-assets-runtime';
import type {
  BindGroupLayout,
  PipelineLayout,
  RenderPipeline,
  RhiCanvasContext,
  RhiCanvasTarget,
  RhiDevice,
} from '@forgeax/engine-rhi';
import { err, ok, type Result, RhiError } from '@forgeax/engine-rhi';
import type { ShaderCatalog } from '@forgeax/engine-shader';
import type { ParamSchemaEntry } from '@forgeax/engine-types';
import { adoptBackendDevice, DeviceScope } from '../../device/device-scope';
import { GpuResidencyCache } from '../../device/gpu-residency';
import { RecoverError, type RecoverFailure } from '../../errors/recover';
import type { FirstEntryMap } from '../../record/first-entry-map';
import type {
  GpuPassTimingObservation,
  GpuPassTimingSession,
} from '../../record/gpu-pass-timing/index.js';
import type { PipelineState, RenderSystemInternals } from '../../record/render-context';
import type { RecoveryPostProcessResources, RecoveryRootBundle } from '../../recovery/types';
import type { RendererState } from '../../render-system';
import {
  prepareMaterialShaders,
  type ShaderDeviceAdapterInternal,
} from '../material-shader-policy';
import type { MeshSsboGrowResult, MeshSsboState } from '../mesh-ssbo-grow';
import { structuredRendererCause } from '../renderer-facade';
import { ensureContextConfigured } from '../renderer-helpers';
import type { RecoveryContinuation, RecoveryDeadline, RecoveryPhase } from '../renderer-lifecycle';
import type { WebGPURendererInternals } from '../webgpu-renderer-contract';
import { attachDeviceLostFanout } from './device-loss-fanout';
import type { RecoveryFailureLocation } from './failure-location';
import { buildGenerationAggregate, type GenerationAggregate } from './generation';
import {
  acquireDeviceGeneration,
  probeCandidateDeviceExecution,
  runRecoveryStep,
} from './recovery-attempt';

export type RendererShaderState = {
  readonly device: RhiDevice;
  shaderInstance: ShaderCatalog | null;
  sharedShaderModuleAdapter: ShaderDeviceAdapterInternal | null;
  sharedImmediateShaderModuleAdapter: ShaderDeviceAdapterInternal | null;
};
export type PerShaderMaterialLayoutCacheEntry = {
  readonly source: string;
  readonly paramSchema: readonly ParamSchemaEntry[];
  readonly layout: { materialBgl: BindGroupLayout; pipelineLayout: PipelineLayout } | null;
};
export type PreparedMaterialPipelineLayoutCacheEntry = {
  readonly source: string;
  readonly bindings: import('@forgeax/engine-types').MaterialProgramBindingContract;
  readonly sceneInputKind: 'view' | 'depth' | 'view-depth' | 'post-process' | 'post-process-color';
  readonly usesMaterialGroup: boolean;
  readonly waterInfoFormat?: 'rgba16float' | 'rgba32float';
  meshLayout: PipelineLayout | undefined;
  clusterLayout: PipelineLayout | undefined;
};
export type RendererPipelineCacheState = {
  materialShaderPipelineCache: Map<string, RenderPipeline>;
  /** Deterministic descriptor rejections (e.g. mesh layout lacks a vertex input), reported once. */
  rejectedMaterialPipelineKeys: Set<string>;
  materialShaderVariantResolutionCache: WeakMap<object, Map<string, string | undefined>>;
  group0MaterialLayout: { materialBgl: BindGroupLayout; pipelineLayout: PipelineLayout } | null;
  viewOnlyMaterialPipelineLayout: PipelineLayout | null;
  viewAndSceneDepthMaterialPipelineLayout: PipelineLayout | null;
  group0ResourceLayouts: Map<
    string,
    { materialBgl: BindGroupLayout; pipelineLayout: PipelineLayout }
  >;
  preparedMaterialPipelineLayoutCache: Map<string, PreparedMaterialPipelineLayoutCacheEntry>;
  perShaderMaterialLayoutCache: Map<
    string,
    FirstEntryMap<number | string, PerShaderMaterialLayoutCacheEntry>
  >;
};
/** Initial construction and recovery start from the same empty generation caches. */
export function createRendererPipelineCacheState(): RendererPipelineCacheState {
  return {
    materialShaderPipelineCache: new Map(),
    rejectedMaterialPipelineKeys: new Set(),
    materialShaderVariantResolutionCache: new WeakMap(),
    group0MaterialLayout: null,
    viewOnlyMaterialPipelineLayout: null,
    viewAndSceneDepthMaterialPipelineLayout: null,
    group0ResourceLayouts: new Map(),
    preparedMaterialPipelineLayoutCache: new Map(),
    perShaderMaterialLayoutCache: new Map(),
  };
}

export type RendererCandidateState = {
  gpuPassTimingSession?: GpuPassTimingSession | undefined;
  gpuPassTimingUnavailable?: GpuPassTimingObservation | undefined;
  readonly device: RhiDevice;
  readonly context: RhiCanvasContext;
  readonly scope: DeviceScope;
  readonly gpuStore: GpuResidencyCache;
  readonly dynamicTextureStore: DynamicTextureStore;
  readonly shaderState: RendererShaderState;
  readonly pipelineCacheState: RendererPipelineCacheState;
  readonly materialShaderUvSetCounts: Map<string, number>;
  pipelineState: PipelineState | null;
  emptyPostProcessBgl: BindGroupLayout | null;
  growMeshSsbo:
    | ((neededMeshSlots: number, neededMaterialSlots: number) => MeshSsboGrowResult)
    | undefined;
  meshSsboState: MeshSsboState | undefined;
};
type RendererGenerationBindings = {
  readonly gpuPassTimingSession?: GpuPassTimingSession | undefined;
  readonly gpuPassTimingUnavailable?: GpuPassTimingObservation | undefined;
  readonly gpuStore: GpuResidencyCache;
  readonly dynamicTextureStore: DynamicTextureStore;
  readonly shaderState: RendererShaderState;
  readonly pipelineCacheState: RendererPipelineCacheState;
  readonly materialShaderUvSetCounts: Map<string, number>;
  readonly emptyPostProcessBgl: BindGroupLayout | null;
  readonly growMeshSsbo:
    | ((neededMeshSlots: number, neededMaterialSlots: number) => MeshSsboGrowResult)
    | undefined;
  readonly meshSsboState: MeshSsboState | undefined;
};
export type RendererGeneration = GenerationAggregate<
  RhiDevice,
  RhiCanvasContext,
  PipelineState,
  RendererGenerationBindings,
  undefined
>;

interface RendererRecoveryDependencies {
  readonly prepareGpuPassTimingState: (
    device: RhiDevice,
  ) => Pick<RendererGenerationBindings, 'gpuPassTimingSession' | 'gpuPassTimingUnavailable'>;
  readonly isDisposed: () => boolean;
  readonly internals: WebGPURendererInternals;
  readonly getActiveDeviceScope: () => DeviceScope;
  readonly getActiveShaderState: () => RendererShaderState;
  readonly getMaterialShaderUvSetCounts: () => Map<string, number>;
  readonly getCandidateBuildState: () => RendererCandidateState | undefined;
  readonly setCandidateBuildState: (state: RendererCandidateState | undefined) => void;
  readonly getShader: () => ShaderCatalog;
  readonly buildPipeline: (
    scope?: DeviceScope,
    device?: RhiDevice,
    residencyStore?: GpuResidencyCache,
  ) => Promise<PipelineState>;
  readonly renderSystem: RendererState;
  readonly createRecoveryFailureLocation: (
    phase: RecoveryPhase,
    cause: unknown,
    overrides?: Partial<Omit<RecoveryFailureLocation, 'phase' | 'cause'>>,
  ) => RecoveryFailureLocation;
  readonly publishAndRetireRendererGeneration: (
    candidate: RendererGeneration,
    candidatePostProcessResources: RecoveryPostProcessResources,
    recoveryRootBundle: RecoveryRootBundle,
    canvas: RhiCanvasTarget,
  ) => void;
}

export interface RendererRecovery {
  recoverOnce(
    deadline: RecoveryDeadline,
    deadlineExpired: (phase: RecoveryPhase) => boolean,
    setCandidateCleanup: (cleanup: () => void) => void,
    continuation: RecoveryContinuation,
    setRecoveryPhase: (phase: RecoveryPhase) => void,
    onRootsCommitted: (count: number) => void,
    onFailure: (failure: RecoveryFailureLocation) => void,
  ): Promise<Result<void, RecoverFailure>>;
}

export function createRendererRecovery(deps: RendererRecoveryDependencies): RendererRecovery {
  const {
    prepareGpuPassTimingState,
    isDisposed: isRendererDisposed,
    internals,
    getActiveDeviceScope,
    getActiveShaderState,
    getMaterialShaderUvSetCounts,
    getCandidateBuildState,
    setCandidateBuildState,
    getShader,
    buildPipeline,
    renderSystem,
    createRecoveryFailureLocation,
    publishAndRetireRendererGeneration,
  } = deps;
  async function recoverOnce(
    deadline: RecoveryDeadline,
    deadlineExpired: (phase: RecoveryPhase) => boolean,
    setCandidateCleanup: (cleanup: () => void) => void,
    continuation: RecoveryContinuation,
    setRecoveryPhase: (phase: RecoveryPhase) => void,
    onRootsCommitted: (count: number) => void,
    onFailure: (failure: RecoveryFailureLocation) => void,
  ): Promise<Result<void, RecoverFailure>> {
    if (isRendererDisposed() || internals.healthRegistry.getLastSnapshot().reason !== 'device-lost')
      return err(new RecoverError('recover-not-needed'));

    const recordFailure = (
      phase: RecoveryPhase,
      cause: unknown,
      overrides: Partial<Omit<RecoveryFailureLocation, 'phase' | 'cause'>> = {},
    ): void => onFailure(createRecoveryFailureLocation(phase, cause, overrides));

    let canvas = internals.canvas;
    const resolveCanvas = internals.options?.resolveRecoveryCanvas;
    if (resolveCanvas !== undefined) {
      setRecoveryPhase('quiesce');
      const controller = new AbortController();
      setCandidateCleanup(() => controller.abort());
      const resolved = await runRecoveryStep(
        async () => {
          try {
            return ok(await resolveCanvas(controller.signal));
          } catch (cause) {
            return err(structuredRendererCause(cause, 'Host recovery canvas'));
          }
        },
        'quiesce',
        deadline,
        Date.now,
        continuation,
      );
      if (resolved.kind !== 'value') {
        controller.abort();
        recordFailure('quiesce', resolved.error, {
          retryable: true,
          guidance: 'repair-owner',
          owner: 'renderer',
          resourceKind: 'surface',
        });
        return err(new RecoverError('recover-device-unavailable'));
      }
      if (isRendererDisposed()) {
        controller.abort();
        return err(new RecoverError('recover-not-needed'));
      }
      canvas = resolved.value;
    }

    const candidateGpuStore = new GpuResidencyCache(internals.options?.tasks, {
      textureMipSkip: internals.options?.textureMipSkip,
    });
    const candidateDynamicTextureStore = new DynamicTextureStore();
    const acquired = await acquireDeviceGeneration(
      internals.pack,
      canvas,
      deadline,
      continuation,
      setRecoveryPhase,
    );
    if (!acquired.ok) {
      const adapterFailed = acquired.error.stage === 'adapter';
      recordFailure(adapterFailed ? 'acquire-adapter' : 'acquire-device', acquired.error.error, {
        retryable: true,
        guidance: 'retry',
        owner: 'backend',
        resourceKind: 'surface',
      });
      return err(
        new RecoverError(
          adapterFailed ? 'recover-adapter-unavailable' : 'recover-device-unavailable',
        ),
      );
    }
    const { device, context } = acquired.value;
    setRecoveryPhase('rehydrate');
    if (deadlineExpired('rehydrate')) {
      const cause = new RecoverError('recover-device-unavailable');
      recordFailure('rehydrate', cause);
      return err(cause);
    }
    if (isRendererDisposed()) return err(new RecoverError('recover-not-needed'));

    const recoveryScope = DeviceScope.create(
      getActiveDeviceScope().generation + 1,
      getActiveDeviceScope().owner,
    );
    adoptBackendDevice(recoveryScope, device, internals.pack.disposeDevice);
    candidateGpuStore.bindDeviceScope(recoveryScope);
    const candidateState: RendererCandidateState = {
      device,
      context,
      scope: recoveryScope,
      gpuStore: candidateGpuStore,
      dynamicTextureStore: candidateDynamicTextureStore,
      shaderState: {
        device,
        shaderInstance: null,
        sharedShaderModuleAdapter: null,
        sharedImmediateShaderModuleAdapter: null,
      },
      pipelineCacheState: createRendererPipelineCacheState(),
      materialShaderUvSetCounts: new Map(getMaterialShaderUvSetCounts()),
      pipelineState: null,
      emptyPostProcessBgl: null,
      growMeshSsbo: undefined,
      meshSsboState: undefined,
    };
    setCandidateBuildState(candidateState);
    let candidatePostProcessResources: RecoveryPostProcessResources | undefined;
    let recoveryRootBundle: RecoveryRootBundle | undefined;
    let candidateReleased = false;
    const releaseCandidate = (): void => {
      if (candidateReleased) return;
      setRecoveryPhase('cleanup');
      candidateReleased = true;
      if (candidatePostProcessResources !== undefined) {
        renderSystem.discardRecoveryPostProcessResources(candidatePostProcessResources);
        candidatePostProcessResources = undefined;
      }
      const rootBundle = recoveryRootBundle;
      recoveryRootBundle = undefined;
      rootBundle?.discard();
      candidateState.pipelineState?.perPassResources.drainBloomResources?.();
      candidateGpuStore.destroyAll();
      candidateDynamicTextureStore.destroyAll();
      candidateState.gpuPassTimingSession?.dispose();
      recoveryScope.abandon();
      if (getCandidateBuildState() === candidateState) setCandidateBuildState(undefined);
    };
    const failCandidate = (
      phase: RecoveryPhase,
      cause: unknown,
      overrides?: Partial<Omit<RecoveryFailureLocation, 'phase' | 'cause'>>,
    ): Result<void, RecoverFailure> => {
      recordFailure(phase, cause, overrides);
      releaseCandidate();
      return err(new RecoverError('recover-device-unavailable'));
    };
    setCandidateCleanup(releaseCandidate);
    let candidatePublished = false;
    let candidateLost = false;
    attachDeviceLostFanout(device, internals.pack, {
      lostRegistry: internals.lostRegistry,
      errorRegistry: internals.errorRegistry,
      healthRegistry: internals.healthRegistry,
      generation: recoveryScope.generation,
      currentGeneration: () =>
        internals.lossObserver.current === null ? undefined : internals.generationState.current,
      onStaleLoss: () => internals.generationState.onStaleLoss?.(),
      onDeviceLost: (detail) => {
        if (candidatePublished) internals.lossObserver.current?.(detail);
        else candidateLost = true;
      },
    });

    candidateGpuStore.configureGpuDevice(device, internals.pack.createShaderModule, device.caps);
    const createShaderModule = internals.pack.createShaderModule;
    candidateGpuStore.configureIblDevice(
      device,
      createShaderModule === undefined
        ? undefined
        : (dev, descriptor) => createShaderModule(dev, descriptor),
    );
    candidateDynamicTextureStore.configureGpuDevice(adaptDynamicTextureDevice(device));
    const abortDisposedRecovery = (
      phase: RecoveryPhase,
    ): Result<void, RecoverFailure> | undefined => {
      if (!isRendererDisposed() && !candidateLost) return undefined;
      const disposed = isRendererDisposed();
      const cause = new RecoverError(
        disposed ? 'recover-not-needed' : 'recover-device-unavailable',
      );
      recordFailure(phase, cause, {
        retryable: !disposed,
        guidance: disposed ? 'rebuild-renderer' : 'retry',
        owner: disposed ? 'renderer' : 'backend',
        resourceKind: 'surface',
      });
      releaseCandidate();
      return err(cause);
    };
    const runValidStep = <T>(phase: RecoveryPhase, subject: string, work: () => Promise<T>) =>
      runRecoveryStep(
        async (attemptToken) => {
          const value = await work();
          if (attemptToken !== undefined && !attemptToken.isValid(phase, Date.now())) {
            return err(
              RhiError.runtimeFailure(
                `recovery ${subject} preparation belongs to the live attempt`,
                'discard the late candidate completion',
                {
                  error: {
                    code: 'recovery-attempt-invalid',
                    message: `late ${subject} completion`,
                  },
                },
              ),
            );
          }
          return ok(value);
        },
        phase,
        deadline,
        Date.now,
        continuation,
      );
    try {
      Object.assign(candidateState, prepareGpuPassTimingState(device));
      setRecoveryPhase('rehydrate');
      const preparation = await runValidStep('rehydrate', 'shader', () =>
        prepareMaterialShaders(device, getShader, candidateState.materialShaderUvSetCounts),
      );
      if (preparation.kind === 'timeout') return failCandidate('rehydrate', preparation.error);
      if (preparation.kind === 'error') throw preparation.error;
      const abortedAfterShaders = abortDisposedRecovery('rehydrate');
      if (abortedAfterShaders !== undefined) return abortedAfterShaders;
      const activeShaderCatalog = getActiveShaderState().shaderInstance;
      if (activeShaderCatalog !== null) {
        const candidateShaderCatalog = getShader();
        const installed = new Set(candidateShaderCatalog.materialShaderIdentifiers());
        candidateShaderCatalog.installMaterialArtifactsFrom(
          activeShaderCatalog,
          [...activeShaderCatalog.materialShaderIdentifiers()].filter(
            (identifier) => !installed.has(identifier),
          ),
        );
      }
      setRecoveryPhase('compile-graph');
      const pipeline = await runValidStep('compile-graph', 'pipeline', () =>
        buildPipeline(recoveryScope, device, candidateGpuStore),
      );
      if (pipeline.kind === 'timeout') return failCandidate('compile-graph', pipeline.error);
      if (pipeline.kind === 'error') throw pipeline.error;
      candidateState.pipelineState = pipeline.value;
      const abortedAfterPipeline = abortDisposedRecovery('compile-graph');
      if (abortedAfterPipeline !== undefined) return abortedAfterPipeline;
      const postProcessResources = renderSystem.prepareRecoveryPostProcessResources(device);
      if (!postProcessResources.ok) throw postProcessResources.error;
      candidatePostProcessResources = postProcessResources.value;
      const abortedAfterPostProcess = abortDisposedRecovery('compile-graph');
      if (abortedAfterPostProcess !== undefined) return abortedAfterPostProcess;
    } catch (cause) {
      recordFailure('compile-graph', cause);
      if (cause instanceof RhiError) internals.errorRegistry.fire(cause);
      releaseCandidate();
      return (
        abortDisposedRecovery('compile-graph') ??
        err(new RecoverError('recover-device-unavailable'))
      );
    }
    const candidatePipelineState = candidateState.pipelineState;
    if (candidatePipelineState === null || candidatePostProcessResources === undefined)
      return failCandidate('compile-graph', new RecoverError('recover-device-unavailable'));
    const candidateInternals = Object.create(internals) as WebGPURendererInternals &
      RenderSystemInternals;
    Object.defineProperties(candidateInternals, {
      canvas: { value: canvas },
      device: { value: candidateState.device },
      context: { value: candidateState.context },
      deviceScope: { value: candidateState.scope },
      getPipelineState: { value: () => candidatePipelineState },
    });
    const configured = ensureContextConfigured(
      candidateInternals,
      candidatePipelineState,
      internals.errorRegistry,
    );
    if (!configured.ok)
      return failCandidate('compile-graph', configured.error, {
        owner: 'surface',
        resourceKind: 'surface',
      });
    const abortedAfterPrewarm = abortDisposedRecovery('compile-graph');
    if (abortedAfterPrewarm !== undefined) return abortedAfterPrewarm;
    const preparedRecoveryRoots = renderSystem.prepareRecoveryRoots({ scope: recoveryScope });
    recoveryRootBundle = preparedRecoveryRoots;
    const timingSession = candidateState.gpuPassTimingSession;
    const recoveryRoots = [
      ...preparedRecoveryRoots.roots,
      ...(timingSession === undefined
        ? []
        : [
            {
              kind: 'feature' as const,
              create: () => timingSession,
              cleanup: () => timingSession.dispose(),
            },
          ]),
    ];
    const recoveryRootCount = recoveryRoots.length;
    const candidateGeneration = await runRecoveryStep<RendererGeneration, RhiError>(
      async (attemptToken) => {
        const value = await buildGenerationAggregate<RendererGeneration>({
          scope: recoveryScope,
          device,
          context,
          pipeline: candidatePipelineState,
          producerBindings: {
            gpuPassTimingSession: candidateState.gpuPassTimingSession,
            gpuPassTimingUnavailable: candidateState.gpuPassTimingUnavailable,
            gpuStore: candidateGpuStore,
            dynamicTextureStore: candidateDynamicTextureStore,
            shaderState: candidateState.shaderState,
            pipelineCacheState: candidateState.pipelineCacheState,
            materialShaderUvSetCounts: candidateState.materialShaderUvSetCounts,
            emptyPostProcessBgl: candidateState.emptyPostProcessBgl,
            growMeshSsbo: candidateState.growMeshSsbo,
            meshSsboState: candidateState.meshSsboState,
          },
          roots: recoveryRoots,
        });
        if (attemptToken !== undefined && !attemptToken.isValid('compile-graph', Date.now())) {
          if (value.ok) value.value.scope.abandon();
          return err(
            RhiError.runtimeFailure(
              'recovery generation aggregate belongs to the live attempt',
              'discard the late generation aggregate',
            ),
          );
        }
        return value.ok
          ? value
          : err(
              RhiError.runtimeFailure(
                'recovery generation aggregate commits every candidate root',
                `discard the candidate after ${value.error.resourceKind} assembly failed`,
                {
                  error: {
                    code: value.error.code,
                    message: `candidate generation failed at ${value.error.resourceKind}`,
                  },
                },
              ),
            );
      },
      'compile-graph',
      deadline,
      Date.now,
      continuation,
    );
    if (candidateGeneration.kind !== 'value')
      return failCandidate(
        'compile-graph',
        candidateGeneration.error,
        candidateGeneration.kind === 'error' ? { owner: 'renderer', resourceKind: 'pipeline' } : {},
      );
    const abortedAfterGeneration = abortDisposedRecovery('compile-graph');
    if (abortedAfterGeneration !== undefined) return abortedAfterGeneration;
    const deviceProbe = await runRecoveryStep(
      () => probeCandidateDeviceExecution(candidateGeneration.value.device),
      'compile-graph',
      deadline,
      Date.now,
      continuation,
    );
    if (deviceProbe.kind !== 'value')
      return failCandidate('compile-graph', deviceProbe.error, {
        retryable: true,
        guidance: 'retry',
        owner: 'backend',
        resourceKind: 'texture',
      });
    setRecoveryPhase('publish');
    try {
      publishAndRetireRendererGeneration(
        candidateGeneration.value,
        candidatePostProcessResources,
        preparedRecoveryRoots,
        canvas,
      );
    } catch (cause) {
      if (cause instanceof RhiError) internals.errorRegistry.fire(cause);
      return failCandidate('publish', cause, { guidance: 'rebuild-renderer' });
    }
    candidatePostProcessResources = undefined;
    recoveryRootBundle = undefined;
    candidatePublished = true;
    candidateReleased = true;
    onRootsCommitted(recoveryRootCount);
    setCandidateBuildState(undefined);
    internals.healthRegistry.fire({ reason: 'alive', recoverable: false });
    return ok(undefined);
  }
  return { recoverOnce };
}
