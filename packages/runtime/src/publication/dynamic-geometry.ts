import { assetDataBytes } from '@forgeax/engine-assets-runtime/internal';
import {
  deriveVertexLayoutProjection,
  interleavedMeshFiniteFailure,
} from '@forgeax/engine-geometry';
import {
  type DynamicGeometryCandidate,
  DynamicGeometryError,
  type DynamicGeometryOrdering,
  type DynamicGeometryPrepareInput,
  type DynamicGeometryReceipt,
  MeshResidencyError,
  type PreparedMeshResidency,
  validateDynamicGeometryMeshBudget,
} from '@forgeax/engine-render';
import {
  cancelledDynamicGeometryPreparation,
  DEFAULT_DYNAMIC_GEOMETRY_MESH_BUDGET_BYTES,
  type DynamicGeometryCandidateState,
  type DynamicGeometryContentInput,
  type DynamicGeometryErrorCode,
  type DynamicGeometryErrorDetail,
  type DynamicGeometryInspection,
  type DynamicGeometryLifecycleOptions,
  type DynamicGeometryRecordStageLane,
  definedProps,
  dynamicGeometryFailure,
  type MeshResidencyErrorCode,
  sameCandidateCredential,
} from '@forgeax/engine-render/internal';
import { err, type MeshAsset, ok, type Result } from '@forgeax/engine-types';
import { attributeChannelBytes, packedRowsEligible } from './record';

export {
  cancelledDynamicGeometryPreparation,
  type DynamicGeometryCandidate,
  type DynamicGeometryCandidateState,
  type DynamicGeometryContentInput,
  DynamicGeometryError,
  type DynamicGeometryErrorCode,
  type DynamicGeometryErrorDetail,
  type DynamicGeometryInspection,
  type DynamicGeometryLifecycleOptions,
  type DynamicGeometryOrdering,
  type DynamicGeometryPrepareInput,
  type DynamicGeometryReceipt,
  type DynamicGeometryRecordStageLane,
  dynamicGeometryFailure,
  MeshResidencyError,
  type MeshResidencyErrorCode,
  type PreparedMeshResidency,
  sameCandidateCredential,
};

const dgFail = (
  code: DynamicGeometryErrorCode,
  detail?: Omit<DynamicGeometryErrorDetail, 'code'>,
) => dynamicGeometryFailure(code, code, code, detail);
const isNat = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;
function validateMesh(m: MeshAsset, admitted: boolean): string | undefined {
  if (m.kind !== 'mesh' || !(m.vertices instanceof Float32Array) || m.vertices.length === 0)
    return 'invalid vertices';
  if (
    m.indices !== undefined &&
    !(m.indices instanceof Uint16Array || m.indices instanceof Uint32Array)
  )
    return 'invalid indices';
  if (
    m.submeshes.length === 0 ||
    m.submeshes.some(
      (s) =>
        !Number.isSafeInteger(s.materialSlot) ||
        s.materialSlot < 0 ||
        s.materialSlot >= m.materialSlots.length,
    )
  )
    return 'invalid submeshes';
  if (!admitted) {
    const bad =
      m.vertices.byteLength === 0
        ? m.vertices.some((v) => !Number.isFinite(v))
        : interleavedMeshFiniteFailure(m.vertices, deriveVertexLayoutProjection(m.attributes)) !==
          undefined;
    if (bad) return 'non-finite vertices';
  }
  return undefined;
}
export type DynamicGeometryLifecycle = {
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
  finalizeRetirement(candidate: DynamicGeometryCandidate): Result<void, DynamicGeometryError>;
  receipt(candidate: DynamicGeometryCandidate): DynamicGeometryReceipt | undefined;
  publishFrame(
    frame: DynamicGeometryReceipt['frame'],
    world: object,
    fixedStep?: number,
    canPublish?: (c: DynamicGeometryCandidate) => boolean,
    lane?: (c: DynamicGeometryCandidate) => DynamicGeometryRecordStageLane | undefined,
  ): readonly DynamicGeometryReceipt[];
  invalidateWorld(world: object, completion?: Promise<unknown>): void;
  invalidateGeneration(generation: number): void;
  inspect(): DynamicGeometryInspection;
  dispose(): void;
};
type Batch = Record<'size' | 'retained', number>;
type Rec = {
  readonly batch?: Batch;
  readonly world: object;
  candidate: DynamicGeometryCandidate;
  historyInvalidated: boolean;
};
export function createDynamicGeometryLifecycle(
  maxCandidates = 32,
  maxMeshBytes = DEFAULT_DYNAMIC_GEOMETRY_MESH_BUDGET_BYTES,
  options: DynamicGeometryLifecycleOptions = {},
): DynamicGeometryLifecycle {
  const maxRet = options.maxRetainedCandidates ?? maxCandidates;
  if (!Number.isSafeInteger(maxCandidates) || maxCandidates < 1 || maxCandidates > 4096)
    throw new RangeError('invalid maxCandidates');
  validateDynamicGeometryMeshBudget(maxMeshBytes);
  if (!Number.isSafeInteger(maxRet) || maxRet < maxCandidates || maxRet > 4096)
    throw new RangeError('invalid maxRetainedCandidates');
  const records = new Map<string, Rec>(),
    receipts = new Map<string, DynamicGeometryReceipt>(),
    owner = {};
  const revByWorld = new WeakMap<object, Map<number | undefined, number>>(),
    topoByWorld = new WeakMap<object, Map<number | undefined, number>>();
  const counts: Record<DynamicGeometryCandidateState, number> = {
    prepared: 0,
    accepted: 0,
    published: 0,
    retired: 0,
    cancelled: 0,
  };
  let seq = 0,
    curGen = 0,
    disposed = false,
    histInv = 0,
    latestRev: number | undefined,
    latestFid: number | undefined,
    retiredTotal = 0,
    invTotal = 0,
    meshBytes = 0,
    retCount = 0;
  const setMetric = (
    wm: WeakMap<object, Map<number | undefined, number>>,
    w: object,
    e: number | undefined,
    v: number,
  ) => {
    let m = wm.get(w);
    if (!m) {
      m = new Map();
      wm.set(w, m);
    }
    m.set(e, v);
  };
  const curRec = (c: DynamicGeometryCandidate) => {
    const r = records.get(c.candidateId);
    return r &&
      c.owner === owner &&
      r.candidate.owner === owner &&
      r.world === c.world &&
      r.candidate.generation === c.generation
      ? r
      : undefined;
  };
  const acct = (r: Rec, st: DynamicGeometryCandidateState, d: 1 | -1) => {
    counts[st] += d;
    if (st === 'accepted' || st === 'published') return;
    if (!r.batch) retCount += d;
    else {
      const p = r.batch.retained;
      r.batch.retained += d;
      if (p === 0 || r.batch.retained === 0) retCount += d;
    }
  };
  const trans = (r: Rec, next: DynamicGeometryCandidate) => {
    acct(r, r.candidate.state, -1);
    acct(r, next.state, 1);
    r.candidate = next;
  };
  const release = (id: string, r: Rec) => {
    if (records.get(id) === r) {
      records.delete(id);
      acct(r, r.candidate.state, -1);
      meshBytes = Math.max(0, meshBytes - r.candidate.meshBytes);
    }
  };
  const cancelRec = (id: string, r: Rec, comp?: Promise<unknown>) => {
    trans(r, Object.freeze({ ...r.candidate, state: 'cancelled' as const }));
    if (!comp) release(id, r);
    else
      void comp.then(
        () => release(id, r),
        () => release(id, r),
      );
  };
  const owned = (
    c: DynamicGeometryCandidate,
    withId = false,
  ): Result<Rec, DynamicGeometryError> => {
    const r = curRec(c);
    return !r
      ? dgFail(
          'dynamic-geometry-candidate-not-found',
          withId ? { candidateId: c.candidateId } : undefined,
        )
      : sameCandidateCredential(c, r.candidate)
        ? ok(r)
        : dgFail('dynamic-geometry-receipt-mismatch', { candidateId: c.candidateId });
  };
  const entityHistory = (r: Rec) => {
    let newestRev = revByWorld.get(r.world)?.get(r.candidate.entity),
      newestTopo = topoByWorld.get(r.world)?.get(r.candidate.entity);
    const older: Rec[] = [];
    for (const p of records.values()) {
      if (p === r || p.world !== r.world || p.candidate.entity !== r.candidate.entity) continue;
      if (
        (p.candidate.state === 'prepared' || p.candidate.state === 'accepted') &&
        (newestRev === undefined || p.candidate.revision > newestRev)
      )
        newestRev = p.candidate.revision;
      if (newestTopo === undefined || p.candidate.topologyRevision > newestTopo)
        newestTopo = p.candidate.topologyRevision;
      if (p.candidate.topologyRevision < r.candidate.topologyRevision && !p.historyInvalidated)
        older.push(p);
    }
    return { r, newestRev, newestTopo, older };
  };
  const commitHistories = (
    items: { h: ReturnType<typeof entityHistory>; acc: DynamicGeometryCandidate }[],
  ) => {
    for (const it of items) trans(it.h.r, it.acc);
    for (const { h, acc } of items) {
      if (h.newestTopo === undefined || acc.topologyRevision <= h.newestTopo) continue;
      histInv++;
      for (const p of h.older)
        if (!p.historyInvalidated) {
          p.historyInvalidated = true;
          invTotal++;
        }
    }
  };
  const validateBatchRecords = (
    res: readonly Rec[],
    batchCounts: ReadonlyMap<Batch, number>,
    seenIds: Set<string>,
    seenEnts: Set<number | undefined>,
    ord: DynamicGeometryOrdering,
  ): Result<void, DynamicGeometryError> => {
    // A complete prepared group owns one retained slot. The record check below
    // still rejects mixed, duplicate and incomplete groups before any transition.
    if (res.length > maxCandidates && batchCounts.size === 0)
      return dgFail('dynamic-geometry-budget-exceeded', {
        reason: 'batch-count',
        requested: res.length,
        limit: maxCandidates,
      });
    if (
      res.some((r) => r.batch !== undefined) &&
      (res.some((r) => !r.batch) || [...batchCounts].some(([b, n]) => b.size !== n))
    )
      return dgFail('dynamic-geometry-invalid');
    for (const r of res) {
      if (seenIds.has(r.candidate.candidateId) || seenEnts.has(r.candidate.entity))
        return dgFail('dynamic-geometry-invalid');
      seenIds.add(r.candidate.candidateId);
      seenEnts.add(r.candidate.entity);
      if (r.candidate.generation !== curGen) return dgFail('dynamic-geometry-generation-mismatch');
      if (r.candidate.state !== 'prepared') return dgFail('dynamic-geometry-candidate-state');
      if (r.historyInvalidated) return dgFail('dynamic-geometry-stale');
      const badStep =
        r.candidate.fixedStep !== undefined &&
        (!isNat(r.candidate.fixedStep) || r.candidate.fixedStep > ord.fixedStep);
      if (r.world !== ord.world || badStep) return dgFail('dynamic-geometry-ordering-required');
    }
    return ok(undefined);
  };
  const checkBatchEnvelope = (
    cands: readonly DynamicGeometryCandidate[],
    ord: DynamicGeometryOrdering,
  ): Result<void, DynamicGeometryError> => {
    if (disposed) return dgFail('dynamic-geometry-disposed');
    if (!Array.isArray(cands) || cands.length === 0 || cands.length > 4096 || retCount > maxRet)
      return dgFail('dynamic-geometry-budget-exceeded', {
        reason: 'batch-count',
        limit: maxCandidates,
      });
    if (
      !ord ||
      typeof ord !== 'object' ||
      !ord.world ||
      typeof ord.world !== 'object' ||
      !isNat(ord.fixedStep)
    )
      return dgFail('dynamic-geometry-ordering-required');
    return ok(undefined);
  };
  const planBatch = (
    cands: readonly DynamicGeometryCandidate[],
    ord: DynamicGeometryOrdering,
    out?: { h: ReturnType<typeof entityHistory>; acc: DynamicGeometryCandidate }[],
  ): Result<void, DynamicGeometryError> => {
    const envCheck = checkBatchEnvelope(cands, ord);
    if (!envCheck.ok) return envCheck;
    const res: Rec[] = [],
      seenIds = new Set<string>(),
      seenEnts = new Set<number | undefined>(),
      batchCounts = new Map<Batch, number>();
    for (const c of cands) {
      if (!c || typeof c !== 'object') return dgFail('dynamic-geometry-candidate-not-found');
      const r = curRec(c);
      if (!r) return dgFail('dynamic-geometry-candidate-not-found', { candidateId: c.candidateId });
      if (!sameCandidateCredential(c, r.candidate))
        return dgFail('dynamic-geometry-receipt-mismatch', { candidateId: c.candidateId });
      if (r.batch) batchCounts.set(r.batch, (batchCounts.get(r.batch) ?? 0) + 1);
      res.push(r);
    }
    const recCheck = validateBatchRecords(res, batchCounts, seenIds, seenEnts, ord);
    if (!recCheck.ok) return recCheck;
    let totalBytes = 0;
    for (const r of records.values()) totalBytes += r.candidate.meshBytes;
    for (const r of res) {
      const h = entityHistory(r);
      if (!isNat(r.candidate.revision) || !isNat(r.candidate.topologyRevision))
        return dgFail('dynamic-geometry-invalid');
      if (
        (h.newestRev !== undefined && r.candidate.revision <= h.newestRev) ||
        (h.newestTopo !== undefined && r.candidate.topologyRevision < h.newestTopo)
      )
        return dgFail('dynamic-geometry-stale');
      out?.push({
        h,
        acc: Object.freeze({
          ...r.candidate,
          fixedStep: ord.fixedStep,
          state: 'accepted' as const,
        }),
      });
    }
    return retCount > maxRet || totalBytes > maxMeshBytes
      ? dgFail('dynamic-geometry-budget-exceeded')
      : ok(undefined);
  };
  const prepareOne = (
    inp: DynamicGeometryContentInput,
    gen: number,
    batch?: Batch,
  ): Result<DynamicGeometryCandidate, DynamicGeometryError> => {
    if (disposed) return dgFail('dynamic-geometry-disposed');
    if (!inp.world || typeof inp.world !== 'object')
      return dgFail('dynamic-geometry-world-not-attached');
    const topo = inp.topologyRevision ?? inp.revision;
    if (!isNat(inp.revision) || !isNat(topo))
      return dgFail('dynamic-geometry-invalid', { revision: inp.revision });
    if (gen !== curGen && curGen !== 0)
      return dgFail('dynamic-geometry-generation-mismatch', { generation: gen, actual: curGen });
    if ((!batch || batch.size === 0) && retCount >= maxRet)
      return dgFail('dynamic-geometry-budget-exceeded', {
        reason: 'retained-count',
        requested: 1,
        used: retCount,
        actual: retCount,
        limit: maxRet,
        pendingFenceCandidates: counts.cancelled + counts.retired,
      });
    if (validateMesh(inp.mesh, inp.admittedMesh === true))
      return dgFail('dynamic-geometry-invalid');
    const rawBytes = assetDataBytes(inp.mesh);
    const bytes =
      inp.renderAttributes === 'packed-rows' && packedRowsEligible(inp.mesh)
        ? rawBytes - attributeChannelBytes(inp.mesh)
        : rawBytes;
    if (!Number.isSafeInteger(bytes) || bytes < 0 || meshBytes > maxMeshBytes - bytes)
      return dgFail('dynamic-geometry-budget-exceeded', {
        reason: 'mesh-bytes',
        requested: bytes,
        used: meshBytes,
        actual: { meshBytes, candidateBytes: bytes, maxMeshBytes },
        limit: maxMeshBytes,
        pendingFenceCandidates: counts.cancelled + counts.retired,
      });
    const cand: DynamicGeometryCandidate = Object.freeze(
      definedProps({
        candidateId: `mesh:${gen}:${++seq}:${inp.revision}`,
        generation: gen,
        owner,
        world: inp.world,
        entity: inp.entity,
        physicsEntity: inp.physicsEntity,
        gpuReady: inp.meshHandle !== undefined,
        meshBytes: bytes,
        revision: inp.revision,
        topologyRevision: topo,
        materialIdentity: inp.materialIdentity,
        meshHandle: inp.meshHandle,
        fixedStep: inp.fixedStep,
        state: 'prepared' as const,
      }),
    );
    const rec: Rec = definedProps({
      world: inp.world,
      candidate: cand,
      historyInvalidated: false,
      batch,
    });
    records.set(cand.candidateId, rec);
    if (batch) batch.size++;
    acct(rec, 'prepared', 1);
    meshBytes += bytes;
    curGen = gen;
    return ok(cand);
  };
  return {
    prepare: (inp, gen) => prepareOne(inp, gen),
    prepareCandidates(inputs, gen) {
      if (!Array.isArray(inputs) || inputs.length === 0 || inputs.length > 4096)
        return dgFail('dynamic-geometry-budget-exceeded', {
          reason: 'batch-count',
          ...(Array.isArray(inputs) ? { requested: inputs.length } : {}),
          limit: 4096,
        });
      const w = inputs[0]?.world,
        ents = new Set<number | undefined>();
      for (const i of inputs) {
        if (i.world !== w || ents.has(i.entity)) return dgFail('dynamic-geometry-invalid');
        ents.add(i.entity);
      }
      const batch: Batch = { size: 0, retained: 0 },
        out: DynamicGeometryCandidate[] = [],
        prevGen = curGen;
      for (const i of inputs) {
        const r = prepareOne(i, gen, batch);
        if (!r.ok) {
          for (const c of out) {
            const rec = records.get(c.candidateId);
            if (rec) release(c.candidateId, rec);
          }
          curGen = prevGen;
          return r;
        }
        out.push(r.value);
      }
      return ok(Object.freeze(out));
    },
    validateCandidates: (c, o) => planBatch(c, o),
    acceptCandidates(c, o) {
      const plans: { h: ReturnType<typeof entityHistory>; acc: DynamicGeometryCandidate }[] = [];
      const chk = planBatch(c, o, plans);
      if (!chk.ok) return err(chk.error);
      commitHistories(plans);
      return ok(Object.freeze(plans.map((p) => p.acc)));
    },
    accept(c, ord) {
      if (disposed) return dgFail('dynamic-geometry-disposed');
      const idDet = { candidateId: c.candidateId },
        r = curRec(c);
      if (!r) return dgFail('dynamic-geometry-candidate-not-found');
      if (r.batch && r.batch.size !== 1) return dgFail('dynamic-geometry-invalid');
      if (c.generation !== curGen) return dgFail('dynamic-geometry-generation-mismatch', idDet);
      if (r.candidate.state !== 'prepared')
        return dgFail('dynamic-geometry-candidate-state', idDet);
      if (!sameCandidateCredential(c, r.candidate))
        return dgFail('dynamic-geometry-receipt-mismatch', idDet);
      if (ord !== undefined && (ord.world !== r.world || !isNat(ord.fixedStep)))
        return dgFail('dynamic-geometry-ordering-required', { ...idDet, actual: ord });
      const h = entityHistory(r);
      if (
        (h.newestRev !== undefined && r.candidate.revision <= h.newestRev) ||
        (h.newestTopo !== undefined && r.candidate.topologyRevision < h.newestTopo)
      )
        return dgFail('dynamic-geometry-stale', idDet);
      const acc = Object.freeze({
        ...r.candidate,
        ...definedProps({ fixedStep: ord?.fixedStep, state: 'accepted' as const }),
      });
      commitHistories([{ h, acc }]);
      return ok(acc);
    },
    cancel(c, comp) {
      const r = owned(c);
      if (!r.ok) return r;
      if (r.value.candidate.state !== 'prepared' && r.value.candidate.state !== 'accepted')
        return dgFail('dynamic-geometry-candidate-state');
      cancelRec(c.candidateId, r.value, comp);
      return ok(undefined);
    },
    retire(c) {
      const r = owned(c, true);
      if (!r.ok) return r;
      if (r.value.candidate.state !== 'published')
        return dgFail('dynamic-geometry-candidate-state');
      trans(r.value, Object.freeze({ ...r.value.candidate, state: 'retired' as const }));
      receipts.delete(c.candidateId);
      retiredTotal++;
      return ok(undefined);
    },
    finalizeRetirement(c) {
      const r = owned(c);
      if (!r.ok) return r;
      if (r.value.candidate.state !== 'retired')
        return dgFail('dynamic-geometry-candidate-state', { candidateId: c.candidateId });
      release(c.candidateId, r.value);
      return ok(undefined);
    },
    publishFrame(frame, world, fixedStep, canPublish, lane) {
      if (disposed || frame.deviceGeneration !== curGen) return [];
      const out: DynamicGeometryReceipt[] = [],
        frozenFrame = Object.freeze({ ...frame });
      for (const r of records.values()) {
        const repeat =
          r.candidate.state === 'published' && (canPublish !== undefined || !r.historyInvalidated);
        if (
          (r.candidate.state !== 'accepted' && !repeat) ||
          r.world !== world ||
          (r.candidate.fixedStep !== undefined &&
            (fixedStep === undefined || r.candidate.fixedStep > fixedStep)) ||
          (canPublish && !canPublish(r.candidate))
        )
          continue;
        if (r.candidate.state !== 'published')
          trans(r, Object.freeze({ ...r.candidate, state: 'published' as const }));
        const rcp = Object.freeze(
          definedProps({
            candidateId: r.candidate.candidateId,
            generation: r.candidate.generation,
            revision: r.candidate.revision,
            topologyRevision: r.candidate.topologyRevision,
            fixedStep: r.candidate.fixedStep,
            frameId: frame.frameId,
            deviceGeneration: frame.deviceGeneration,
            recordStageConsumed: canPublish !== undefined,
            recordStageLane: canPublish ? lane?.(r.candidate) : undefined,
            publicationFixedStep: fixedStep,
            frame: frozenFrame,
          }),
        );
        out.push(rcp);
        receipts.set(r.candidate.candidateId, rcp);
        latestRev = r.candidate.revision;
        latestFid = frame.frameId;
        setMetric(revByWorld, r.world, r.candidate.entity, r.candidate.revision);
        setMetric(topoByWorld, r.world, r.candidate.entity, r.candidate.topologyRevision);
      }
      return out;
    },
    invalidateWorld(world, comp) {
      for (const [id, r] of records)
        if (
          r.world === world &&
          r.candidate.state !== 'cancelled' &&
          r.candidate.state !== 'retired'
        ) {
          receipts.delete(id);
          cancelRec(id, r, comp);
          invTotal++;
        }
      revByWorld.delete(world);
      topoByWorld.delete(world);
    },
    invalidateGeneration(gen) {
      if (gen === curGen) return;
      curGen = gen;
      for (const [id, r] of records)
        if (r.candidate.generation !== gen) {
          release(id, r);
          receipts.delete(id);
          revByWorld.delete(r.world);
          topoByWorld.delete(r.world);
          invTotal++;
        }
    },
    receipt(c) {
      const r = records.get(c.candidateId),
        rcp = receipts.get(c.candidateId);
      return r && sameCandidateCredential(c, r.candidate) && rcp?.generation === c.generation
        ? rcp
        : undefined;
    },
    inspect: () =>
      Object.freeze({
        generation: curGen,
        prepared: counts.prepared,
        accepted: counts.accepted,
        published: counts.published,
        retired: retiredTotal,
        ...(latestRev !== undefined && { latestRevision: latestRev }),
        ...(latestFid !== undefined && { latestFrameId: latestFid }),
        historyInvalidations: histInv,
        invalidated: invTotal,
        meshBytes,
        maxMeshBytes,
      }),
    dispose() {
      disposed = true;
      records.clear();
      receipts.clear();
      retCount = 0;
      meshBytes = 0;
      counts.prepared = counts.accepted = counts.published = counts.retired = counts.cancelled = 0;
    },
  };
}
export {
  createDynamicGeometrySourceHost,
  type DynamicGeometryResidency,
  type DynamicGeometryResidencyPort,
  meshTransfers,
} from './dynamic-geometry-source-host';
