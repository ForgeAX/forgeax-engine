import { type AssetVersion, runtimeAssets } from '@forgeax/engine-assets-runtime/internal';
import type { World } from '@forgeax/engine-ecs';
import type { RhiCaps } from '@forgeax/engine-rhi';
import { type Asset, err, ok, type Result } from '@forgeax/engine-types';
import { type RenderError, RenderFeatureStageFailedError } from '../../../render/src/errors/render';
import { renderMaterialContext } from '../../../render/src/extract/material-context';
import {
  type FeatureWorkResources,
  featureScopeKey,
  NativeFeatureWorkRouting,
  resolveFeatureWorkResources,
} from '../../../render/src/features/frame-plan';
import {
  advanceNativeResourceScopes,
  createNativeResourceAdmission,
  createPreparedResourceMaps,
  type NativePreparedResources,
  type PreparedPlanResources,
} from '../../../render/src/features/native-resource-admission';
import {
  type RenderFeaturePlan,
  type RenderFeatureResourceDeclaration,
  type RenderFeatureWork,
  type RenderFeatureWorkPlan,
  type RenderFeatureWorkScope,
  validateRenderFeaturePlan,
} from '../../../render/src/features/plan';
import {
  consumeRenderFeatureNativePlan,
  createRenderFeatureNativePlanBuilder,
  isRenderFeatureNativePlan,
  type PreparedGraphicsResourceLease,
  type RenderFeatureGpuPrepareSession,
  type RenderFeatureGpuWorkOwner,
  type RenderFeatureNativeResourceAdmission,
  renderFeatureNativeResourceAdmission,
} from '../../../render/src/features/prepared-gpu-work';
import {
  createPreparedGraphicsStore,
  type PreparedGraphicsTransaction,
} from '../../../render/src/features/prepared-graphics-store';
import {
  logicalRenderFeatureTargets,
  type RenderFeatureTargetHandle,
} from '../../../render/src/features/targets';
import type {
  RenderFeature,
  RenderFeaturePlanContext,
  RenderFeaturePlanView,
  RenderFeatureSubmission,
} from '../../../render/src/features/types';

export interface VfxFeatureFrameInput {
  readonly identity: string;
  readonly render: boolean;
  readonly world?: World;
  readonly frameNumber: number;
  readonly generation?: number;
  readonly caps: Readonly<RhiCaps>;
  readonly limits?: Readonly<Record<string, number>>;
  readonly gpuWork?: RenderFeatureGpuWorkOwner;
  readonly selectedView?: RenderFeaturePlanView['selectedView'];
  readonly targets?: readonly RenderFeatureTargetHandle[];
}

export interface VfxPreparedResourceBatch {
  release(): Result<void, RenderError>;
}

export interface VfxPlannedFrame {
  readonly featureIdentity: string;
  readonly scope: RenderFeatureWorkScope;
  readonly generation: number;
  readonly plan: RenderFeatureWorkPlan;
}

export interface VfxFeatureFrameResult {
  readonly errors: RenderError[];
  readonly plans: VfxPlannedFrame[];
}

export interface VfxFeatureFrameBatch {
  readonly frame: VfxFeatureFrameResult;
  readonly views: ReadonlyMap<string, VfxFeatureFrameResult>;
  readonly preparedResourceBatches: readonly VfxPreparedResourceBatch[];
}

interface PinnedAssetOwner {
  readonly assetOwner: unknown;
  readonly version: AssetVersion<Asset>;
}

interface FeatureSlot {
  readonly feature: RenderFeature<unknown>;
  readonly order: number;
  readonly store: ReturnType<typeof createPreparedGraphicsStore>;
  readonly nativeRouting: NativeFeatureWorkRouting;
  readonly assetOwners: Map<World, Map<number, PinnedAssetOwner>>;
}

interface PreparedFeatureRun {
  readonly slot: FeatureSlot;
  readonly source: unknown;
  readonly plan: RenderFeaturePlan;
  readonly transaction: PreparedGraphicsTransaction;
  readonly gpu: RenderFeatureGpuPrepareSession | undefined;
  readonly planned: readonly VfxPlannedFrame[];
  readonly assetBatches: readonly VfxPreparedResourceBatch[];
  readonly batch: OpenFrameState;
  committed: boolean;
}

export interface VfxFeatureFrameOpen {
  readonly inputs: readonly VfxFeatureFrameInput[];
}

interface OpenFrameState extends VfxFeatureFrameOpen {
  readonly host: VfxTestFeatureHost;
  readonly input: VfxFeatureFrameInput;
  readonly errors: RenderError[];
  readonly frame: VfxFeatureFrameResult;
  readonly views: Map<string, VfxFeatureFrameResult>;
  readonly preparedResourceBatches: VfxPreparedResourceBatch[];
  readonly runs: PreparedFeatureRun[];
  sealed: boolean;
  settled: boolean;
}

export interface VfxTestFeatureHost {
  beginFrame(inputs: readonly VfxFeatureFrameInput[]): VfxFeatureFrameOpen;
  prepareFeature(frame: VfxFeatureFrameOpen, identity: string): void;
  finishFrame(frame: VfxFeatureFrameOpen): VfxFeatureFrameBatch;
  submitFrame(
    batch: VfxFeatureFrameBatch,
    recorded: ReadonlySet<VfxPlannedFrame>,
  ): readonly unknown[];
  abortFrame(batch: VfxFeatureFrameBatch): readonly unknown[];
  dispose(): Result<void, RenderError>;
  readonly identities: readonly string[];
}

const openFrames = new WeakMap<VfxFeatureFrameOpen, OpenFrameState>();
const sealedBatches = new WeakMap<VfxFeatureFrameBatch, OpenFrameState>();
const latestBatches = new WeakMap<VfxTestFeatureHost, VfxFeatureFrameBatch>();

function makeBatchLease(
  leases: readonly PreparedGraphicsResourceLease[],
): VfxPreparedResourceBatch {
  let released = false;
  return {
    release() {
      if (released) return ok(undefined);
      released = true;
      let firstError: RenderError | undefined;
      for (const lease of leases) {
        const res = lease.release();
        if (!res.ok && firstError === undefined) firstError = res.error;
      }
      return firstError === undefined ? ok(undefined) : err(firstError);
    },
  };
}

function stageFailure(slot: FeatureSlot, stage: 'extract' | 'plan', cause: unknown): RenderError {
  return new RenderFeatureStageFailedError(
    slot.feature.identity,
    slot.order,
    stage,
    'next-frame',
    cause,
  );
}

function prepareScopedResources(
  slot: FeatureSlot,
  gpu: RenderFeatureGpuPrepareSession | undefined,
  resources: readonly RenderFeatureResourceDeclaration[],
  keys: ReadonlyMap<string, string>,
  nativeAdmission: NativePreparedResources | undefined,
  sharedPrepared: PreparedPlanResources | undefined,
): PreparedPlanResources {
  const maps = createPreparedResourceMaps(
    nativeAdmission ?? sharedPrepared,
    nativeAdmission === undefined ? undefined : sharedPrepared,
    nativeAdmission !== undefined,
  );
  if (resources.length === 0 || gpu === undefined) return maps;
  const owner = (name: string) => keys.get(name) ?? name;
  for (const r of resources) {
    if (r.kind === 'compute-program') {
      maps.computePrograms.set(
        r.name,
        gpu.prepareProgram(owner(r.name), r.program, r.preparePipelines).unwrap(),
      );
    }
  }
  for (const r of resources) {
    if (r.kind === 'buffer') {
      maps.buffers.set(r.name, gpu.prepareBuffer(owner(r.name), r).unwrap());
    }
  }
  for (const r of resources) {
    if (r.kind !== 'compute-bindings') continue;
    const program = maps.computePrograms.get(r.program);
    if (program === undefined)
      throw stageFailure(slot, 'plan', new Error(`Missing compute program: ${r.program}`));
    const prepared = gpu.prepareNamedBindings(
      owner(r.name),
      { program, entries: r.entries },
      { buffers: maps.buffers, resources: maps.preparedGpuResources },
    );
    maps.computeBindings.set(r.name, prepared.unwrap());
  }
  return maps;
}

function buildPlanViews(inputs: readonly VfxFeatureFrameInput[]): RenderFeaturePlanView[] {
  return inputs.map((view) => ({
    identity: view.identity,
    render: view.render,
    frame: { frameNumber: view.frameNumber },
    targets: logicalRenderFeatureTargets(view.targets ?? []),
    sceneData: {} as RenderFeaturePlanView['sceneData'],
    ...(view.selectedView === undefined ? {} : { selectedView: view.selectedView }),
  }));
}

function releaseSlotAssetOwners(slot: FeatureSlot): void {
  for (const byHandle of slot.assetOwners.values()) {
    for (const owner of byHandle.values()) owner.version.dispose();
    byHandle.clear();
  }
  slot.assetOwners.clear();
}

function pinAssetVersion(
  slot: FeatureSlot,
  world: World | undefined,
  handle: number,
  touches: Set<PinnedAssetOwner>,
  assetBatches: VfxPreparedResourceBatch[],
  frameBatches: VfxPreparedResourceBatch[],
): Result<AssetVersion<Asset>, Error> {
  const assetOwner = world?.assets;
  if (world === undefined || assetOwner === undefined) {
    return err(new Error('Missing feature asset source'));
  }
  const records = runtimeAssets(assetOwner);
  let byHandle = slot.assetOwners.get(world);
  const previous = byHandle?.get(handle);
  let frameVersion: AssetVersion<Asset>;
  if (
    previous !== undefined &&
    previous.assetOwner === assetOwner &&
    previous.version.matchesCurrent()
  ) {
    touches.add(previous);
    frameVersion = previous.version.retain();
  } else {
    if (previous !== undefined) {
      previous.version.dispose();
      byHandle?.delete(handle);
    }
    const pinned = records.pin<Asset>(handle);
    if (!pinned.ok) return pinned;
    frameVersion = pinned.value;
    const ownerEntry: PinnedAssetOwner = { assetOwner, version: pinned.value.retain() };
    if (byHandle === undefined) {
      byHandle = new Map();
      slot.assetOwners.set(world, byHandle);
    }
    byHandle.set(handle, ownerEntry);
    touches.add(ownerEntry);
  }
  const lease = makeBatchLease([
    {
      release: () => {
        frameVersion.dispose();
        return ok(undefined);
      },
    },
  ]);
  assetBatches.push(lease);
  frameBatches.push(lease);
  return ok(frameVersion);
}

function pruneUntouchedAssetOwners(
  slot: FeatureSlot,
  world: World | undefined,
  touches: Set<PinnedAssetOwner>,
): void {
  for (const [ownerWorld, byHandle] of slot.assetOwners) {
    const currentAssets = ownerWorld === world ? world.assets : undefined;
    for (const [handle, owner] of byHandle) {
      if (currentAssets === owner.assetOwner && touches.has(owner)) continue;
      owner.version.dispose();
      byHandle.delete(handle);
    }
    if (byHandle.size === 0) slot.assetOwners.delete(ownerWorld);
  }
}

function resolveFeatureAsset(
  slot: FeatureSlot,
  world: World | undefined,
  handle: number,
  revision: number | undefined,
  captured: Map<string, Asset>,
  touches: Set<PinnedAssetOwner>,
  assetBatches: VfxPreparedResourceBatch[],
  frameBatches: VfxPreparedResourceBatch[],
): Result<Asset, unknown> {
  if (revision !== undefined) {
    const hit = captured.get(`${handle}:${revision}`);
    if (hit !== undefined) return ok(hit);
    return world === undefined
      ? err(new Error('Missing feature asset source'))
      : runtimeAssets(world.assets).resolveAsset(handle, revision);
  }
  const pinned = pinAssetVersion(slot, world, handle, touches, assetBatches, frameBatches);
  if (!pinned.ok) return pinned;
  captured.set(`${handle}:${pinned.value.revision}`, pinned.value.value);
  return ok(pinned.value.value);
}

function buildSubmission(planned: readonly VfxPlannedFrame[]): RenderFeatureSubmission {
  return {
    works: planned.map((row) => ({
      scope: row.scope === 'frame' ? 'frame' : { view: row.scope.view },
      passes: row.plan.passes
        .filter((pass) => pass.enabled !== false)
        .map((pass) => ({
          name: pass.name,
          ...(pass.kind === 'shadow-caster' ? { shadowCaster: true as const } : {}),
          ...(pass.kind === 'raster' || pass.kind === 'shadow-caster'
            ? { graphics: { draws: pass.draws.map((draw) => ({ kind: draw.draw.kind })) } }
            : {}),
          ...(pass.kind === 'compute'
            ? { resolvedGpuComputeDispatchCount: pass.dispatches.length }
            : {}),
        })),
    })),
  };
}

function runFeaturePreparation(state: OpenFrameState, slot: FeatureSlot): void {
  const input = state.input;
  const generation = input.generation ?? 0;
  const transaction = slot.store.beginFrame(slot.feature.identity, generation);
  const gpu = input.gpuWork?.beginFeature(
    slot.feature.identity,
    generation,
    slot.feature.shaderModuleMode,
  );
  if (gpu !== undefined) advanceNativeResourceScopes(gpu, input.frameNumber);
  const capturedAssets = new Map<string, Asset>();
  const assetTouches = new Set<PinnedAssetOwner>();
  const assetBatches: VfxPreparedResourceBatch[] = [];
  const abortAll = (source?: unknown) => {
    for (const b of assetBatches) b.release();
    transaction.abort();
    gpu?.abortFrame();
    if (source !== undefined) slot.feature.onFrameAborted?.(source);
  };
  try {
    const materialContext = renderMaterialContext(input.caps, input.limits);
    const extracted = slot.feature.extract({
      world: input.world as World,
      frameNumber: input.frameNumber,
      caps: input.caps,
      ...materialContext,
      views: state.inputs.map((v) => ({
        identity: v.identity,
        render: v.render,
        ...(v.selectedView === undefined ? {} : { selectedView: v.selectedView }),
      })),
      referenceAssetVersion: (version) => {
        capturedAssets.set(`${version.handle}:${version.revision}`, version.value);
      },
      reportError: (error) => state.errors.push(error),
    });
    if (!extracted.ok) {
      state.errors.push(extracted.error);
      abortAll();
      return;
    }
    const source = extracted.value;
    const views = buildPlanViews(state.inputs);
    let nativeOpen = true;
    const nativeAdmissions = new Map<
      RenderFeatureNativeResourceAdmission,
      ReturnType<typeof createNativeResourceAdmission>
    >();
    const createNativePlan = () =>
      createRenderFeatureNativePlanBuilder(
        {
          featureIdentity: slot.feature.identity,
          frameNumber: input.frameNumber,
          generation,
          transaction,
          views,
        },
        gpu === undefined
          ? undefined
          : () => {
              const retained = createNativeResourceAdmission({
                gpu,
                frame: input.frameNumber,
                isActive: () => nativeOpen,
                planFailure: () => stageFailure(slot, 'plan', new Error('Native plan failure')),
              });
              nativeAdmissions.set(retained.admission, retained);
              return retained.admission;
            },
      );
    const planContext: RenderFeaturePlanContext = {
      caps: input.caps,
      ...(input.limits === undefined ? {} : { limits: input.limits }),
      ...materialContext,
      frame: { frameNumber: input.frameNumber },
      generation,
      views,
      createNativePlan,
      resolveAsset: (handle, revision) =>
        resolveFeatureAsset(
          slot,
          input.world,
          handle,
          revision,
          capturedAssets,
          assetTouches,
          assetBatches,
          state.preparedResourceBatches,
        ),
    };
    const declared = slot.feature.plan(source, planContext);
    nativeOpen = false;
    if (!declared.ok) {
      state.errors.push(declared.error);
      abortAll(source);
      return;
    }
    const plan = declared.value;
    const nativeWork: readonly RenderFeatureWork[] | undefined = isRenderFeatureNativePlan(plan)
      ? consumeRenderFeatureNativePlan(plan, {
          featureIdentity: slot.feature.identity,
          frameNumber: input.frameNumber,
          generation,
          transaction,
          views,
        })
      : undefined;
    const nativeToken =
      nativeWork === undefined ? undefined : renderFeatureNativeResourceAdmission(plan);
    const admitted = nativeToken === undefined ? undefined : nativeAdmissions.get(nativeToken);
    const rows: readonly FeatureWorkResources[] =
      nativeWork === undefined
        ? resolveFeatureWorkResources(plan.work)
        : slot.nativeRouting.resolve(nativeWork);
    let sharedPrepared: PreparedPlanResources | undefined;
    const plannedFrames: VfxPlannedFrame[] = [];
    for (const row of rows) {
      if (nativeWork === undefined) {
        const viewInput =
          row.work.scope === 'frame'
            ? undefined
            : state.inputs.find((v) => v.identity === (row.work.scope as { view: string }).view);
        const valid = validateRenderFeaturePlan(
          slot.feature.identity,
          row.closure,
          logicalRenderFeatureTargets(viewInput?.targets ?? []),
        );
        if (!valid.ok) throw valid.error;
      }
      const prepared = prepareScopedResources(
        slot,
        gpu,
        row.resources,
        row.keys,
        admitted?.prepared(row.work.scope),
        sharedPrepared,
      );
      if (row.work.scope === 'frame') sharedPrepared = prepared;
      const planned: VfxPlannedFrame = Object.freeze({
        featureIdentity: slot.feature.identity,
        scope: row.work.scope,
        generation,
        plan: row.closure,
      });
      plannedFrames.push(planned);
      const targetResult =
        row.work.scope === 'frame' ? state.frame : state.views.get(row.work.scope.view);
      targetResult?.plans.push(planned);
    }
    const heldPrefixes = state.inputs
      .filter((view) => !view.render)
      .map((view) => `${JSON.stringify([featureScopeKey({ view: view.identity })]).slice(0, -1)},`);
    const isHeld = (name: string) => heldPrefixes.some((prefix) => name.startsWith(prefix));
    transaction.retainResources(isHeld);
    gpu?.retainResources(isHeld);
    state.runs.push({
      slot,
      source,
      plan,
      transaction,
      gpu,
      planned: plannedFrames,
      assetBatches,
      batch: state,
      committed: false,
    });
  } catch (cause) {
    state.errors.push(
      cause instanceof RenderFeatureStageFailedError ? cause : stageFailure(slot, 'plan', cause),
    );
    abortAll();
  } finally {
    pruneUntouchedAssetOwners(slot, input.world, assetTouches);
  }
}

export function createVfxTestFeatureHost(
  features: readonly RenderFeature<never>[],
): Result<VfxTestFeatureHost, RenderError> {
  const slots: FeatureSlot[] = (features as readonly RenderFeature<unknown>[]).map(
    (feature, order) => ({
      feature,
      order,
      store: createPreparedGraphicsStore(),
      nativeRouting: new NativeFeatureWorkRouting(),
      assetOwners: new Map(),
    }),
  );
  const host: VfxTestFeatureHost = {
    identities: Object.freeze(slots.map((slot) => slot.feature.identity)),
    beginFrame(inputs) {
      const first = inputs[0];
      if (first === undefined) throw new Error('Feature frame requires at least one view');
      const errors: RenderError[] = [];
      const views = new Map<string, VfxFeatureFrameResult>();
      for (const view of inputs) views.set(view.identity, { errors, plans: [] });
      const handle: VfxFeatureFrameOpen = { inputs };
      openFrames.set(handle, {
        host,
        inputs,
        input: first,
        errors,
        frame: { errors, plans: [] },
        views,
        preparedResourceBatches: [],
        runs: [],
        sealed: false,
        settled: false,
      });
      return handle;
    },
    prepareFeature(frame, identity) {
      const state = openFrames.get(frame);
      if (state === undefined || state.sealed) throw new Error('Feature frame is not open');
      const slot = slots.find((candidate) => candidate.feature.identity === identity);
      if (slot === undefined) throw new Error(`Unknown feature: ${identity}`);
      runFeaturePreparation(state, slot);
    },
    finishFrame(frame) {
      const state = openFrames.get(frame);
      if (state === undefined || state.sealed) throw new Error('Feature frame is not open');
      state.sealed = true;
      const batch: VfxFeatureFrameBatch = {
        frame: state.frame,
        views: state.views,
        preparedResourceBatches: state.preparedResourceBatches,
      };
      sealedBatches.set(batch, state);
      return batch;
    },
    submitFrame(batch, recorded) {
      const state = sealedBatches.get(batch);
      if (state === undefined || state.settled) return [];
      state.settled = true;
      const failures: unknown[] = [];
      for (const run of state.runs) {
        const accepted = run.planned.filter((item) => recorded.has(item));
        if (accepted.length === 0) {
          run.transaction.abort();
          run.gpu?.abortFrame();
          run.slot.feature.onFrameAborted?.(run.source);
          continue;
        }
        try {
          if (!run.committed) {
            run.transaction.commit().unwrap();
            const retired = run.gpu?.commitFrame() ?? [];
            if (retired.length > 0) state.preparedResourceBatches.push(makeBatchLease(retired));
            run.committed = true;
          }
          const receipt = buildSubmission(accepted);
          run.slot.feature.onFrameSubmitted?.(run.source, receipt);
          run.slot.feature.onSourceFrameSubmitted?.(run.source, run.plan.sourceFeedback, receipt);
        } catch (error) {
          failures.push(error);
        }
      }
      return failures;
    },
    abortFrame(batch) {
      const state = sealedBatches.get(batch);
      if (state === undefined || state.settled) return [];
      state.settled = true;
      const failures: unknown[] = [];
      for (const run of state.runs) {
        try {
          for (const lease of run.assetBatches) lease.release();
          run.transaction.abort();
          run.gpu?.abortFrame();
          run.slot.feature.onFrameAborted?.(run.source);
        } catch (error) {
          failures.push(error);
        }
      }
      return failures;
    },
    dispose() {
      for (const slot of slots) releaseSlotAssetOwners(slot);
      return ok(undefined);
    },
  };
  return ok(host);
}

export function prepareFeatureFrame(
  host: VfxTestFeatureHost,
  inputs: readonly VfxFeatureFrameInput[],
): VfxFeatureFrameBatch {
  if (latestBatches.has(host)) abortFeatureFrame(host);
  const open = host.beginFrame(inputs);
  for (const identity of host.identities) host.prepareFeature(open, identity);
  const batch = host.finishFrame(open);
  latestBatches.set(host, batch);
  return batch;
}

export function submitFeatureFrame(host: VfxTestFeatureHost): readonly unknown[] {
  const batch = latestBatches.get(host);
  if (batch === undefined) return [];
  latestBatches.delete(host);
  const recorded = new Set<VfxPlannedFrame>([
    ...batch.frame.plans,
    ...[...batch.views.values()].flatMap((view) => view.plans),
  ]);
  const failures = host.submitFrame(batch, recorded);
  if (failures.length > 0) throw failures[0];
  return failures;
}

export function abortFeatureFrame(host: VfxTestFeatureHost): readonly unknown[] {
  const batch = latestBatches.get(host);
  if (batch === undefined) return [];
  latestBatches.delete(host);
  return host.abortFrame(batch);
}
