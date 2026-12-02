import { mat4, vec3 } from '@forgeax/engine-math';
import type {
  BindGroup,
  BindGroupLayout,
  Buffer,
  RenderPipeline,
  Sampler,
  Texture,
  TextureFormat,
  TextureView,
} from '@forgeax/engine-rhi';
import { RhiError } from '@forgeax/engine-rhi';
import {
  type AssetHandle,
  shaderSourceForDescriptor,
  textureFormatBlock,
} from '@forgeax/engine-types';
import { bgSamp, bgView } from '../assembly/bgl-helpers';
import { buildCubeCameraFaceViews } from '../capture/cube-views';
import { createPrefilterUniformsBuffer, writeAllPrefilterUniforms } from '../device/gpu-residency';
import type { SelectedEnvironmentFrame } from '../environment/frame';
import { type AtmosphereLease, retainAtmosphere } from '../environment/storage';
import { ReflectionProbeBindingProjection } from '../gpu-driven/material-bindings';
import { samplerDescriptor } from '../gpu-resource';
import {
  GPU_TEXTURE_USAGE_COPY_SRC,
  GPU_TEXTURE_USAGE_RENDER_ATTACHMENT_AND_TEXTURE_BINDING,
} from '../gpu-texture-usage';
import { GPU_BUFFER_USAGE_COPY_DST, GPU_BUFFER_USAGE_UNIFORM } from '../gpu-usage';
import {
  createIblPipelines,
  getOrCreateIblCache,
  iblPrefilterGroup0Entries,
} from '../ibl/IblPipelineCache';
import {
  createPmremAtlas,
  PMREM_FACES_PER_STEP,
  type PmremAtlas,
  pmremExtent,
  pmremLevelCount,
} from '../ibl/pmrem';
import {
  SKYLIGHT_UNIFORM_BYTES,
  type SkylightBindGroupResources,
  skylightGroundLane,
} from '../ibl/skylight-bind-group';
import type {
  ReflectionFallbackReadbackReceipt,
  ReflectionFallbackReceipt,
  ReflectionProbeInspection,
  ReflectionProbeSelectionInspection,
} from '../inspection-types';
import type { RenderResourceScope } from '../publication/resource-scope';
import { getOpaqueResourceIdentity } from '../record/frame-snapshot';
import type { ReflectionProbeRecordState, RenderSystemInternals } from '../record/render-context';
import type { ReflectionProbeGraphWork } from '../record/typed-frame-graph';
import { REFLECTION_PROBE_VIEW_SLOT_BASE, VIEW_UNIFORM_SLOT_STRIDE } from '../record/view-ubo';
import type { CameraSnapshot } from '../render-contract';
import type { SkyboxSnapshot, SkylightSnapshot } from '../render-system-extract';
import { recordContext } from '../world/view-record-context';
import { createProbeBackgroundResources, type ProbeBackgroundResources } from './background';
import {
  advanceProbeFilter,
  commitProbeFilterStep,
  createProbeFilterState,
  type ProbeFilterState,
} from './filter';
import { buildReflectionProbeTable } from './gpu-table';
import { inspectReflectionFallback, type ReflectionFallbackFailureInput } from './inspection';
import {
  type PmremArrayLayer,
  type PmremArrayLease,
  type PmremArrayMigration,
  PmremArrayPool,
} from './pmrem-array';
import {
  admitReflectionProbe,
  DEFAULT_REFLECTION_PROBE_LIMITS,
  deriveReflectionFallbackProjection,
  type ReflectionFallbackInputInvalid,
  type ReflectionFallbackProjection,
  type ReflectionProbeFact,
  type ReflectionProbeSelectionResult,
  reflectionFallbackCoverage,
  reflectionFallbackProjectionSignature,
  reflectionFallbackSourceKey,
  resolveReflectionFallbackSource,
} from './projection';

type FallbackReceiptFields = Omit<ReflectionFallbackProjection, 'linearHdr'>;
interface FallbackStagingFrame {
  readonly skylight: { readonly entityHandle: number; readonly equirectHandle: number } | undefined;
  readonly skylightSignature: string;
  readonly environmentSignature: string;
}
interface StagedFallbackEvidence {
  readonly ok: true;
  readonly projection: ReflectionFallbackProjection;
  readonly signature: string;
  readonly receiptFields: FallbackReceiptFields;
  readonly selectionKind: ReflectionProbeSelectionResult['kind'];
  readonly entityKey: number;
  readonly normalizedDistance: number;
  readonly probeKey: string | undefined;
  readonly skylightSignature: string;
  readonly skylightEntity: number;
  readonly skylightEquirect: number;
  readonly environmentSignature: string;
  readonly activeGeneration: number;
  readonly boxProjection: boolean;
  readonly intensity: number;
}
interface FallbackOutput {
  readonly format: TextureFormat;
  readonly size: { readonly width: number; readonly height: number };
  readonly frameId: number;
  readonly graphGeneration: number;
  readonly textureIdentity: number;
  readonly readback?: Promise<{
    readonly linearHdr: readonly [number, number, number, number];
    readonly hash: string;
    readonly graphGeneration: number;
    readonly textureIdentity: number;
  }>;
}

function fallbackReceiptFields(projection: ReflectionFallbackProjection): FallbackReceiptFields {
  const { linearHdr: _referencePixel, ...fields } = projection;
  return Object.freeze(fields);
}

function sameNumbers(a: readonly number[] | undefined, b: readonly number[] | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function minKey(keys: Iterable<string>): string | undefined {
  let best: string | undefined;
  for (const key of keys) if (best === undefined || key < best) best = key;
  return best;
}

function probeUniformData(fact: ReflectionProbeFact, diffuse: readonly number[]): Float32Array {
  return new Float32Array([
    -(Math.max(0, fact.intensity) + PROBE_INTENSITY_SENTINEL_OFFSET),
    ...fact.center,
    ...fact.halfExtents,
    fact.boxProjection === true ? 1 : 0,
    ...diffuse,
  ]);
}

function sameFallbackInputs(
  staged: StagedFallbackEvidence,
  selection: ReflectionProbeSelectionResult,
  resource: ProbeGpuResource | undefined,
  frame: FallbackStagingFrame,
): boolean {
  if (selection.kind !== staged.selectionKind) return false;
  if (
    selection.kind === 'probe' &&
    (selection.entityKey !== staged.entityKey ||
      selection.normalizedDistance !== staged.normalizedDistance)
  )
    return false;
  if (!sameNumbers(staged.projection.extent, resource?.fact.halfExtents)) return false;
  if (staged.projection.source === 'probe') {
    return (
      resource !== undefined &&
      resource.filter.activeGeneration === staged.activeGeneration &&
      (resource.fact.boxProjection === true) === staged.boxProjection &&
      resource.fact.intensity === staged.intensity
    );
  }
  if (staged.projection.source === 'skylight') {
    return (
      frame.skylight !== undefined &&
      frame.skylight.entityHandle === staged.skylightEntity &&
      frame.skylight.equirectHandle === staged.skylightEquirect &&
      frame.environmentSignature === staged.environmentSignature
    );
  }
  return true;
}

function fallbackSourceKey(
  source: ReflectionFallbackProjection['source'],
  selection: ReflectionProbeSelectionResult,
  resource: ProbeGpuResource | undefined,
  frame: FallbackStagingFrame,
): string {
  const probeSuffix =
    source === 'probe' && resource !== undefined
      ? `@${resource.filter.activeGeneration}:${resource.fact.boxProjection === true}:${resource.fact.intensity}`
      : '';
  const envSuffix = source === 'skylight' ? `:environment:${frame.environmentSignature}` : '';
  return (
    reflectionFallbackSourceKey(source, selection, frame.skylight) +
    probeSuffix +
    frame.skylightSignature +
    envSuffix
  );
}

function stageFallbackEvidence(
  previous: StagedFallbackEvidence | undefined,
  renderableKey: string,
  selection: ReflectionProbeSelectionResult,
  accepted: ReadonlyMap<string, ProbeGpuResource>,
  frame: FallbackStagingFrame,
): StagedFallbackEvidence | { readonly ok: false; readonly error: ReflectionFallbackInputInvalid } {
  const isProbe = selection.kind === 'probe';
  const probeKey = !isProbe
    ? undefined
    : previous?.probeKey !== undefined && previous.entityKey === selection.entityKey
      ? previous.probeKey
      : `${selection.entityKey}`;
  const resource = probeKey === undefined ? undefined : accepted.get(probeKey);
  const source = resolveReflectionFallbackSource(
    selection,
    resource?.pmrem.active !== undefined &&
      sameNumbers(resource.activeFact?.center, resource.fact.center),
    frame.skylight !== undefined,
  );
  if (
    previous !== undefined &&
    previous.projection.source === source &&
    previous.skylightSignature === frame.skylightSignature &&
    sameFallbackInputs(previous, selection, resource, frame)
  )
    return previous;
  const projection = deriveReflectionFallbackProjection({
    renderableKey,
    sourceKey: fallbackSourceKey(source, selection, resource, frame),
    source,
    coverage: reflectionFallbackCoverage(source, resource?.fact, selection),
    ...(resource === undefined ? {} : { extent: resource.fact.halfExtents }),
    linearHdr: [0, 0, 0, 0] as const,
    brdfSignature: 'standard-pbr-ibl-v1',
  });
  if (!projection.ok) return projection;
  return {
    ok: true,
    projection: projection.value,
    signature: reflectionFallbackProjectionSignature(projection.value),
    receiptFields: fallbackReceiptFields(projection.value),
    selectionKind: selection.kind,
    entityKey: isProbe ? selection.entityKey : 0,
    normalizedDistance: isProbe ? selection.normalizedDistance : 0,
    probeKey,
    skylightSignature: frame.skylightSignature,
    skylightEntity: frame.skylight?.entityHandle ?? 0,
    skylightEquirect: frame.skylight?.equirectHandle ?? 0,
    environmentSignature: frame.environmentSignature,
    activeGeneration: resource?.filter.activeGeneration ?? 0,
    boxProjection: resource?.fact.boxProjection === true,
    intensity: resource?.fact.intensity ?? 0,
  };
}

type ProbeCubeSet = {
  readonly texture: Texture;
  readonly cubeView: TextureView;
  readonly faceViews: readonly TextureView[];
  readonly depthTexture: Texture;
  readonly depthView: TextureView;
  readonly size: number;
};

type ProbePmremState =
  | {
      readonly kind: 'array';
      active: PmremArrayLease | undefined;
      candidate: PmremArrayLease | undefined;
    }
  | {
      readonly kind: 'atlas';
      active: PmremAtlas | undefined;
      candidate: PmremAtlas;
      spare: PmremAtlas | undefined;
      readonly scratch: PmremAtlas;
    };

type ProbeGpuResource = {
  fact: ReflectionProbeFact;
  captureFact: ReflectionProbeFact;
  diffusePayload: readonly number[];
  captureSceneRevision: string;
  captureStartedFrame: number;
  atmosphere: AtmosphereLease | undefined;
  lastCompletedFrame: number;
  activeFact?: ReflectionProbeFact;
  index: number;
  filter: ProbeFilterState;
  rawFaceCursor: number;
  readonly raw: ProbeCubeSet;
  readonly pmrem: ProbePmremState;
  readonly sampler: Sampler;
  readonly uniformBuffer: Buffer;
  filterGroup1: BindGroup | undefined;
  pending?: {
    readonly rawCaptureFace: number | undefined;
    readonly step: ReturnType<typeof advanceProbeFilter>;
  };
};

type ProbeSharedResources = {
  readonly background: ProbeBackgroundResources | undefined;
  readonly prefilterUniforms: Buffer;
  readonly sampler: Sampler;
  readonly filterPipeline: RenderPipeline;
  readonly prefilterGroup1Bgl: BindGroupLayout;
  readonly prefilterGroup0Bgl: BindGroupLayout;
};

type PendingFallback = {
  readonly ticket: number;
  readonly frameId: number;
  readonly deviceGeneration: number;
  readonly projection: ReflectionFallbackProjection;
  /** Prepared with this ticket's immutable projection; valid for this ticket's lifetime. */
  readonly signature: string;
  /** The projection's receipt fields, prepared once with the projection. */
  readonly receiptFields: FallbackReceiptFields;
  /** Derived evidence shares this ticket owner's retention and retirement. */
  readonly evidence?: StagedFallbackEvidence;
};

interface FallbackConsumer {
  latest: PendingFallback;
  /** Old submissions may publish within this uninterrupted source lifetime. */
  firstTicket: number;
  generation: number;
}

function nonNeutralFallbackSource(source: ReflectionFallbackProjection['source']): boolean {
  return source !== 'neutral';
}

const NEUTRAL_FRAME_PROJECTION: ReflectionFallbackProjection = Object.freeze({
  renderableKey: '__frame__',
  sourceKey: 'neutral',
  source: 'neutral',
  coverage: 0,
  linearHdr: Object.freeze([0, 0, 0, 0] as const),
  brdfSignature: 'standard-pbr-ibl-v1',
});

const NEUTRAL_FRAME_SIGNATURE = reflectionFallbackProjectionSignature(NEUTRAL_FRAME_PROJECTION);
const NEUTRAL_FRAME_RECEIPT_FIELDS = fallbackReceiptFields(NEUTRAL_FRAME_PROJECTION);

const REFLECTION_PROBE_PRODUCER_ID = 'forgeax::render::reflection-probe-record-owner';
// Probe uniforms share the existing Skylight ABI.  Offset the negative
// sentinel so a valid probe intensity of zero remains distinguishable from
// the ordinary Skylight payload's zero intensity.
const PROBE_INTENSITY_SENTINEL_OFFSET = 1;

/** Renderer-owned raw capture and incremental PMREM/LKG promotion owner. */
export class ReflectionProbeRecordOwner {
  private readonly materialBindings = new ReflectionProbeBindingProjection();
  private readonly resources = new Map<string, ProbeGpuResource>();
  private arrays: PmremArrayPool;
  private resourceDevice: RenderSystemInternals['device'];
  private readonly retiredCubes = new Map<
    ProbeCubeSet,
    { readonly device: RenderSystemInternals['device']; readonly bytes: number }
  >();
  private arrayUpdate: ProbeGpuResource | undefined;
  private lastResourceAdmission: 'ready' | 'waiting-for-retirement' = 'ready';
  private shared: ProbeSharedResources | undefined;
  private pipelineWarmup: Promise<void> | undefined;
  private pipelineWarmupFailure: string | undefined;
  private pipelineWarmupAttempts = 0;
  private lastFactCount = 0;
  private lastAcceptedCount = 0;
  private lastScheduledRawFaces = 0;
  private lastScheduledFilteredSteps = 0;
  private workCursor = 0;
  private currentFrame = 0;
  private lastSelection: ReflectionProbeSelectionInspection = { kind: 'skylight' };
  private outputFormat: TextureFormat;
  private fallbackFormatAvailable: boolean;
  private nextFallbackTicket = 0;
  // Submitted frames own their immutable candidates until completion. Keep
  // only the current projection here: preparing a source-identical frame
  // must not starve an earlier asynchronous readback of publication.
  private readonly fallbackConsumers = new Map<string, FallbackConsumer>();
  private fallbackReceipts = new Map<string, ReflectionFallbackReceipt>();
  private fallbackReadback: ReflectionFallbackReadbackReceipt | undefined;
  private fallbackReceiptKey: string | undefined;
  private fallbackFailure: ReflectionFallbackFailureInput | undefined;
  private fallbackReceipt: ReflectionFallbackReceipt;

  constructor(private readonly internals: RenderSystemInternals) {
    this.resourceDevice = internals.device;
    this.arrays = new PmremArrayPool(internals.device, (error) =>
      internals.errorRegistry.fire(error),
    );
    this.outputFormat = internals.device.caps.rgba16floatRenderable ? 'rgba16float' : 'rgba8unorm';
    this.fallbackFormatAvailable = internals.device.caps.rgba16floatRenderable === true;
    this.fallbackReceipt = this.createFallbackReceipt(
      this.fallbackFormatAvailable ? 'neutral' : 'unavailable',
    );
  }

  inspect(): ReflectionProbeInspection {
    let rawFacesCaptured = 0;
    let filteredStepsCompleted = 0;
    const filteredMipLevels = new Set<number>();
    let activeCount = 0;
    for (const resource of this.resources.values()) {
      rawFacesCaptured += resource.rawFaceCursor;
      filteredStepsCompleted += resource.filter.cursor;
      const completedMipCount = Math.min(
        Math.floor(resource.filter.cursor / resource.filter.faceCount),
      );
      for (let mip = 0; mip < completedMipCount; mip += 1) filteredMipLevels.add(mip);
      if (resource.pmrem.active !== undefined) activeCount += 1;
    }
    return {
      updates: [...this.resources.values()].map((resource) => ({
        entityKey: resource.fact.entityKey,
        intent: resource.fact.updateIntent ?? 'once',
        activeGeneration: resource.filter.activeGeneration,
        requestedRevision: resource.fact.revision,
        capturedRevision: resource.captureFact.revision,
        pending: resource.filter.cursor < resource.filter.faceCount * resource.filter.mipCount,
        captureStartedFrame: resource.captureStartedFrame,
        lastCompletedFrame: resource.lastCompletedFrame,
        latencyFrames:
          resource.lastCompletedFrame < resource.captureStartedFrame
            ? undefined
            : resource.lastCompletedFrame - resource.captureStartedFrame,
      })),
      workBudgetPerFrame: 1,
      selection: this.lastSelection,
      factCount: this.lastFactCount,
      acceptedCount: this.lastAcceptedCount,
      activeCount,
      rawFacesCaptured,
      filteredStepsCompleted,
      filteredMipLevels: [...filteredMipLevels].sort((a, b) => a - b),
      scheduledRawFaces: this.lastScheduledRawFaces,
      scheduledFilteredSteps: this.lastScheduledFilteredSteps,
      pipelineReady: this.shared !== undefined,
      pipelineWarmupAttempts: this.pipelineWarmupAttempts,
      ...(this.pipelineWarmupFailure === undefined
        ? {}
        : { pipelineWarmupFailure: this.pipelineWarmupFailure }),
      pmremArrays: this.arrays.inspect(),
      rawCaptureBytes: this.rawBytes(),
      lastResourceAdmission: this.lastResourceAdmission,
      reflectionFallback: this.fallbackReceipt,
      reflectionFallbacks: [...this.fallbackReceipts.values()],
      reflectionFallbackInspection: inspectReflectionFallback(
        this.fallbackReceipt,
        this.fallbackFailure,
      ),
      ...(this.fallbackReadback === undefined
        ? {}
        : { reflectionFallbackReadback: this.fallbackReadback }),
    };
  }

  /** Only accepted physical bindings participate; filter preparation is not a publication. */
  materialBindingCurrent(index: number, expected: SkylightBindGroupResources): boolean {
    for (const resource of this.resources.values())
      if (resource.index === index)
        return (
          this.acceptedAtlas(resource)?.view === expected.prefilterView &&
          resource.sampler === expected.prefilterSampler &&
          resource.uniformBuffer === expected.intensityBuffer
        );
    return false;
  }

  private fallbackReceiptBase() {
    return {
      rendererId: recordContext(this.internals).deviceScope.owner,
      producerId: REFLECTION_PROBE_PRODUCER_ID,
      ...(this.internals.ssrIdentity === undefined ? {} : { identity: this.internals.ssrIdentity }),
      candidateVisible: false as const,
    };
  }

  private createFallbackReceipt(
    state: ReflectionFallbackReceipt['state'],
  ): ReflectionFallbackReceipt {
    return Object.freeze({
      ...this.fallbackReceiptBase(),
      source: 'neutral',
      sourceKey: 'neutral',
      sourceGeneration: 0,
      projectionGeneration: 0,
      deviceGeneration: recordContext(this.internals).deviceScope.generation,
      state,
      coverage: 0,
      extent: [1, 1, 1] as const,
      brdfSignature: 'standard-pbr-ibl-v1',
    });
  }

  private refreshFallbackReceipt(): void {
    const preferred =
      this.fallbackReceiptKey === undefined
        ? undefined
        : this.fallbackReceipts.get(this.fallbackReceiptKey);
    if (preferred !== undefined) {
      this.fallbackReceipt = preferred;
      return;
    }
    const replacementKey = minKey(this.fallbackReceipts.keys());
    if (replacementKey !== undefined) {
      this.fallbackReceiptKey = replacementKey;
      this.fallbackReceipt = this.fallbackReceipts.get(replacementKey) as ReflectionFallbackReceipt;
      return;
    }
    this.fallbackReceiptKey = undefined;
    this.fallbackReceipt = this.createFallbackReceipt(
      this.fallbackFormatAvailable ? 'neutral' : 'unavailable',
    );
  }

  private recordFallbackFailure(failure: ReflectionFallbackFailureInput): void {
    this.fallbackFailure = Object.freeze({
      ...failure,
      ...(failure.detail === undefined ? {} : { detail: Object.freeze({ ...failure.detail }) }),
    });
  }

  private clearFallbackFailure(): void {
    this.fallbackFailure = undefined;
  }

  private refreshFallbackCapabilities(): void {
    const available = this.internals.device.caps.rgba16floatRenderable === true;
    const previous = this.fallbackFormatAvailable;
    // resetForRecover() disposes device-bound probe resources before the
    // replacement device is observed. Update the ordinary IBL format only
    // when no old resource can still reference the previous device.
    if (
      this.resources.size === 0 &&
      this.shared === undefined &&
      this.pipelineWarmup === undefined
    ) {
      this.outputFormat = available ? 'rgba16float' : 'rgba8unorm';
    }
    this.fallbackFormatAvailable = available;
    if (!available) {
      this.retireFallbackState();
      this.recordFallbackFailure({
        stage: 'prepare',
        code: 'reflection-fallback-format-unavailable',
        expected: 'rgba16float render attachment capability on the current device generation',
        detail: { deviceGeneration: recordContext(this.internals).deviceScope.generation },
      });
    } else if (!previous) {
      this.clearFallbackFailure();
      this.refreshFallbackReceipt();
    }
  }

  private retireFallbackState(): void {
    this.fallbackConsumers.clear();
    this.fallbackReceipts.clear();
    this.fallbackReadback = undefined;
    this.fallbackReceiptKey = undefined;
    this.refreshFallbackReceipt();
  }

  private ensurePipelineWarmup(): void {
    if (this.resourceDevice !== this.internals.device) this.dispose();
    if (this.shared !== undefined || this.pipelineWarmup !== undefined) return;
    const factory = this.internals.shaderModuleFactory;
    if (factory === undefined) return;
    const attempt = this.pipelineWarmupAttempts + 1;
    this.pipelineWarmupAttempts = attempt;
    const device = this.internals.device;
    const warmup = createIblPipelines(
      recordContext(this.internals).deviceScope,
      this.internals.device,
      (device, descriptor) => {
        const label = `${descriptor.label ?? 'ibl'}-reflection-probe-${attempt}`;
        const labeled = shaderSourceForDescriptor(descriptor)?.descriptor(label) ?? {
          code: descriptor.code,
          label,
        };
        return this.internals.createShaderModule === undefined
          ? Promise.resolve(factory.createShaderModule(labeled))
          : this.internals.createShaderModule(device, labeled);
      },
      this.outputFormat,
    )
      .then(async (result) => {
        if (this.pipelineWarmup !== warmup) return;
        if (!result.ok) {
          this.pipelineWarmupFailure = `${result.error.code}: ${result.error.hint}`;
          console.warn('[forgeax] ReflectionProbe IBL warmup retry', this.pipelineWarmupFailure);
          this.pipelineWarmup = undefined;
          return;
        }
        const background = await createProbeBackgroundResources(this.internals, this.outputFormat);
        if (this.pipelineWarmup !== warmup) {
          if (background !== undefined) device.destroyBuffer(background.uniform);
          return;
        }
        this.shared = this.createSharedResources(result.value.prefilterPipeline, background);
        if (this.shared === undefined) {
          this.pipelineWarmupFailure = 'renderer-owned IBL resources could not be allocated';
          console.warn('[forgeax] ReflectionProbe IBL resource allocation retry');
          this.pipelineWarmup = undefined;
        }
      })
      .catch((cause: unknown) => {
        if (this.pipelineWarmup !== warmup) return;
        this.pipelineWarmupFailure = cause instanceof Error ? cause.message : String(cause);
        this.pipelineWarmup = undefined;
        this.internals.errorRegistry.fire(
          cause instanceof RhiError
            ? cause
            : new RhiError({
                code: 'shader-compile-failed',
                expected: 'complete reflection probe background and IBL pipelines',
                hint: `inspect the shader manifest and device error: ${this.pipelineWarmupFailure}`,
              }),
        );
      });
    this.pipelineWarmup = warmup;
  }

  /** The current producer receipt, without building the diagnostic resource census. */
  pipelineFallbackReceipt(): ReflectionFallbackReceipt {
    return this.fallbackReceipt;
  }

  private admitOrderedProbes<T>(
    facts: readonly ReflectionProbeFact[],
    resolve: (key: string, fact: ReflectionProbeFact, index: number) => T | undefined,
  ): Map<string, T> {
    let acceptedCount = 0;
    let acceptedBytes = 0;
    const accepted = new Map<string, T>();
    for (const fact of facts.slice().sort((a, b) => a.entityKey - b.entityKey)) {
      const admission = admitReflectionProbe(
        fact,
        { acceptedCount, acceptedBytes },
        DEFAULT_REFLECTION_PROBE_LIMITS,
      );
      if (!admission.ok) continue;
      const key = `${fact.entityKey}`;
      const value = resolve(key, fact, acceptedCount);
      if (value === undefined) continue;
      acceptedCount += 1;
      acceptedBytes = admission.acceptedBytes;
      accepted.set(key, value);
    }
    return accepted;
  }

  /** Read the same fallback source demand without advancing capture/filter work or tickets. */
  pipelineFallbackDemand(
    facts: readonly ReflectionProbeFact[],
    selections: ReadonlyMap<string, ReflectionProbeSelectionResult>,
    skylight: SkylightSnapshot | undefined,
  ): boolean {
    if (
      this.resourceDevice !== this.internals.device ||
      !this.internals.device.caps.rgba16floatRenderable
    )
      return false;
    if (facts.length === 0 && skylight === undefined) return false;
    const accepted = this.admitOrderedProbes(facts, (key, fact) => {
      const resource = this.resources.get(key);
      return resource === undefined
        ? undefined
        : {
            fact,
            ready:
              resource.pmrem.active !== undefined &&
              resource.activeFact?.center.every((v, i) => v === fact.center[i]) === true,
          };
    });
    for (const selection of selections.values()) {
      const probe = selection.kind === 'probe' ? accepted.get(`${selection.entityKey}`) : undefined;
      if (
        nonNeutralFallbackSource(
          resolveReflectionFallbackSource(selection, probe?.ready === true, skylight !== undefined),
        )
      )
        return true;
    }
    return false;
  }

  private prepareProbeFiltering(
    resource: ProbeGpuResource,
    candidates: readonly ProbeGpuResource[],
    step: ReflectionProbeGraphWork['step'],
  ) {
    if (this.shared === undefined) return undefined;
    if (resource.pmrem.kind === 'array') {
      if (this.arrayUpdate !== undefined && this.arrayUpdate !== resource) return undefined;
      const count = candidates.filter(
        (candidate) => candidate.raw.size === resource.raw.size,
      ).length;
      const lease = this.arrays.acquire(
        `${resource.fact.entityKey}:${resource.filter.activeGeneration + 1}`,
        resource.raw.size,
        this.outputFormat,
        count + 1,
        DEFAULT_REFLECTION_PROBE_LIMITS.maxBytes - this.rawBytes(),
      );
      if (lease === undefined) return undefined;
      resource.pmrem.candidate = lease;
      if (!this.arrays.canWrite(lease)) return undefined;
      this.arrayUpdate = resource;
    }
    const candidate = this.candidateAtlas(resource);
    const array =
      resource.pmrem.kind === 'array' && resource.pmrem.candidate !== undefined
        ? this.arrays.snapshot(resource.pmrem.candidate)
        : undefined;
    const scratch = this.filterScratch(resource);
    if (candidate === undefined || scratch === undefined) return undefined;
    if (resource.filterGroup1 === undefined) {
      const group = this.internals.device.createBindGroup({
        label: `reflection-probe-${resource.index}-filter-input`,
        layout: this.shared.prefilterGroup1Bgl,
        entries: [
          bgView(0, resource.raw.cubeView),
          bgSamp(1, this.shared.sampler),
          bgView(2, scratch.view),
        ],
      });
      if (!group.ok) {
        this.internals.errorRegistry.fire(group.error);
        return undefined;
      }
      resource.filterGroup1 = group.value;
    }
    const filterGroup0: BindGroup[] = [];
    if (step !== undefined) {
      for (let face = step.faceIndex; face < step.faceIndex + PMREM_FACES_PER_STEP; face++) {
        const group = this.internals.device.createBindGroup({
          label: `reflection-probe-${resource.index}-pmrem-${step.mipLevel}-${face}`,
          layout: this.shared.prefilterGroup0Bgl,
          entries: iblPrefilterGroup0Entries(this.shared.prefilterUniforms, step.mipLevel, face),
        });
        if (!group.ok) {
          this.internals.errorRegistry.fire(group.error);
          break;
        }
        filterGroup0.push(group.value);
      }
      if (filterGroup0.length !== PMREM_FACES_PER_STEP) return undefined;
    }
    return { candidate, array, scratch, filterGroup0, filterGroup1: resource.filterGroup1 };
  }

  prepare(
    facts: readonly ReflectionProbeFact[],
    selections: ReadonlyMap<string, ReflectionProbeSelectionResult>,
    displayCamera: CameraSnapshot | undefined,
    frameId = this.nextFallbackTicket + 1,
    skylight: SkylightSnapshot | undefined = undefined,
    sceneRevision = '',
    skybox?: SkyboxSnapshot,
    environment?: SelectedEnvironmentFrame,
    resourceWorld?: RenderResourceScope,
  ): ReflectionProbeRecordState {
    if (this.resourceDevice !== this.internals.device) this.dispose();
    this.currentFrame = frameId;
    this.refreshFallbackCapabilities();
    this.lastFactCount = facts.length;
    this.lastScheduledRawFaces = 0;
    this.lastScheduledFilteredSteps = 0;
    // The fallback MRT has one representative readback, so choose a stable
    // non-neutral probe consumer when the scene contains one. Renderable map
    // order is not a source-selection contract: the first entry is commonly
    // an outside panel while the local probe consumer appears later.
    this.lastSelection = { kind: 'skylight' };
    for (const selection of selections.values()) {
      if (selection.kind === 'probe') {
        this.lastSelection = { kind: 'probe', entityKey: selection.entityKey };
        break;
      }
    }
    if (facts.length > 0) this.ensurePipelineWarmup();
    void this.pipelineWarmup;
    const accepted = this.admitOrderedProbes(facts, (key, fact, index) =>
      this.resourceFor(key, fact, index, sceneRevision, skylight, environment, resourceWorld),
    );
    this.lastAcceptedCount = accepted.size;
    const fallback = this.fallbackFormatAvailable
      ? this.stageFallbackProjections(
          facts,
          selections,
          accepted,
          frameId,
          skylight,
          environment,
          resourceWorld,
        )
      : { tickets: new Map<string, PendingFallback>(), hasNonNeutral: false };
    for (const [key, resource] of this.resources) {
      if (!accepted.has(key)) {
        this.destroyProbeResource(resource);
        this.resources.delete(key);
      }
    }
    const rows = [...accepted.values()]
      .map((resource, index) => {
        resource.index = index;
        const active = this.acceptedAtlas(resource);
        if (active === undefined) return undefined;
        const array =
          resource.pmrem.kind === 'array' && resource.pmrem.active !== undefined
            ? this.arrays.snapshot(resource.pmrem.active)
            : undefined;
        return {
          primitiveKey: `${resource.fact.entityKey}`,
          index: resource.index,
          entityKey: resource.fact.entityKey,
          center: resource.fact.center,
          halfExtents: resource.fact.halfExtents,
          intensity: resource.fact.intensity,
          generation: resource.filter.activeGeneration,
          filteredView: active.view,
          ...(array !== undefined
            ? {
                pmremArray: {
                  key: array.classKey,
                  view: array.arrayView,
                  layer: array.baseArrayLayer,
                  capacity: array.arrayLayerCount,
                  generation: array.generation,
                  size: array.size,
                  format: this.outputFormat,
                },
              }
            : {}),
          boxProjection: resource.fact.boxProjection === true,
          sampler: resource.sampler,
          uniformBuffer: resource.uniformBuffer,
        };
      })
      .filter((row): row is NonNullable<typeof row> => row !== undefined);
    const table = buildReflectionProbeTable(rows);
    const work: ReflectionProbeGraphWork[] = [];
    const environmentReady = [skylight?.equirectHandle, skybox?.equirectHandle].every(
      (handle) =>
        handle === undefined ||
        handle === 0 ||
        this.internals.gpuStore.getCubemapGpuView(
          handle as AssetHandle<'equirect'>,
          resourceWorld,
        ) !== undefined,
    );
    const candidates = [...accepted.values()];
    const captureTickets: Array<{
      resource: ProbeGpuResource;
      pending: NonNullable<ProbeGpuResource['pending']>;
    }> = [];
    const deviceGeneration = recordContext(this.internals).deviceScope.generation;
    for (let offset = 0; offset < candidates.length; offset++) {
      const candidateIndex = (this.workCursor + offset) % candidates.length;
      const resource = candidates[candidateIndex];
      if (resource === undefined) continue;
      if (resource.pending !== undefined) continue;
      const rawCaptureFace =
        resource.rawFaceCursor < resource.raw.faceViews.length ? resource.rawFaceCursor : undefined;
      const step =
        resource.rawFaceCursor >= resource.raw.faceViews.length
          ? advanceProbeFilter(resource.filter)
          : undefined;
      if (this.shared === undefined) continue;
      if (!environmentReady || (rawCaptureFace === undefined && step === undefined)) continue;
      const filtering = this.prepareProbeFiltering(resource, candidates, step);
      if (filtering === undefined) continue;
      const { candidate, array, scratch, filterGroup0, filterGroup1 } = filtering;
      resource.pending = { rawCaptureFace, step };
      captureTickets.push({ resource, pending: resource.pending });
      if (rawCaptureFace !== undefined) this.lastScheduledRawFaces += 1;
      if (step !== undefined) this.lastScheduledFilteredSteps += PMREM_FACES_PER_STEP;
      const face =
        rawCaptureFace === undefined
          ? undefined
          : buildCubeCameraFaceViews({
              position: resource.captureFact.center,
              near: 0.1,
              far: 100,
            })[rawCaptureFace];
      const faceCamera =
        face === undefined || displayCamera === undefined
          ? undefined
          : {
              ...displayCamera,
              clipping: { planes: [] },
              position: vec3.create(
                resource.captureFact.center[0] ?? 0,
                resource.captureFact.center[1] ?? 0,
                resource.captureFact.center[2] ?? 0,
              ),
              world: mat4.invert(mat4.create(), face.view),
              fov: Math.PI / 2,
              aspect: 1,
              near: face.near,
              far: face.far,
              projection: 'perspective' as const,
            };
      work.push({
        atmosphere: resource.atmosphere?.storage,
        captureGeneration: resource.captureStartedFrame,
        probeIndex: resource.index,
        rawTexture: resource.raw.texture,
        rawCubeView: resource.raw.cubeView,
        rawFaceViews: resource.raw.faceViews,
        rawDepthTexture: resource.raw.depthTexture,
        filteredTexture: candidate.texture,
        filteredView: candidate.view,
        ...(array !== undefined
          ? {
              filteredLayer: array.baseArrayLayer,
              filteredArrayLayers: array.arrayLayerCount,
              filteredGeneration: array.generation,
            }
          : {}),
        filterScratchTexture: scratch.texture,
        filterScratchView: scratch.view,
        outputFormat: this.outputFormat,
        sampler: resource.sampler,
        filterPipeline: this.shared.filterPipeline,
        ...(this.shared.background === undefined ? {} : { background: this.shared.background }),
        filterGroup0: step === undefined ? undefined : filterGroup0,
        filterGroup1,
        rawCaptureFace,
        rawDepthView: resource.raw.depthView,
        rawSize: resource.raw.size,
        ...(faceCamera === undefined ? {} : { faceCamera }),
        ...(rawCaptureFace === undefined
          ? {}
          : {
              viewBindGroupDynamicOffset:
                (REFLECTION_PROBE_VIEW_SLOT_BASE + resource.index) * VIEW_UNIFORM_SLOT_STRIDE,
            }),
        filteredSize: candidate.size,
        step,
      });
      this.workCursor = (candidateIndex + 1) % candidates.length;
      break;
    }
    this.arrays.prune();
    const migrations = this.arrays.takeMigrations();
    const fallbackHasNonNeutral = fallback.hasNonNeutral;
    return {
      table,
      selections,
      bindingClasses: this.materialBindings.project(selections, table),
      graph: { work, migrations },
      // A neutral projection is an exact zero and needs no MRT, pipeline
      // variant, or readback work. Demand is therefore derived from the
      // selected producer source rather than from the presence of a
      // renderable row; scenes without a probe or Skylight stay on the
      // ordinary single-target path.
      fallbackDemand: fallbackHasNonNeutral,
      fallbackHasNonNeutral,
      completeSubmission: (submitted, completed, fallbackOutput, fallbackRequested = true) =>
        this.completeSubmission(
          submitted,
          fallback.tickets,
          completed,
          fallbackOutput,
          fallbackRequested,
          captureTickets,
          deviceGeneration,
          frameId,
          migrations,
        ),
    };
  }

  private async completeSubmission(
    submitted: boolean,
    fallbackTickets: ReadonlyMap<string, PendingFallback>,
    completed?: Promise<unknown>,
    fallbackOutput?: FallbackOutput,
    fallbackRequested = true,
    captureTickets: readonly {
      resource: ProbeGpuResource;
      pending: NonNullable<ProbeGpuResource['pending']>;
    }[] = [],
    deviceGeneration = recordContext(this.internals).deviceScope.generation,
    submittedFrame = this.currentFrame,
    migrations: readonly PmremArrayMigration[] = [],
  ): Promise<void> {
    let completionFailure: ReflectionFallbackFailureInput | undefined;
    if (completed !== undefined) {
      try {
        await completed;
      } catch {
        submitted = false;
        completionFailure = {
          stage: 'completion',
          code: 'reflection-fallback-completion-failed',
          expected: 'the submitted frame completion promise to resolve',
        };
      }
    }
    if (fallbackRequested)
      await this.completeFallbackSubmission(
        submitted,
        fallbackTickets,
        fallbackOutput,
        completionFailure,
      );
    if (deviceGeneration !== recordContext(this.internals).deviceScope.generation) return;
    for (const migration of migrations) this.arrays.complete(migration, submitted);
    for (const { resource, pending } of captureTickets) {
      if (
        resource.pending !== pending ||
        this.resources.get(`${resource.fact.entityKey}`) !== resource
      )
        continue;
      delete resource.pending;
      if (!submitted || pending === undefined) continue;
      if (pending.rawCaptureFace !== undefined) {
        resource.rawFaceCursor = Math.min(
          resource.rawFaceCursor + 1,
          resource.raw.faceViews.length,
        );
        continue;
      }
      if (pending.step === undefined) continue;
      resource.filter = commitProbeFilterStep(resource.filter, true);
      if (resource.filter.cursor >= resource.filter.faceCount * resource.filter.mipCount) {
        const pmrem = resource.pmrem;
        if (pmrem.kind === 'array') {
          if (pmrem.active !== undefined) this.arrays.release(pmrem.active);
          pmrem.active = pmrem.candidate;
          pmrem.candidate = undefined;
          if (this.arrayUpdate === resource) this.arrayUpdate = undefined;
        } else {
          const previous = pmrem.active;
          pmrem.active = pmrem.candidate;
          pmrem.candidate = pmrem.spare ?? previous ?? pmrem.candidate;
          pmrem.spare = undefined;
        }
        resource.activeFact = resource.captureFact;
        resource.lastCompletedFrame = submittedFrame;
        resource.atmosphere?.release();
        resource.atmosphere = undefined;
      }
    }
  }

  private stageFallbackProjections(
    facts: readonly ReflectionProbeFact[],
    selections: ReadonlyMap<string, ReflectionProbeSelectionResult>,
    accepted: ReadonlyMap<string, ProbeGpuResource>,
    frameId: number,
    skylight: SkylightSnapshot | undefined,
    environment: SelectedEnvironmentFrame | undefined,
    resourceWorld?: RenderResourceScope,
  ) {
    const tickets = new Map<string, PendingFallback>();
    // With no environment source every renderable resolves to the same exact
    // zero. Stage that producer fact once instead of allocating one
    // projection, signature, ticket, and map row per visible object. This is
    // source-absence compression, not a static-scene shortcut: animated
    // transforms and visibility still run normally every frame.
    const stagedSelections: ReadonlyMap<string, ReflectionProbeSelectionResult> =
      facts.length === 0 && skylight === undefined
        ? new Map([['__frame__', { kind: 'skylight' as const }]])
        : selections;
    const skyView =
      stagedSelections.size === 0 || skylight === undefined || skylight.equirectHandle === 0
        ? undefined
        : this.internals.gpuStore.getCubemapIbl(skylight.equirectHandle, resourceWorld)
            ?.prefilterView;
    const skyContent = skyView === undefined ? 0 : getOpaqueResourceIdentity(skyView);
    const skylightSignature =
      stagedSelections.size === 0 || skylight === undefined
        ? ''
        : `:${JSON.stringify([skylight.equirectHandle, skylight.intensity, ...skylight.color, ...skylight.rotation, ...(skylight.ambientIrradiance ?? [0, 0, 0]), ...skylightGroundLane(skylight, true), skyContent])}`;
    const frame: FallbackStagingFrame = {
      skylight,
      skylightSignature,
      environmentSignature: environment?.environmentSignature ?? '',
    };
    let hasNonNeutral = false;
    for (const [renderableKey, selection] of stagedSelections) {
      const pending = this.stageFallbackProjection(
        renderableKey,
        selection,
        accepted,
        frameId,
        frame,
      );
      if (pending === undefined) continue;
      this.issueFallback(tickets, renderableKey, pending);
      if (pending.projection.source !== 'neutral') hasNonNeutral = true;
    }
    if (tickets.size === 0 && facts.length === 0) this.stageNeutralFallback(tickets, frameId);
    for (const key of this.fallbackConsumers.keys()) {
      if (tickets.has(key)) continue;
      this.fallbackConsumers.delete(key);
      this.fallbackReceipts.delete(key);
    }
    this.selectFallbackReceiptKey(tickets, skylight !== undefined);
    this.refreshFallbackReceipt();
    return { tickets, hasNonNeutral };
  }

  private issueFallback(
    tickets: Map<string, PendingFallback>,
    key: string,
    pending: PendingFallback,
  ): void {
    const consumer = this.fallbackConsumers.get(key);
    if (consumer === undefined) {
      this.fallbackConsumers.set(key, {
        latest: pending,
        firstTicket: pending.ticket,
        generation: 0,
      });
    } else {
      if (consumer.latest.signature !== pending.signature) {
        consumer.firstTicket = pending.ticket;
        if (this.fallbackReceipts.delete(key)) {
          this.fallbackReadback = undefined;
          if (this.fallbackReceiptKey === key) this.fallbackReceiptKey = undefined;
        }
      }
      consumer.latest = pending;
    }
    tickets.set(key, pending);
  }

  /** Empty consumers still receive the existing independent neutral frame ticket. */
  private stageNeutralFallback(tickets: Map<string, PendingFallback>, frameId: number): void {
    const pending: PendingFallback = {
      ticket: ++this.nextFallbackTicket,
      frameId,
      deviceGeneration: recordContext(this.internals).deviceScope.generation,
      projection: NEUTRAL_FRAME_PROJECTION,
      signature: NEUTRAL_FRAME_SIGNATURE,
      receiptFields: NEUTRAL_FRAME_RECEIPT_FIELDS,
    };
    this.issueFallback(tickets, '__frame__', pending);
  }

  /** One consumer's immutable evidence and independent frame ticket. */
  private stageFallbackProjection(
    renderableKey: string,
    selection: ReflectionProbeSelectionResult,
    accepted: ReadonlyMap<string, ProbeGpuResource>,
    frameId: number,
    frame: FallbackStagingFrame,
  ): PendingFallback | undefined {
    const previousCandidate = this.fallbackConsumers.get(renderableKey)?.latest;
    const staged = stageFallbackEvidence(
      previousCandidate?.evidence,
      renderableKey,
      selection,
      accepted,
      frame,
    );
    if (!staged.ok) {
      this.recordFallbackFailure({
        stage: 'prepare',
        code: staged.error.code,
        expected: staged.error.expected,
        detail: { renderableKey, field: staged.error.field },
      });
      return;
    }
    return {
      ticket: ++this.nextFallbackTicket,
      frameId,
      deviceGeneration: recordContext(this.internals).deviceScope.generation,
      projection: staged.projection,
      signature: staged.signature,
      receiptFields: staged.receiptFields,
      evidence: staged,
    };
  }

  private selectFallbackReceiptKey(
    tickets: ReadonlyMap<string, PendingFallback>,
    skylightAvailable: boolean,
  ): void {
    if (!skylightAvailable && this.lastSelection.kind !== 'probe') {
      const neutralKey = minKey(
        [...tickets].filter(([, p]) => p.projection.source === 'neutral').map(([k]) => k),
      );
      if (neutralKey !== undefined) {
        this.fallbackReceiptKey = neutralKey;
        return;
      }
    }
    const selectedSourcePrefix =
      this.lastSelection.kind === 'probe' ? `probe:${this.lastSelection.entityKey}@` : undefined;
    const sourceMatch = minKey(
      [...tickets]
        .filter(([, p]) =>
          selectedSourcePrefix !== undefined
            ? p.projection.sourceKey?.startsWith(selectedSourcePrefix) === true
            : p.projection.source === 'skylight',
        )
        .map(([k]) => k),
    );
    if (sourceMatch !== undefined) {
      this.fallbackReceiptKey = sourceMatch;
      return;
    }
    if (this.fallbackReceiptKey !== undefined && tickets.has(this.fallbackReceiptKey)) return;
    this.fallbackReceiptKey = minKey(tickets.keys());
  }

  private commitFallbackProjection(
    renderableKey: string,
    consumer: FallbackConsumer,
    pending: PendingFallback,
    state: ReflectionFallbackReceipt['state'],
  ): void {
    if (!this.fallbackReceipts.has(renderableKey)) consumer.generation++;
    const receipt = Object.freeze({
      ...pending.receiptFields,
      ...this.fallbackReceiptBase(),
      frameId: pending.frameId,
      sourceGeneration: consumer.generation,
      projectionGeneration: consumer.generation,
      deviceGeneration: pending.deviceGeneration,
      state,
    }) satisfies ReflectionFallbackReceipt;
    this.fallbackReceipts.set(renderableKey, receipt);
    if (this.fallbackReceiptKey === undefined) this.fallbackReceiptKey = renderableKey;
  }

  /** Settle the issued consumers even when no validated fallback target is available. */
  private settleMissingFallback(
    tickets: ReadonlyMap<string, PendingFallback>,
    submitted: boolean,
  ): 'neutral' | 'stale-neutral' | 'needs-output' {
    let result: 'neutral' | 'stale-neutral' | 'needs-output' = 'neutral';
    const device = recordContext(this.internals).deviceScope.generation;
    for (const [key, pending] of tickets) {
      const consumer = this.fallbackConsumers.get(key);
      if (submitted && pending.projection.source === 'neutral') {
        if (consumer?.latest === pending && pending.deviceGeneration === device) {
          this.commitFallbackProjection(key, consumer, pending, 'neutral');
        } else if (result === 'neutral') result = 'stale-neutral';
        continue;
      }
      result = 'needs-output';
      if (consumer?.latest !== pending) continue;
      const previous = this.fallbackReceipts.get(key);
      if (previous === undefined) {
        consumer.firstTicket = pending.ticket;
      } else if (previous.state === 'active' && pending.projection.source !== 'neutral') {
        this.fallbackReceipts.set(key, Object.freeze({ ...previous, state: 'lkg' }));
      }
    }
    this.refreshFallbackReceipt();
    return result;
  }

  private async completeFallbackSubmission(
    submitted: boolean,
    fallbackTickets: ReadonlyMap<string, PendingFallback>,
    fallbackOutput?: FallbackOutput,
    submissionFailure?: ReflectionFallbackFailureInput,
  ): Promise<void> {
    // A late completion from the previous device/capability generation must
    // not resurrect a projection after the current device has failed the
    // fallback attachment probe. The prepare phase already published the
    // structured capability failure and retired all current rows.
    if (!this.fallbackFormatAvailable) {
      return;
    }
    // Source/coverage publication follows real graph execution and GPU completion.
    // Pixel validation is a separate, explicitly requested diagnostic capability.
    if (!submitted || fallbackTickets.size === 0) {
      if (!submitted) {
        this.recordFallbackFailure(
          submissionFailure ?? {
            stage: 'submit',
            code: 'reflection-fallback-submit-failed',
            expected: 'the frame containing the fallback projection to submit successfully',
          },
        );
        this.settleMissingFallback(fallbackTickets, false);
      }
      return;
    }
    if (
      fallbackOutput === undefined ||
      (this.internals.captureReflectionFallbackReadback === true &&
        fallbackOutput.readback === undefined)
    ) {
      // Neutral rows require no attachment; non-neutral rows need an executed output.
      const result = this.settleMissingFallback(fallbackTickets, true);
      if (result !== 'needs-output') this.fallbackReadback = undefined;
      if (result === 'neutral') this.clearFallbackFailure();
      if (result === 'needs-output') {
        this.recordFallbackFailure({
          stage: 'completion',
          code:
            fallbackOutput === undefined
              ? 'reflection-fallback-output-missing'
              : 'reflection-fallback-readback-missing',
          expected: 'a completed fallback MRT output and, when requested, mapped diagnostic bytes',
          detail: { frameId: fallbackTickets.values().next().value?.frameId },
        });
      }
      return;
    }
    let readback:
      | {
          readonly linearHdr: readonly [number, number, number, number];
          readonly hash: string;
          readonly graphGeneration: number;
          readonly textureIdentity: number;
        }
      | undefined;
    try {
      readback = await fallbackOutput.readback;
    } catch (cause) {
      this.recordFallbackFailure({
        stage: 'completion',
        code: 'reflection-fallback-readback-failed',
        expected: 'the fallback MRT readback to map and resolve',
        detail: { reason: cause instanceof Error ? cause.message : String(cause) },
      });
      this.settleMissingFallback(fallbackTickets, true);
      return;
    }
    if (
      readback !== undefined &&
      (readback.graphGeneration !== fallbackOutput.graphGeneration ||
        readback.textureIdentity !== fallbackOutput.textureIdentity)
    ) {
      this.recordFallbackFailure({
        stage: 'completion',
        code: 'reflection-fallback-identity-mismatch',
        expected:
          'mapped readback graph and texture identity to match the submitted fallback target',
        detail: {
          expectedGraphGeneration: fallbackOutput.graphGeneration,
          actualGraphGeneration: readback.graphGeneration,
          expectedTextureIdentity: fallbackOutput.textureIdentity,
          actualTextureIdentity: readback.textureIdentity,
        },
      });
      this.settleMissingFallback(fallbackTickets, true);
      return;
    }
    let committed = 0;
    let hasNonNeutral = false;
    let staleCount = 0;
    for (const [renderableKey, pending] of fallbackTickets) {
      const consumer = this.fallbackConsumers.get(renderableKey);
      const committedFrame = this.fallbackReceipts.get(renderableKey)?.frameId;
      if (
        consumer === undefined ||
        pending.ticket < consumer.firstTicket ||
        pending.frameId !== fallbackOutput.frameId ||
        pending.deviceGeneration !== recordContext(this.internals).deviceScope.generation ||
        (committedFrame !== undefined && pending.frameId <= committedFrame)
      ) {
        staleCount += 1;
        continue;
      }
      const neutral = pending.projection.source === 'neutral';
      this.commitFallbackProjection(
        renderableKey,
        consumer,
        pending,
        neutral ? 'neutral' : 'active',
      );
      if (!neutral) hasNonNeutral = true;
      committed++;
    }
    if (committed === 0) {
      if (staleCount > 0) {
        this.recordFallbackFailure({
          stage: 'completion',
          code: 'reflection-fallback-stale-ticket',
          expected:
            'the completed fallback to match the current projection and device without rolling back a committed frame',
          detail: { staleCount },
        });
      }
      this.refreshFallbackReceipt();
      return;
    }
    const previousReadback = this.fallbackReadback;
    if (
      hasNonNeutral &&
      readback !== undefined &&
      (previousReadback === undefined || fallbackOutput.frameId >= previousReadback.frameId)
    ) {
      this.fallbackReadback = Object.freeze({
        rendererId: recordContext(this.internals).deviceScope.owner,
        producerId: REFLECTION_PROBE_PRODUCER_ID,
        frameId: fallbackOutput.frameId,
        deviceGeneration: recordContext(this.internals).deviceScope.generation,
        graphGeneration: readback.graphGeneration,
        textureIdentity: readback.textureIdentity,
        format: fallbackOutput.format,
        size: Object.freeze({ ...fallbackOutput.size }),
        linearHdr: Object.freeze([...readback.linearHdr]) as readonly [
          number,
          number,
          number,
          number,
        ],
        readbackHash: readback.hash,
        readbackStatus: 'complete',
      });
    }
    if (readback === undefined) this.fallbackReadback = undefined;
    this.clearFallbackFailure();
    this.refreshFallbackReceipt();
  }

  dispose(): void {
    for (const resource of this.resources.values()) {
      this.destroyProbeResource(resource);
    }
    this.resources.clear();
    this.arrays.dispose();
    for (const [set, { device }] of this.retiredCubes) {
      device.destroyTexture(set.texture);
      device.destroyTexture(set.depthTexture);
    }
    this.retiredCubes.clear();
    this.fallbackConsumers.clear();
    this.fallbackReceipts.clear();
    this.fallbackReadback = undefined;
    this.fallbackReceiptKey = undefined;
    this.fallbackFailure = undefined;
    this.fallbackFormatAvailable = this.internals.device.caps.rgba16floatRenderable === true;
    this.fallbackReceipt = this.createFallbackReceipt('unavailable');
    if (this.shared !== undefined) {
      if (this.shared.background !== undefined)
        this.resourceDevice.destroyBuffer(this.shared.background.uniform);
      this.resourceDevice.destroyBuffer(this.shared.prefilterUniforms);
    }
    this.shared = undefined;
    this.pipelineWarmup = undefined;
    this.arrayUpdate = undefined;
    this.resourceDevice = this.internals.device;
    this.arrays = new PmremArrayPool(this.resourceDevice, (error) =>
      this.internals.errorRegistry.fire(error),
    );
  }

  private acceptedAtlas(resource: ProbeGpuResource): PmremAtlas | PmremArrayLayer | undefined {
    return resource.activeFact?.center.every((v, i) => v === resource.fact.center[i])
      ? this.atlasOf(resource, 'active')
      : undefined;
  }

  private atlasOf(
    resource: ProbeGpuResource,
    slot: 'active' | 'candidate',
  ): PmremAtlas | PmremArrayLayer | undefined {
    const state = resource.pmrem;
    if (state.kind !== 'array') return state[slot];
    const lease = state[slot];
    return lease === undefined ? undefined : this.arrays.snapshot(lease);
  }

  private candidateAtlas(resource: ProbeGpuResource): PmremAtlas | PmremArrayLayer | undefined {
    return this.atlasOf(resource, 'candidate');
  }

  private filterScratch(resource: ProbeGpuResource) {
    const state = resource.pmrem;
    return state.kind === 'array'
      ? state.candidate === undefined
        ? undefined
        : this.arrays.scratch(state.candidate)
      : state.scratch;
  }

  private rawBytes(): number {
    let bytes = 0;
    for (const resource of this.resources.values()) {
      const size = resource.raw.size;
      bytes += size * size * (6 * textureFormatBlock(this.outputFormat).bytesPerBlock + 4);
    }
    for (const retired of this.retiredCubes.values()) bytes += retired.bytes;
    return bytes;
  }

  private standaloneBytes(): number {
    let bytes = 0;
    for (const resource of this.resources.values()) {
      if (resource.pmrem.kind !== 'atlas') continue;
      const state = resource.pmrem;
      for (const atlas of new Set([state.active, state.candidate, state.spare, state.scratch])) {
        if (atlas === undefined) continue;
        const extent = pmremExtent(atlas.size);
        bytes += extent.width * extent.height * textureFormatBlock(this.outputFormat).bytesPerBlock;
      }
    }
    return bytes;
  }

  private useArrayPmrem(): boolean {
    return (
      this.internals.device.caps.storageBuffer === true &&
      this.internals.device.caps.backendKind !== 'wgpu-webgl2'
    );
  }

  private createPmremState(size: number, index: number): ProbePmremState | undefined {
    // Native Deferred-capable devices support 2D views of array layers. The
    // WebGL2 lane retains its existing ordinary 2D sampling contract.
    if (this.useArrayPmrem()) return { kind: 'array', active: undefined, candidate: undefined };
    const atlases: PmremAtlas[] = [];
    for (const role of ['candidate', 'spare', 'scratch']) {
      const result = createPmremAtlas(
        this.internals.device,
        `reflection-probe-${index}-${role}`,
        size,
        this.outputFormat,
      );
      if (!result.ok) {
        for (const atlas of atlases) this.internals.device.destroyTexture(atlas.texture);
        this.internals.errorRegistry.fire(result.error);
        return undefined;
      }
      atlases.push(result.value);
    }
    const [candidate, spare, scratch] = atlases;
    if (candidate === undefined || spare === undefined || scratch === undefined) return undefined;
    return { kind: 'atlas', active: undefined, candidate, spare, scratch };
  }

  private destroyPmremState(state: ProbePmremState): void {
    if (state.kind === 'array') {
      if (state.active !== undefined) this.arrays.release(state.active);
      if (state.candidate !== undefined) this.arrays.release(state.candidate);
      return;
    }
    const atlases = new Set([state.active, state.candidate, state.spare, state.scratch]);
    for (const atlas of atlases)
      if (atlas !== undefined) this.resourceDevice.destroyTexture(atlas.texture);
  }

  private destroyProbeResource(resource: ProbeGpuResource): void {
    resource.atmosphere?.release();
    resource.atmosphere = undefined;
    this.destroyCubeSet(resource.raw);
    this.destroyPmremState(resource.pmrem);
    if (this.arrayUpdate === resource) this.arrayUpdate = undefined;
    this.resourceDevice.destroyBuffer(resource.uniformBuffer);
  }

  private destroyCubeSet(set: ProbeCubeSet): void {
    if (this.retiredCubes.has(set)) return;
    const device = this.resourceDevice;
    this.retiredCubes.set(set, {
      device,
      bytes: set.size * set.size * (6 * textureFormatBlock(this.outputFormat).bytesPerBlock + 4),
    });
    const release = () => {
      if (!this.retiredCubes.delete(set)) return;
      device.destroyTexture(set.texture);
      device.destroyTexture(set.depthTexture);
    };
    void device.queue.onSubmittedWorkDone().then(release, release);
  }

  private probeDiffusePayload(
    index: number,
    skylight: SkylightSnapshot | undefined,
    resourceWorld: RenderResourceScope | undefined,
  ): number[] {
    const cache =
      skylight !== undefined && skylight.equirectHandle !== 0
        ? this.internals.gpuStore.getCubemapIbl(skylight.equirectHandle, resourceWorld)
        : undefined;
    const diffuseAvailable =
      skylight !== undefined &&
      (skylight.equirectHandle === 0 ||
        (cache?.skySh !== undefined &&
          cache.prefilterView !== undefined &&
          cache.brdfLutView !== undefined));
    const diffuse =
      skylight === undefined
        ? [0, 0, 0, index + 1, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0]
        : [
            ...(diffuseAvailable
              ? skylight.color.map((value) => value * skylight.intensity)
              : [0, 0, 0]),
            index + 1,
            ...skylight.rotation,
            ...(skylight.ambientIrradiance ?? [0, 0, 0]),
            0,
            ...skylightGroundLane(skylight, diffuseAvailable),
          ];
    return diffuse;
  }

  private resourceFor(
    key: string,
    fact: ReflectionProbeFact,
    index: number,
    sceneRevision = '',
    skylight?: SkylightSnapshot,
    environment?: SelectedEnvironmentFrame,
    resourceWorld?: RenderResourceScope,
  ): ProbeGpuResource | undefined {
    const diffuse = this.probeDiffusePayload(index, skylight, resourceWorld);
    let existing = this.resources.get(key);
    let replacement: ProbeGpuResource | undefined;
    if (
      existing !== undefined &&
      existing.raw.size !== fact.resolution &&
      existing.pending === undefined
    ) {
      replacement = existing;
      existing = undefined;
    }
    if (existing !== undefined) {
      const previous = existing.fact;
      const settled =
        existing.filter.cursor >= existing.filter.faceCount * existing.filter.mipCount;
      const moved = existing.captureFact.center.some((value, axis) => value !== fact.center[axis]);
      const requested =
        existing.captureFact.revision !== fact.revision ||
        moved ||
        fact.updateIntent === 'continuous' ||
        (fact.updateIntent === 'on-change' && existing.captureSceneRevision !== sceneRevision);
      // Finish the current bounded cycle. Coalesce newer changes into the next
      // cycle instead of continuously restarting face zero under motion.
      if (settled && existing.pending === undefined && requested) {
        existing.atmosphere?.release();
        existing.atmosphere =
          environment?.source.kind === 'atmosphere'
            ? retainAtmosphere(this.internals, environment)
            : undefined;
        existing.captureFact = fact;
        existing.captureSceneRevision = sceneRevision;
        existing.captureStartedFrame = this.currentFrame;
        existing.filter = createProbeFilterState({
          probeIndex: index,
          mipCount: pmremLevelCount(fact.resolution),
          activeGeneration: existing.filter.activeGeneration,
        });
        existing.rawFaceCursor = 0;
      }
      existing.fact = fact;
      existing.index = index;
      if (
        previous.intensity !== fact.intensity ||
        previous.boxProjection !== fact.boxProjection ||
        previous.center.some((v, i) => v !== fact.center[i]) ||
        previous.halfExtents.some((v, i) => v !== fact.halfExtents[i]) ||
        existing.diffusePayload.some((v, i) => v !== diffuse[i])
      ) {
        const written = this.internals.device.queue.writeBuffer(
          existing.uniformBuffer,
          0,
          probeUniformData(fact, diffuse),
        );
        if (!written.ok) this.internals.errorRegistry.fire(written.error);
        else existing.diffusePayload = diffuse;
      }
      return existing;
    }
    if (this.shared === undefined) return undefined;
    const blockBytes = textureFormatBlock(this.outputFormat).bytesPerBlock;
    const rawBytes = fact.resolution * fact.resolution * (6 * blockBytes + 4);
    const extent = pmremExtent(fact.resolution);
    const pendingAtlasBytes = this.useArrayPmrem()
      ? 0
      : extent.width * extent.height * blockBytes * 3;
    if (
      this.rawBytes() +
        this.standaloneBytes() +
        this.arrays.inspect().totalBytes +
        rawBytes +
        pendingAtlasBytes >
      DEFAULT_REFLECTION_PROBE_LIMITS.maxBytes
    ) {
      this.lastResourceAdmission = 'waiting-for-retirement';
      return replacement;
    }
    this.lastResourceAdmission = 'ready';
    const raw = this.createCubeSet(`reflection-probe-${index}-raw`, fact.resolution);
    const pmrem = this.createPmremState(fact.resolution, index);
    const releaseSets = () => {
      if (raw !== undefined) this.destroyCubeSet(raw);
      if (pmrem !== undefined) this.destroyPmremState(pmrem);
    };
    if (raw === undefined || pmrem === undefined) {
      releaseSets();
      return replacement;
    }
    const uniformBuffer = this.internals.device.createBuffer({
      label: `reflection-probe-${index}-uniforms`,
      size: SKYLIGHT_UNIFORM_BYTES,
      usage: GPU_BUFFER_USAGE_UNIFORM | GPU_BUFFER_USAGE_COPY_DST,
      mappedAtCreation: false,
    });
    if (!uniformBuffer.ok) {
      releaseSets();
      return replacement;
    }
    const written = this.internals.device.queue.writeBuffer(
      uniformBuffer.value,
      0,
      probeUniformData(fact, diffuse),
    );
    if (!written.ok) {
      releaseSets();
      this.internals.device.destroyBuffer(uniformBuffer.value);
      return replacement;
    }
    const resource: ProbeGpuResource = {
      fact,
      captureFact: fact,
      atmosphere:
        environment?.source.kind === 'atmosphere'
          ? retainAtmosphere(this.internals, environment)
          : undefined,
      diffusePayload: diffuse,
      captureSceneRevision: sceneRevision,
      captureStartedFrame: this.currentFrame,
      lastCompletedFrame: 0,
      index,
      filter: createProbeFilterState({
        probeIndex: index,
        mipCount: pmremLevelCount(fact.resolution),
        activeGeneration: replacement?.filter.activeGeneration ?? 0,
      }),
      rawFaceCursor: 0,
      raw,
      pmrem,
      sampler: this.shared.sampler,
      uniformBuffer: uniformBuffer.value,
      filterGroup1: undefined,
    };
    if (replacement !== undefined) {
      if (resource.pmrem.kind === replacement.pmrem.kind) {
        (resource.pmrem as { active: unknown }).active = replacement.pmrem.active;
        replacement.pmrem.active = undefined;
      }
      if (replacement.activeFact !== undefined) resource.activeFact = replacement.activeFact;
      resource.lastCompletedFrame = replacement.lastCompletedFrame;
      this.destroyProbeResource(replacement);
    }
    this.resources.set(key, resource);
    return resource;
  }

  private createSharedResources(
    filterPipeline: RenderPipeline,
    background?: ProbeBackgroundResources,
  ): ProbeSharedResources | undefined {
    const prefilterUniforms = createPrefilterUniformsBuffer(
      this.internals.device,
      DEFAULT_REFLECTION_PROBE_LIMITS.maxResolution,
    );
    if (
      !prefilterUniforms.ok ||
      !writeAllPrefilterUniforms(
        this.internals.device,
        prefilterUniforms.value,
        DEFAULT_REFLECTION_PROBE_LIMITS.maxResolution,
        'camera',
      ).ok
    )
      return undefined;
    const sampler = this.internals.device.createSampler(
      samplerDescriptor('reflection-probe-pmrem-sampler', 'linear', 'clamp-to-edge'),
    );
    const { prefilterGroup0Bgl, prefilterGroup1Bgl } = getOrCreateIblCache(
      recordContext(this.internals).deviceScope,
    );
    if (!sampler.ok || prefilterGroup1Bgl === undefined || prefilterGroup0Bgl === undefined)
      return undefined;
    return {
      background,
      prefilterUniforms: prefilterUniforms.value,
      sampler: sampler.value,
      filterPipeline,
      prefilterGroup1Bgl,
      prefilterGroup0Bgl,
    };
  }

  private createCubeSet(label: string, size: number): ProbeCubeSet | undefined {
    const device = this.internals.device;
    const owned: Texture[] = [];
    const makeTex = (
      texLabel: string,
      depthOrArrayLayers: number,
      format: TextureFormat,
      usage: number,
    ): Texture | undefined => {
      const res = device.createTexture({
        label: texLabel,
        size: { width: size, height: size, depthOrArrayLayers },
        mipLevelCount: 1,
        sampleCount: 1,
        dimension: '2d',
        format,
        usage,
        viewFormats: [],
        textureBindingViewDimension: undefined,
      });
      if (!res.ok) return undefined;
      owned.push(res.value);
      return res.value;
    };
    const cleanup = () => {
      for (const tex of owned) device.destroyTexture(tex);
      return undefined;
    };
    const texture = makeTex(
      label,
      6,
      this.outputFormat,
      GPU_TEXTURE_USAGE_RENDER_ATTACHMENT_AND_TEXTURE_BINDING | GPU_TEXTURE_USAGE_COPY_SRC,
    );
    if (texture === undefined) return cleanup();
    const cubeView = device.createTextureView(texture, {
      label: `${label}-cube`,
      dimension: 'cube',
      baseMipLevel: 0,
      mipLevelCount: 1,
      arrayLayerCount: 6,
    });
    if (!cubeView.ok) return cleanup();
    const faceViews: TextureView[] = [];
    for (let face = 0; face < 6; face++) {
      const view = device.createTextureView(texture, {
        label: `${label}-face${face}`,
        dimension: '2d',
        baseArrayLayer: face,
        arrayLayerCount: 1,
      });
      if (!view.ok) return cleanup();
      faceViews.push(view.value);
    }
    const depthTexture = makeTex(`${label}-depth`, 1, 'depth32float-stencil8', 0x10);
    if (depthTexture === undefined) return cleanup();
    const depthView = device.createTextureView(depthTexture, {
      label: `${label}-depth-view`,
      dimension: '2d',
    });
    if (!depthView.ok) return cleanup();
    return {
      texture,
      cubeView: cubeView.value,
      faceViews,
      depthTexture,
      depthView: depthView.value,
      size,
    };
  }
}
