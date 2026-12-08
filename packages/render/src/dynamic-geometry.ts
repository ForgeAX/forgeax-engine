import { assetDataBytes } from '@forgeax/engine-assets-runtime/internal';
import {
  deriveVertexLayoutProjection,
  interleavedMeshFiniteFailure,
} from '@forgeax/engine-geometry';
import type { AssetHandle, MeshAsset } from '@forgeax/engine-types';
import { err, ok, type Result } from '@forgeax/engine-types';
import {
  DEFAULT_DYNAMIC_GEOMETRY_MESH_BUDGET_BYTES,
  validateDynamicGeometryMeshBudget,
} from './dynamic-geometry-budget';
import { definedProps } from './gpu-resource';
import { attributeChannelBytes, packedRowsEligible } from './publication/packed-rows-mesh';

/** A standard MeshAsset candidate prepared for one attached World generation. */
export interface DynamicGeometryPrepareInput {
  readonly world: object;
  /** Live ECS entity carrying MeshFilter + MeshRenderer on the attached World. */
  readonly entity?: number;
  /** Optional derived-physics entity whose fixed-step publication gates draw. */
  readonly physicsEntity?: number;
  /** The asset owner captures current content and its dependency versions. */
  readonly meshHandle: AssetHandle<'mesh'>;
  readonly revision: number;
  /** Material identity is a consumer fact; MaterialAsset stays in the World. */
  readonly materialIdentity?: string;
  /** Topology changes invalidate motion/history consumers. */
  readonly topologyRevision?: number;
  /** Captured by the Renderer host from the World FixedTime resource. */
  readonly fixedStep?: number;
  /**
   * Render-realm CPU channel request. `'packed-rows'` sends a static raster-only
   * triangle mesh to the Renderer with its packed interleaved rows only; every
   * attribute key stays as an empty layout key and cold consumers rebuild the
   * channels from the rows. Ineligible meshes (skin, morph, LOD, cards,
   * distance field, non-triangle or non-float32 channels) keep full channels.
   * The World MeshAsset is never trimmed. Default `'full'`.
   */
  readonly renderAttributes?: 'full' | 'packed-rows';
}

/** Internal lifecycle input after the host resolves the asset reference. */
export type DynamicGeometryContentInput = Omit<DynamicGeometryPrepareInput, 'meshHandle'> & {
  readonly mesh: MeshAsset;
  readonly meshHandle?: AssetHandle<'mesh'>;
  /**
   * The mesh is content its World asset owner admitted: every channel is finite
   * and equals its interleaved rows, so the vertex scan is not repeated here.
   */
  readonly admittedMesh?: true;
};

/** Explicit ECS/fixed-step ordering proof used by Renderer admission. */
export interface DynamicGeometryOrdering {
  readonly world: object;
  readonly fixedStep: number;
}

export type DynamicGeometryCandidateState =
  | 'prepared'
  | 'accepted'
  | 'published'
  | 'cancelled'
  | 'retired';

export interface DynamicGeometryCandidate {
  readonly candidateId: string;
  readonly generation: number;
  readonly owner: object;
  readonly world: object;
  readonly entity?: number;
  readonly physicsEntity?: number;
  /** False when the pure lifecycle was used without a shared MeshAsset handle. */
  readonly gpuReady: boolean;
  /** CPU/GPU geometry bytes reserved by this candidate budget. */
  readonly meshBytes: number;
  readonly revision: number;
  readonly topologyRevision: number;
  readonly materialIdentity?: string;
  readonly meshHandle?: AssetHandle<'mesh'>;
  readonly fixedStep?: number;
  readonly state: DynamicGeometryCandidateState;
}

/** Record-stage lane that consumed a published dynamic-geometry candidate. */
export type DynamicGeometryRecordStageLane = 'cpu' | 'gpu' | 'mixed';

/** Receipt that ties candidate publication to the sole Renderer FrameReceipt. */
export interface DynamicGeometryReceipt {
  readonly candidateId: string;
  readonly generation: number;
  readonly revision: number;
  readonly topologyRevision: number;
  readonly fixedStep?: number;
  readonly frameId: number;
  readonly deviceGeneration: number;
  readonly frame: {
    readonly frameId: number;
    readonly deviceGeneration: number;
    readonly completed?: Promise<unknown>;
  };
  /** Whether the Renderer record stage consumed this candidate for this frame. */
  readonly recordStageConsumed: boolean;
  /** Lane evidence from the exact submitted record stage, when attached. */
  readonly recordStageLane?: DynamicGeometryRecordStageLane;
  /** Actual frame fixed step; may be newer than the preparation step. */
  readonly publicationFixedStep?: number;
}

/** Native frame receipts are immutable data; borrowed accessors stay observable. */
function sharedFrameSnapshot(
  frame: DynamicGeometryReceipt['frame'],
): DynamicGeometryReceipt['frame'] | undefined {
  if (!Object.isFrozen(frame) || Object.getPrototypeOf(frame) !== Object.prototype)
    return undefined;
  for (const key of Reflect.ownKeys(frame)) {
    const descriptor = Object.getOwnPropertyDescriptor(frame, key);
    if (descriptor === undefined || !('value' in descriptor)) return undefined;
  }
  return Object.freeze({ ...frame });
}

/** Renderer-owned GPU residency prepared before a MeshAsset enters the scene. */
export interface PreparedMeshResidency {
  /** True while this handle still maps to the prepared device-generation allocation. */
  isCurrent(): boolean;
  /** Transfer ownership after the named entity binds this asset through MeshFilter. */
  commit(entity: number): boolean;
  /** Drop an uncommitted preparation and evict an allocation created for it. */
  cancel(): void;
}

/** Optional phase timestamps for source-level performance attribution. */
export type MeshResidencyPhaseObserver = (phase: string, startMs: number, endMs: number) => void;

export type MeshResidencyErrorCode =
  | 'mesh-residency-world-not-attached'
  | 'mesh-residency-invalid-handle'
  | 'mesh-residency-budget-exceeded'
  | 'mesh-residency-gpu-failed'
  | 'mesh-residency-gpu-not-ready';

export class MeshResidencyError extends Error {
  constructor(
    readonly code: MeshResidencyErrorCode,
    readonly expected: string,
    readonly hint: string,
    readonly actual?: unknown,
  ) {
    super(`${code}: ${expected}`);
    this.name = 'MeshResidencyError';
  }
}

export interface DynamicGeometryInspection {
  readonly generation: number;
  readonly prepared: number;
  readonly accepted: number;
  readonly published: number;
  readonly retired: number;
  readonly latestRevision?: number;
  readonly latestFrameId?: number;
  readonly historyInvalidations: number;
  readonly invalidated: number;
  readonly meshBytes: number;
  readonly maxMeshBytes: number;
}

export interface DynamicGeometryLifecycleOptions {
  /** Prepared transactions and terminal cleanup waiting for physical release. */
  readonly maxRetainedCandidates?: number;
}

export type DynamicGeometryErrorCode =
  | 'dynamic-geometry-disposed'
  | 'dynamic-geometry-world-not-attached'
  | 'dynamic-geometry-invalid'
  | 'dynamic-geometry-gpu-failed'
  | 'dynamic-geometry-gpu-not-ready'
  | 'dynamic-geometry-budget-exceeded'
  | 'dynamic-geometry-stale'
  | 'dynamic-geometry-generation-mismatch'
  | 'dynamic-geometry-candidate-not-found'
  | 'dynamic-geometry-candidate-state'
  | 'dynamic-geometry-receipt-mismatch'
  | 'dynamic-geometry-ordering-required';

export interface DynamicGeometryErrorDetail {
  readonly code: DynamicGeometryErrorCode;
  readonly candidateId?: string;
  readonly revision?: number;
  readonly generation?: number;
  readonly reason?: 'batch-count' | 'retained-count' | 'mesh-bytes';
  readonly requested?: number;
  readonly used?: number;
  readonly limit?: number;
  readonly pendingFenceCandidates?: number;
  readonly actual?: unknown;
}

export class DynamicGeometryError extends Error {
  readonly detail: DynamicGeometryErrorDetail;

  constructor(
    readonly code: DynamicGeometryErrorCode,
    readonly expected: string,
    readonly hint: string,
    detail: Omit<DynamicGeometryErrorDetail, 'code'> = {},
  ) {
    super(`${code}: ${expected}`);
    this.name = 'DynamicGeometryError';
    this.detail = Object.freeze({ code, ...detail });
  }
}

/** Preserve the geometry diagnostic on Result-returning admission paths. */
export function dynamicGeometryFailure(
  code: DynamicGeometryErrorCode,
  expected: string,
  hint: string,
  detail?: Omit<DynamicGeometryErrorDetail, 'code'>,
): Result<never, DynamicGeometryError> {
  return err(new DynamicGeometryError(code, expected, hint, detail));
}

export function cancelledDynamicGeometryPreparation(): Result<never, DynamicGeometryError> {
  return dynamicGeometryFailure(
    'dynamic-geometry-candidate-state',
    'preparation has not been cancelled',
    'discard the cancelled preparation',
  );
}

interface PreparationBatch {
  size: number;
  retained: number;
}

interface CandidateRecord {
  /** Complete preparation roster; one transient slot while any member needs preparation/release. */
  readonly batch?: PreparationBatch;
  readonly world: object;
  candidate: DynamicGeometryCandidate;
  /** Published history remains queryable for its completion fence, but a
   * newer topology must prevent that history from being consumed again. */
  historyInvalidated: boolean;
}

interface CandidateAcceptancePlan {
  readonly history: EntityHistory;
  readonly accepted: DynamicGeometryCandidate;
}

/** One admission input resolved to its current lifecycle record. */
interface ResolvedCandidate {
  readonly candidate: DynamicGeometryCandidate;
  readonly record: CandidateRecord;
  readonly inputIndex: number;
}

/** Only the history of an entity named by the current admission is relevant. */
interface EntityHistory {
  readonly record: CandidateRecord;
  newestRevision: number | undefined;
  newestTopology: number | undefined;
  firstOlder?: CandidateRecord;
  otherOlder?: CandidateRecord[];
}

function observeEntityHistory(
  history: EntityHistory,
  previous: CandidateRecord,
  collectInvalidations: boolean,
): void {
  if (previous === history.record) return;
  const { revision, topologyRevision, state } = previous.candidate;
  if (
    (state === 'prepared' || state === 'accepted') &&
    (history.newestRevision === undefined || revision > history.newestRevision)
  ) {
    history.newestRevision = revision;
  }
  if (history.newestTopology === undefined || topologyRevision > history.newestTopology)
    history.newestTopology = topologyRevision;
  if (
    collectInvalidations &&
    topologyRevision < history.record.candidate.topologyRevision &&
    !previous.historyInvalidated
  ) {
    if (history.firstOlder === undefined) history.firstOlder = previous;
    else {
      history.otherOlder ??= [];
      history.otherOlder.push(previous);
    }
  }
}

const CANDIDATE_CREDENTIAL_FIELDS = [
  'candidateId',
  'owner',
  'world',
  'generation',
  'entity',
  'physicsEntity',
  'gpuReady',
  'meshBytes',
  'revision',
  'topologyRevision',
  'materialIdentity',
  'meshHandle',
  'fixedStep',
] as const;

const isNonNegativeInt = (value: number): boolean => Number.isInteger(value) && value >= 0;

/** Admission ordering names an object World and a non-negative integer fixed step. */
function isOrdering(ordering: DynamicGeometryOrdering): boolean {
  return (
    ordering !== null &&
    typeof ordering === 'object' &&
    ordering.world !== null &&
    typeof ordering.world === 'object' &&
    isNonNegativeInt(ordering.fixedStep)
  );
}

/**
 * A public candidate is a credential, not a mutable state object. Keep the
 * owner/world check in `current` cheap, then compare every scalar admission
 * fact before a caller can cancel, retire, or inspect another record by
 * copying its candidate id. Geometry payloads stay private to the physical
 * preparation owner; the credential carries no mutable typed arrays.
 */
export function sameCandidateCredential(
  candidate: DynamicGeometryCandidate,
  committed: DynamicGeometryCandidate,
): boolean {
  return CANDIDATE_CREDENTIAL_FIELDS.every((field) => candidate[field] === committed[field]);
}

function validateMesh(mesh: MeshAsset, admitted: boolean): string | undefined {
  if (mesh.kind !== 'mesh') return 'MeshAsset.kind must be mesh';
  if (!(mesh.vertices instanceof Float32Array) || mesh.vertices.length === 0) {
    return 'MeshAsset.vertices must be a non-empty Float32Array';
  }
  // vertices may be interleaved. Attribute layout validation belongs to the
  // mesh producer/residency path; this gate must not assume an xyz-only stride.
  if (
    mesh.indices !== undefined &&
    !(mesh.indices instanceof Uint16Array || mesh.indices instanceof Uint32Array)
  ) {
    return 'MeshAsset.indices must be Uint16Array or Uint32Array';
  }
  if (mesh.submeshes.length === 0)
    return 'MeshAsset.submeshes must contain at least one topology range';
  if (
    mesh.submeshes.some(
      (submesh) =>
        !Number.isSafeInteger(submesh.materialSlot) ||
        submesh.materialSlot < 0 ||
        submesh.materialSlot >= mesh.materialSlots.length,
    )
  ) {
    return 'MeshAsset.materialSlots must cover every referenced materialSlot';
  }
  if (admitted) return undefined;
  const vertices = mesh.vertices;
  // Preserve the native typed-array detached-buffer check for borrowed payloads.
  if (vertices.byteLength === 0) {
    if (vertices.some((value) => !Number.isFinite(value)))
      return 'MeshAsset.vertices must be finite';
  } else {
    if (
      interleavedMeshFiniteFailure(vertices, deriveVertexLayoutProjection(mesh.attributes)) !==
      undefined
    )
      return 'MeshAsset.vertices must be finite';
  }
  return undefined;
}

function meshByteSize(mesh: MeshAsset, renderAttributes?: 'full' | 'packed-rows'): number {
  // Charge the complete private MeshAsset copy, including morph/offline data.
  // This is the same logical-view accounting used by its runtime storage owner.
  // A packed-rows copy does not carry its canonical channel bytes.
  const bytes = assetDataBytes(mesh);
  return renderAttributes === 'packed-rows' && packedRowsEligible(mesh)
    ? bytes - attributeChannelBytes(mesh)
    : bytes;
}

/**
 * Renderer-owned lifecycle for standard MeshAsset candidates. It deliberately
 * has no device, buffer, queue, or frame clock; the host supplies generation
 * and FrameReceipt facts at the boundaries below.
 */
export interface DynamicGeometryLifecycle {
  /** Prepare one complete, byte-bounded roster for atomic admission. */
  prepareCandidates(
    inputs: readonly DynamicGeometryContentInput[],
    generation: number,
  ): Result<readonly DynamicGeometryCandidate[], DynamicGeometryError>;
  prepare(
    input: DynamicGeometryContentInput,
    generation: number,
  ): Result<DynamicGeometryCandidate, DynamicGeometryError>;
  accept(
    candidate: DynamicGeometryCandidate,
    ordering?: DynamicGeometryOrdering,
  ): Result<DynamicGeometryCandidate, DynamicGeometryError>;
  validateCandidates(
    candidates: readonly DynamicGeometryCandidate[],
    ordering: DynamicGeometryOrdering,
  ): Result<void, DynamicGeometryError>;
  acceptCandidates(
    candidates: readonly DynamicGeometryCandidate[],
    ordering: DynamicGeometryOrdering,
  ): Result<readonly DynamicGeometryCandidate[], DynamicGeometryError>;
  cancel(
    candidate: DynamicGeometryCandidate,
    completion?: Promise<unknown>,
  ): Result<void, DynamicGeometryError>;
  retire(candidate: DynamicGeometryCandidate): Result<void, DynamicGeometryError>;
  /** Release the count/byte budget after receipt-bound GPU cleanup completes. */
  finalizeRetirement(candidate: DynamicGeometryCandidate): Result<void, DynamicGeometryError>;
  receipt(candidate: DynamicGeometryCandidate): DynamicGeometryReceipt | undefined;
  publishFrame(
    frame: DynamicGeometryReceipt['frame'],
    world: object,
    fixedStep?: number,
    canPublish?: (candidate: DynamicGeometryCandidate) => boolean,
    recordStageLane?: (
      candidate: DynamicGeometryCandidate,
    ) => DynamicGeometryRecordStageLane | undefined,
  ): readonly DynamicGeometryReceipt[];
  invalidateWorld(world: object, completion?: Promise<unknown>): void;
  invalidateGeneration(generation: number): void;
  inspect(): DynamicGeometryInspection;
  dispose(): void;
}

const disposedFailure = (): Result<never, DynamicGeometryError> =>
  dynamicGeometryFailure('dynamic-geometry-disposed', 'renderer is alive', 'rebuild the Renderer');

const setWorldEntityMetric = (
  byWorld: WeakMap<object, Map<number | undefined, number>>,
  world: object,
  entity: number | undefined,
  value: number,
): void => {
  let map = byWorld.get(world);
  if (map === undefined) {
    map = new Map();
    byWorld.set(world, map);
  }
  map.set(entity, value);
};

const batchFailure = (
  code: DynamicGeometryErrorCode,
  phase: string,
  inputIndex?: number,
  candidate?: DynamicGeometryCandidate,
  detail?: unknown,
): Result<never, DynamicGeometryError> =>
  dynamicGeometryFailure(
    code,
    'all candidates satisfy the current CPU admission contract',
    'fix the item or retain its credential for owner cleanup',
    definedProps({
      candidateId: candidate?.candidateId,
      revision: candidate?.revision,
      actual: definedProps({ phase, inputIndex, candidateId: candidate?.candidateId, detail }),
    }),
  );

const planAcceptance = (
  history: EntityHistory,
  ordering?: DynamicGeometryOrdering,
): CandidateAcceptancePlan => ({
  history,
  accepted: Object.freeze({
    ...history.record.candidate,
    ...definedProps({ fixedStep: ordering?.fixedStep, state: 'accepted' as const }),
  }),
});

/**
 * A prepared transaction cannot be split or combined after its budget is
 * reserved, and one admission names each candidate and entity once.
 */
const batchMembershipFailure = (
  resolved: readonly ResolvedCandidate[],
  completeDeclaredBatch: boolean,
): Result<never, DynamicGeometryError> | undefined => {
  if (resolved.some((entry) => entry.record.batch !== undefined) && !completeDeclaredBatch) {
    return batchFailure('dynamic-geometry-invalid', 'input', undefined, undefined, {
      reason: 'admission must contain the complete declared preparation batch',
    });
  }
  const candidateIndexes = new Map<string, number>();
  const entityIndexes = new Map<object, Map<number | undefined, number>>();
  for (const entry of resolved) {
    const candidateIdIndex = candidateIndexes.get(entry.candidate.candidateId);
    if (candidateIdIndex !== undefined) {
      return batchFailure(
        'dynamic-geometry-invalid',
        'duplicate-item',
        entry.inputIndex,
        entry.candidate,
        { firstInputIndex: candidateIdIndex },
      );
    }
    candidateIndexes.set(entry.candidate.candidateId, entry.inputIndex);
    let indexesByEntity = entityIndexes.get(entry.record.world);
    if (indexesByEntity === undefined) {
      indexesByEntity = new Map<number | undefined, number>();
      entityIndexes.set(entry.record.world, indexesByEntity);
    }
    const entityIndex = indexesByEntity.get(entry.record.candidate.entity);
    if (entityIndex !== undefined) {
      return batchFailure(
        'dynamic-geometry-invalid',
        'duplicate-item',
        entry.inputIndex,
        entry.candidate,
        { firstInputIndex: entityIndex, entity: entry.record.candidate.entity },
      );
    }
    indexesByEntity.set(entry.record.candidate.entity, entry.inputIndex);
  }
  return undefined;
};

/** Members belong to the ordering World and were prepared no later than its fixed step. */
const orderingFailure = (
  resolved: readonly ResolvedCandidate[],
  ordering: DynamicGeometryOrdering,
): Result<never, DynamicGeometryError> | undefined => {
  for (const entry of resolved) {
    if (entry.record.world !== ordering.world) {
      return batchFailure(
        'dynamic-geometry-ordering-required',
        'ordering',
        entry.inputIndex,
        entry.candidate,
        { expectedWorld: entry.record.world, actualWorld: ordering.world },
      );
    }
    const preparedFixedStep = entry.record.candidate.fixedStep;
    if (
      preparedFixedStep !== undefined &&
      (!isNonNegativeInt(preparedFixedStep) || preparedFixedStep > ordering.fixedStep)
    ) {
      return batchFailure(
        'dynamic-geometry-ordering-required',
        'ordering',
        entry.inputIndex,
        entry.candidate,
        { preparedFixedStep, orderingFixedStep: ordering.fixedStep },
      );
    }
  }
  return undefined;
};

/** Revisions must advance past the entity's newest; topology may not regress. */
const revisionFailure = (
  entry: ResolvedCandidate,
  history: EntityHistory,
): Result<never, DynamicGeometryError> | undefined => {
  const { revision, topologyRevision } = entry.record.candidate;
  const fail = (code: 'dynamic-geometry-invalid' | 'dynamic-geometry-stale', detail: unknown) =>
    batchFailure(code, 'revision-topology', entry.inputIndex, entry.candidate, detail);
  if (!isNonNegativeInt(revision)) return fail('dynamic-geometry-invalid', { revision });
  if (history.newestRevision !== undefined && revision <= history.newestRevision)
    return fail('dynamic-geometry-stale', { revision, newestRevision: history.newestRevision });
  if (!isNonNegativeInt(topologyRevision))
    return fail('dynamic-geometry-invalid', { topologyRevision });
  if (history.newestTopology !== undefined && topologyRevision < history.newestTopology)
    return fail('dynamic-geometry-stale', {
      topologyRevision,
      newestTopology: history.newestTopology,
    });
  return undefined;
};

export function createDynamicGeometryLifecycle(
  maxCandidates = 32,
  maxMeshBytes = DEFAULT_DYNAMIC_GEOMETRY_MESH_BUDGET_BYTES,
  options: DynamicGeometryLifecycleOptions = {},
): DynamicGeometryLifecycle {
  const maxRetainedCandidates = options.maxRetainedCandidates ?? maxCandidates;
  const maxCandidateLimit = 4096;
  if (
    !Number.isSafeInteger(maxCandidates) ||
    maxCandidates < 1 ||
    maxCandidates > maxCandidateLimit
  ) {
    throw new RangeError(
      `maxCandidates must be a positive safe integer no greater than ${maxCandidateLimit}`,
    );
  }
  validateDynamicGeometryMeshBudget(maxMeshBytes);
  if (
    !Number.isSafeInteger(maxRetainedCandidates) ||
    maxRetainedCandidates < maxCandidates ||
    maxRetainedCandidates > maxCandidateLimit
  ) {
    throw new RangeError(
      `maxRetainedCandidates must be a safe integer from maxCandidates through ${maxCandidateLimit}`,
    );
  }
  const records = new Map<string, CandidateRecord>();
  const owner = {};
  let sequence = 0;
  let currentGeneration = 0;
  let disposed = false;
  let historyInvalidations = 0;
  let latestRevision: number | undefined;
  let latestFrameId: number | undefined;
  let retired = 0;
  let invalidated = 0;
  let meshBytes = 0;
  const latestRevisionByWorld = new WeakMap<object, Map<number | undefined, number>>();
  const latestTopologyRevisionByWorld = new WeakMap<object, Map<number | undefined, number>>();
  const publishedReceipts = new Map<string, DynamicGeometryReceipt>();

  const current = (candidate: DynamicGeometryCandidate): CandidateRecord | undefined => {
    const record = records.get(candidate.candidateId);
    if (
      record === undefined ||
      candidate.owner !== owner ||
      record.candidate.owner !== candidate.owner ||
      record.candidate.world !== candidate.world ||
      record.candidate.generation !== candidate.generation
    )
      return undefined;
    return record;
  };
  const initialHistory = (record: CandidateRecord): EntityHistory => ({
    record,
    newestRevision: latestRevisionByWorld.get(record.world)?.get(record.candidate.entity),
    newestTopology: latestTopologyRevisionByWorld.get(record.world)?.get(record.candidate.entity),
  });
  const singleHistory = (record: CandidateRecord, collectInvalidations: boolean): EntityHistory => {
    const history = initialHistory(record);
    const {
      world,
      candidate: { entity },
    } = record;
    for (const previous of records.values()) {
      if (previous.world === world && previous.candidate.entity === entity)
        observeEntityHistory(history, previous, collectInvalidations);
    }
    return history;
  };
  const counts: Record<DynamicGeometryCandidateState, number> = {
    prepared: 0,
    accepted: 0,
    published: 0,
    retired: 0,
    cancelled: 0,
  };
  let retainedCandidates = 0;
  const accountState = (
    record: CandidateRecord,
    state: DynamicGeometryCandidateState,
    delta: 1 | -1,
  ): void => {
    counts[state] += delta;
    // All members of a prepared or fence-bound batch share one transient slot.
    if (state === 'accepted' || state === 'published') return;
    if (record.batch === undefined) {
      retainedCandidates += delta;
    } else {
      const previous = record.batch.retained;
      record.batch.retained += delta;
      if (previous === 0 || record.batch.retained === 0) retainedCandidates += delta;
    }
  };
  const transition = (record: CandidateRecord, next: DynamicGeometryCandidate): void => {
    accountState(record, record.candidate.state, -1);
    accountState(record, next.state, 1);
    record.candidate = next;
  };
  const invalidateRecord = (previous: CandidateRecord): void => {
    if (previous.historyInvalidated) return;
    previous.historyInvalidated = true;
    invalidated++;
  };
  const commitAcceptancePlans = (plans: readonly CandidateAcceptancePlan[]): void => {
    for (const plan of plans) transition(plan.history.record, plan.accepted);
    for (const { history, accepted } of plans) {
      if (
        history.newestTopology === undefined ||
        accepted.topologyRevision <= history.newestTopology
      )
        continue;
      historyInvalidations++;
      if (history.firstOlder !== undefined) invalidateRecord(history.firstOlder);
      if (history.otherOlder !== undefined)
        for (const previous of history.otherOlder) invalidateRecord(previous);
    }
  };
  const reserve = (record: CandidateRecord): void => {
    const { candidate, batch } = record;
    records.set(candidate.candidateId, record);
    if (batch !== undefined) batch.size++;
    accountState(record, candidate.state, 1);
    meshBytes += candidate.meshBytes;
  };
  // The reservation (record + mesh bytes) ends here. A deferred release must
  // not drop a newer record that reused the id after its fence was scheduled.
  const release = (id: string, record: CandidateRecord): void => {
    if (records.get(id) !== record) return;
    records.delete(id);
    accountState(record, record.candidate.state, -1);
    meshBytes = Math.max(0, meshBytes - record.candidate.meshBytes);
  };
  const cancelRecord = (
    id: string,
    record: CandidateRecord,
    completion: Promise<unknown> | undefined,
  ): void => {
    transition(record, Object.freeze({ ...record.candidate, state: 'cancelled' as const }));
    if (completion === undefined) release(id, record);
    else {
      const settle = (): void => release(id, record);
      void completion.then(settle, settle);
    }
  };
  /**
   * Complete declared preparation batches may exceed the per-call candidate
   * budget. One admission may name several of them, so a producer can prepare
   * one transaction in bounded slices; every member of each named batch must
   * be present, the union stays within one declared roster bound, and the
   * whole union is still accepted or refused together.
   */
  const isCompleteDeclaredBatch = (candidates: readonly DynamicGeometryCandidate[]): boolean => {
    if (candidates.length === 0 || candidates.length > maxCandidateLimit) return false;
    const members = new Map<PreparationBatch, number>();
    for (const candidate of candidates) {
      const declared =
        candidate?.candidateId === undefined
          ? undefined
          : records.get(candidate.candidateId)?.batch;
      if (declared === undefined) return false;
      members.set(declared, (members.get(declared) ?? 0) + 1);
    }
    for (const [declared, count] of members) if (declared.size !== count) return false;
    return true;
  };
  const budgetFailure = (
    reason: NonNullable<DynamicGeometryErrorDetail['reason']>,
    expected: string,
    hint: string,
    requested: number,
    used: number,
    limit: number,
    actual: unknown,
  ): Result<never, DynamicGeometryError> =>
    dynamicGeometryFailure('dynamic-geometry-budget-exceeded', expected, hint, {
      reason,
      requested,
      used,
      limit,
      pendingFenceCandidates: counts.cancelled + counts.retired,
      actual,
    });
  const resolveOwnedRecord = (
    candidate: DynamicGeometryCandidate,
    notFoundExpected: string,
    notFoundHint: string,
    mismatchExpected: string,
    mismatchHint: string,
    includeCandidateIdOnNotFound = false,
  ): Result<CandidateRecord, DynamicGeometryError> => {
    const record = current(candidate);
    if (record === undefined)
      return dynamicGeometryFailure(
        'dynamic-geometry-candidate-not-found',
        notFoundExpected,
        notFoundHint,
        includeCandidateIdOnNotFound ? { candidateId: candidate.candidateId } : undefined,
      );
    if (!sameCandidateCredential(candidate, record.candidate))
      return dynamicGeometryFailure(
        'dynamic-geometry-receipt-mismatch',
        mismatchExpected,
        mismatchHint,
        { candidateId: candidate.candidateId },
      );
    return ok(record);
  };
  /** Each input must be this lifecycle's current credential for its record. */
  const resolveCredentials = (
    candidates: readonly DynamicGeometryCandidate[],
  ): Result<readonly ResolvedCandidate[], DynamicGeometryError> => {
    const resolved: ResolvedCandidate[] = [];
    for (let inputIndex = 0; inputIndex < candidates.length; inputIndex += 1) {
      const candidate = candidates[inputIndex];
      if (candidate === undefined || candidate === null || typeof candidate !== 'object')
        return batchFailure('dynamic-geometry-candidate-not-found', 'credential', inputIndex);
      const record = current(candidate);
      if (record === undefined)
        return batchFailure(
          'dynamic-geometry-candidate-not-found',
          'credential',
          inputIndex,
          candidate,
        );
      if (!sameCandidateCredential(candidate, record.candidate))
        return batchFailure(
          'dynamic-geometry-receipt-mismatch',
          'credential',
          inputIndex,
          candidate,
        );
      resolved.push({ candidate, record, inputIndex });
    }
    return ok(resolved);
  };
  /** Every member must be a current-generation, prepared, non-stale record. */
  const preparedStateFailure = (
    resolved: readonly ResolvedCandidate[],
  ): Result<never, DynamicGeometryError> | undefined => {
    for (const entry of resolved) {
      if (entry.record.candidate.generation !== currentGeneration) {
        return batchFailure(
          'dynamic-geometry-generation-mismatch',
          'generation',
          entry.inputIndex,
          entry.candidate,
          { activeGeneration: currentGeneration },
        );
      }
    }
    for (const entry of resolved) {
      if (entry.candidate.state !== 'prepared' || entry.record.candidate.state !== 'prepared') {
        return batchFailure(
          'dynamic-geometry-candidate-state',
          'state',
          entry.inputIndex,
          entry.candidate,
          { inputState: entry.candidate.state, recordState: entry.record.candidate.state },
        );
      }
      if (entry.record.historyInvalidated) {
        return batchFailure('dynamic-geometry-stale', 'state', entry.inputIndex, entry.candidate, {
          historyInvalidated: true,
        });
      }
    }
    return undefined;
  };
  /** Plan each member's acceptance; a newer topology invalidates older entity history. */
  const planAcceptances = (
    resolved: readonly ResolvedCandidate[],
    ordering: DynamicGeometryOrdering,
    plans?: CandidateAcceptancePlan[],
  ): Result<void, DynamicGeometryError> => {
    const single = resolved.length === 1 ? resolved[0] : undefined;
    if (single !== undefined) {
      const history = singleHistory(single.record, plans !== undefined);
      const revision = revisionFailure(single, history);
      if (revision !== undefined) return revision;
      plans?.push(planAcceptance(history, ordering));
      return ok(undefined);
    }
    const world = ordering.world;
    const histories = new Map<number | undefined, EntityHistory>();
    for (const { record } of resolved)
      histories.set(record.candidate.entity, initialHistory(record));
    for (const previous of records.values()) {
      if (previous.world !== world) continue;
      const history = histories.get(previous.candidate.entity);
      if (history !== undefined) observeEntityHistory(history, previous, plans !== undefined);
    }
    for (const entry of resolved) {
      const history = histories.get(entry.record.candidate.entity) as EntityHistory;
      const revision = revisionFailure(entry, history);
      if (revision !== undefined) return revision;
      plans?.push(planAcceptance(history, ordering));
    }
    return ok(undefined);
  };
  /** Retained count and reserved mesh bytes must still fit and match the running total. */
  const reservedBudgetFailure = (): Result<never, DynamicGeometryError> | undefined => {
    let reservedBytes = 0;
    for (const record of records.values()) {
      reservedBytes += record.candidate.meshBytes;
    }
    if (retainedCandidates > maxRetainedCandidates) {
      return batchFailure('dynamic-geometry-budget-exceeded', 'budget', undefined, undefined, {
        reason: 'retained-count',
        requested: 0,
        used: retainedCandidates,
        limit: maxRetainedCandidates,
        pendingFenceCandidates: counts.cancelled + counts.retired,
      });
    }
    if (
      !Number.isSafeInteger(reservedBytes) ||
      reservedBytes !== meshBytes ||
      reservedBytes > maxMeshBytes
    ) {
      return batchFailure('dynamic-geometry-budget-exceeded', 'budget', undefined, undefined, {
        reservedCount: retainedCandidates,
        reservedBytes,
        meshBytes,
        maxCandidates,
        maxMeshBytes,
      });
    }
    return undefined;
  };

  const planCandidates = (
    candidates: readonly DynamicGeometryCandidate[],
    ordering: DynamicGeometryOrdering,
    plans?: CandidateAcceptancePlan[],
  ): Result<void, DynamicGeometryError> => {
    if (disposed) return disposedFailure();
    if (!Array.isArray(candidates) || candidates.length === 0)
      return batchFailure('dynamic-geometry-invalid', 'input', undefined, undefined, {
        candidateCount: Array.isArray(candidates) ? candidates.length : undefined,
      });
    const completeDeclaredBatch = isCompleteDeclaredBatch(candidates);
    if (candidates.length > maxCandidates && !completeDeclaredBatch)
      return budgetFailure(
        'batch-count',
        'candidate batch remains within the bounded renderer budget',
        'split the batch before preparing its candidates',
        candidates.length,
        candidates.length,
        maxCandidates,
        { candidateCount: candidates.length, maxCandidates, retainedCandidates },
      );
    if (!isOrdering(ordering))
      return batchFailure(
        'dynamic-geometry-ordering-required',
        'ordering',
        undefined,
        undefined,
        ordering,
      );
    const resolved = resolveCredentials(candidates);
    if (!resolved.ok) return resolved;
    const rejected =
      batchMembershipFailure(resolved.value, completeDeclaredBatch) ??
      preparedStateFailure(resolved.value) ??
      orderingFailure(resolved.value, ordering);
    if (rejected !== undefined) return rejected;
    const checked = planAcceptances(resolved.value, ordering, plans);
    return checked.ok ? (reservedBudgetFailure() ?? checked) : checked;
  };

  const prepare = (
    input: DynamicGeometryContentInput,
    generation: number,
    batch?: PreparationBatch,
  ): Result<DynamicGeometryCandidate, DynamicGeometryError> => {
    if (disposed) return disposedFailure();
    if (input.world === null || typeof input.world !== 'object')
      return dynamicGeometryFailure(
        'dynamic-geometry-world-not-attached',
        'candidate belongs to an attached World',
        'attach the World before preparing geometry',
      );
    if (!isNonNegativeInt(input.revision))
      return dynamicGeometryFailure(
        'dynamic-geometry-invalid',
        'geometry revision is a non-negative integer',
        'advance the consumer revision monotonically',
        { revision: input.revision },
      );
    const topologyRevision = input.topologyRevision ?? input.revision;
    if (!isNonNegativeInt(topologyRevision))
      return dynamicGeometryFailure(
        'dynamic-geometry-invalid',
        'topology revision is a non-negative integer',
        'correct the topology revision and prepare geometry again',
        { revision: input.revision, actual: { topologyRevision } },
      );
    if (generation !== currentGeneration && currentGeneration !== 0)
      return dynamicGeometryFailure(
        'dynamic-geometry-generation-mismatch',
        'candidate uses the active renderer generation',
        'discard stale generation work and prepare again',
        { generation, actual: currentGeneration },
      );
    if ((batch === undefined || batch.size === 0) && retainedCandidates >= maxRetainedCandidates)
      return budgetFailure(
        'retained-count',
        'candidate count remains within the bounded renderer budget',
        'cancel or retire an earlier candidate before retrying',
        1,
        retainedCandidates,
        maxRetainedCandidates,
        retainedCandidates,
      );
    const invalid = validateMesh(input.mesh, input.admittedMesh === true);
    if (invalid !== undefined)
      return dynamicGeometryFailure(
        'dynamic-geometry-invalid',
        'MeshAsset satisfies the standard geometry contract',
        invalid,
      );
    const candidateBytes = meshByteSize(input.mesh, input.renderAttributes);
    if (
      !Number.isSafeInteger(candidateBytes) ||
      candidateBytes < 0 ||
      meshBytes > maxMeshBytes - candidateBytes
    )
      return budgetFailure(
        'mesh-bytes',
        'candidate mesh bytes remain within the bounded renderer resource budget',
        'cancel or retire an earlier candidate before retrying',
        candidateBytes,
        meshBytes,
        maxMeshBytes,
        { meshBytes, candidateBytes, maxMeshBytes },
      );
    const candidateId = `mesh:${generation}:${++sequence}:${input.revision}`;
    const candidate: DynamicGeometryCandidate = Object.freeze(
      definedProps({
        candidateId,
        generation,
        owner,
        world: input.world,
        entity: input.entity,
        physicsEntity: input.physicsEntity,
        gpuReady: input.meshHandle !== undefined,
        meshBytes: candidateBytes,
        revision: input.revision,
        topologyRevision,
        materialIdentity: input.materialIdentity,
        meshHandle: input.meshHandle,
        fixedStep: input.fixedStep,
        state: 'prepared' as const,
      }),
    );
    const record: CandidateRecord = definedProps({
      world: input.world,
      candidate,
      historyInvalidated: false,
      batch,
    });
    reserve(record);
    currentGeneration = generation;
    return ok(candidate);
  };
  return {
    prepare,
    prepareCandidates(inputs, generation) {
      if (!Array.isArray(inputs) || inputs.length === 0 || inputs.length > maxCandidateLimit)
        return dynamicGeometryFailure(
          'dynamic-geometry-budget-exceeded',
          `one declared preparation has from 1 through ${maxCandidateLimit} members`,
          'submit a complete bounded roster',
          {
            reason: 'batch-count',
            ...(Array.isArray(inputs) ? { requested: inputs.length } : {}),
            limit: maxCandidateLimit,
          },
        );
      const world = inputs[0]?.world;
      const entities = new Set<number | undefined>();
      for (const input of inputs) {
        if (input.world !== world || entities.has(input.entity))
          return dynamicGeometryFailure(
            'dynamic-geometry-invalid',
            'one declared preparation has distinct entities in one World',
            'submit each entity exactly once in the complete World transaction',
          );
        entities.add(input.entity);
      }
      const batch: PreparationBatch = { size: 0, retained: 0 };
      const candidates: DynamicGeometryCandidate[] = [];
      const previousGeneration = currentGeneration;
      for (const input of inputs) {
        const result = prepare(input, generation, batch);
        if (!result.ok) {
          for (const { candidateId: id } of candidates) {
            const record = records.get(id);
            if (record !== undefined) release(id, record);
          }
          currentGeneration = previousGeneration;
          return result;
        }
        candidates.push(result.value);
      }
      return ok(Object.freeze(candidates));
    },
    validateCandidates: (candidates, ordering) => planCandidates(candidates, ordering),
    acceptCandidates(candidates, ordering) {
      const plans: CandidateAcceptancePlan[] = [];
      const checked = planCandidates(candidates, ordering, plans);
      if (!checked.ok) return err(checked.error);
      const accepted = Object.freeze(plans.map((plan) => plan.accepted));
      commitAcceptancePlans(plans);
      return ok(accepted);
    },
    accept(candidate, ordering) {
      if (disposed) return disposedFailure();
      const idDetail = { candidateId: candidate.candidateId };
      const record = current(candidate);
      if (record === undefined)
        return dynamicGeometryFailure(
          'dynamic-geometry-candidate-not-found',
          'candidate is owned by this renderer',
          'discard the stale credential',
        );
      if (record.batch !== undefined && record.batch.size !== 1)
        return dynamicGeometryFailure(
          'dynamic-geometry-invalid',
          'admission contains the complete declared preparation batch',
          'accept every prepared member together',
        );
      if (candidate.generation !== currentGeneration)
        return dynamicGeometryFailure(
          'dynamic-geometry-generation-mismatch',
          'candidate generation matches the active renderer generation',
          'prepare against the current renderer generation',
          idDetail,
        );
      if (record.candidate.state !== 'prepared')
        return dynamicGeometryFailure(
          'dynamic-geometry-candidate-state',
          'candidate is prepared exactly once before acceptance',
          'retain the accepted or published receipt',
          idDetail,
        );
      if (!sameCandidateCredential(candidate, record.candidate))
        return dynamicGeometryFailure(
          'dynamic-geometry-receipt-mismatch',
          'acceptance uses the exact prepared candidate credential',
          'discard the altered credential and use the value returned by prepare',
          idDetail,
        );
      if (
        ordering !== undefined &&
        (ordering.world !== record.world || !isNonNegativeInt(ordering.fixedStep))
      )
        return dynamicGeometryFailure(
          'dynamic-geometry-ordering-required',
          'acceptance ordering names the candidate World and a non-negative fixed step',
          'submit the PhysicsWorld publication ordering for the same attached World',
          { ...idDetail, actual: ordering },
        );
      const history = singleHistory(record, true);
      if (
        (history.newestRevision !== undefined &&
          record.candidate.revision <= history.newestRevision) ||
        (history.newestTopology !== undefined &&
          record.candidate.topologyRevision < history.newestTopology)
      )
        return dynamicGeometryFailure(
          'dynamic-geometry-stale',
          'accepted revision and topology are not older than active geometry history',
          'advance topology revision before accepting a replacement candidate',
          idDetail,
        );
      const plan = planAcceptance(history, ordering);
      commitAcceptancePlans([plan]);
      return ok(plan.accepted);
    },
    cancel(candidate, completion) {
      const owned = resolveOwnedRecord(
        candidate,
        'candidate is owned by this renderer',
        'discard the stale credential',
        'cancellation uses the exact prepared candidate credential',
        'discard the altered credential and use the value returned by prepare',
      );
      if (!owned.ok) return owned;
      const { state } = owned.value.candidate;
      if (state !== 'prepared' && state !== 'accepted')
        return dynamicGeometryFailure(
          'dynamic-geometry-candidate-state',
          'only prepared or accepted geometry can be cancelled once',
          'retire published geometry or await the existing terminal cleanup',
        );
      cancelRecord(candidate.candidateId, owned.value, completion);
      return ok(undefined);
    },
    retire(candidate) {
      const owned = resolveOwnedRecord(
        candidate,
        'retirement uses a published candidate owned by this renderer',
        'discard the stale credential and do not evict any unrelated mesh',
        'retirement uses the exact published candidate credential',
        'discard the altered credential and use the value returned by publish',
        true,
      );
      if (!owned.ok) return owned;
      if (owned.value.candidate.state !== 'published')
        return dynamicGeometryFailure(
          'dynamic-geometry-candidate-state',
          'only published geometry can enter receipt-bound retirement',
          'publish the candidate from a submitted frame first',
        );
      transition(
        owned.value,
        Object.freeze({ ...owned.value.candidate, state: 'retired' as const }),
      );
      publishedReceipts.delete(candidate.candidateId);
      retired += 1;
      return ok(undefined);
    },
    finalizeRetirement(candidate) {
      const owned = resolveOwnedRecord(
        candidate,
        'retirement finalization uses a candidate retained by this lifecycle',
        'discard the stale credential or finish the current receipt-bound retirement',
        'retirement finalization uses the exact published candidate credential',
        'discard the altered credential and use the value returned by publication',
      );
      if (!owned.ok) return owned;
      if (owned.value.candidate.state !== 'retired')
        return dynamicGeometryFailure(
          'dynamic-geometry-candidate-state',
          'only a retired candidate can release its deferred budget',
          'retire the published candidate before finalizing its receipt-bound cleanup',
          { candidateId: candidate.candidateId },
        );
      release(candidate.candidateId, owned.value);
      return ok(undefined);
    },
    publishFrame(frame, world, fixedStep, canPublish, recordStageLane) {
      if (disposed || frame.deviceGeneration !== currentGeneration) return [];
      const receipts: DynamicGeometryReceipt[] = [];
      let sharedFrame: DynamicGeometryReceipt['frame'] | undefined;
      let frameChecked = false;
      for (const record of records.values()) {
        const canRepeatPublished =
          record.candidate.state === 'published' &&
          // Attached Renderer publication revalidates the entity binding in
          // `canPublish`, so a history-invalidated candidate can still record
          // a real draw for its live entity. Detached lifecycle publication
          // remains one-shot once that history is invalidated.
          (canPublish !== undefined || !record.historyInvalidated);
        if (record.candidate.state !== 'accepted' && !canRepeatPublished) continue;
        if (record.world !== world) continue;
        if (
          record.candidate.fixedStep !== undefined &&
          (fixedStep === undefined || record.candidate.fixedStep > fixedStep)
        )
          continue;
        if (canPublish !== undefined && !canPublish(record.candidate)) continue;
        const consumedLane =
          canPublish === undefined ? undefined : recordStageLane?.(record.candidate);
        if (!frameChecked) {
          sharedFrame = sharedFrameSnapshot(frame);
          frameChecked = true;
        }
        if (record.candidate.state !== 'published')
          transition(record, Object.freeze({ ...record.candidate, state: 'published' as const }));
        const receipt = Object.freeze(
          definedProps({
            candidateId: record.candidate.candidateId,
            generation: record.candidate.generation,
            revision: record.candidate.revision,
            topologyRevision: record.candidate.topologyRevision,
            fixedStep: record.candidate.fixedStep,
            frameId: frame.frameId,
            deviceGeneration: frame.deviceGeneration,
            recordStageConsumed: canPublish !== undefined,
            recordStageLane: consumedLane,
            publicationFixedStep: fixedStep,
            frame: sharedFrame ?? Object.freeze({ ...frame }),
          }),
        );
        receipts.push(receipt);
        publishedReceipts.set(record.candidate.candidateId, receipt);
        latestRevision = record.candidate.revision;
        latestFrameId = frame.frameId;
        setWorldEntityMetric(
          latestRevisionByWorld,
          record.world,
          record.candidate.entity,
          record.candidate.revision,
        );
        setWorldEntityMetric(
          latestTopologyRevisionByWorld,
          record.world,
          record.candidate.entity,
          record.candidate.topologyRevision,
        );
      }
      return receipts;
    },
    invalidateWorld(world, completion) {
      for (const [id, record] of records) {
        if (record.world !== world) continue;
        // An earlier terminal operation already owns this reservation's fence.
        if (record.candidate.state === 'cancelled' || record.candidate.state === 'retired')
          continue;
        publishedReceipts.delete(id);
        cancelRecord(id, record, completion);
        invalidated += 1;
      }
      latestRevisionByWorld.delete(world);
      latestTopologyRevisionByWorld.delete(world);
    },
    invalidateGeneration(generation) {
      if (generation === currentGeneration) return;
      currentGeneration = generation;
      const invalidatedWorlds = new Set<object>();
      for (const [id, record] of records) {
        if (record.candidate.generation !== generation) {
          release(id, record);
          publishedReceipts.delete(id);
          invalidatedWorlds.add(record.world);
          invalidated += 1;
        }
      }
      for (const world of invalidatedWorlds) {
        latestRevisionByWorld.delete(world);
        latestTopologyRevisionByWorld.delete(world);
      }
    },
    receipt(candidate) {
      const receipt = publishedReceipts.get(candidate.candidateId);
      const record = records.get(candidate.candidateId);
      if (record === undefined || !sameCandidateCredential(candidate, record.candidate)) {
        return undefined;
      }
      return receipt?.generation === candidate.generation ? receipt : undefined;
    },
    inspect() {
      return Object.freeze({
        generation: currentGeneration,
        prepared: counts.prepared,
        accepted: counts.accepted,
        published: counts.published,
        retired,
        ...(latestRevision === undefined ? {} : { latestRevision }),
        ...(latestFrameId === undefined ? {} : { latestFrameId }),
        historyInvalidations,
        invalidated,
        meshBytes,
        maxMeshBytes,
      });
    },
    dispose() {
      disposed = true;
      records.clear();
      for (const state of Object.keys(counts) as DynamicGeometryCandidateState[]) counts[state] = 0;
      retainedCandidates = 0;
      publishedReceipts.clear();
      meshBytes = 0;
    },
  };
}
