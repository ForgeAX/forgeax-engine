import { vec3 } from '@forgeax/engine-math';
import type { PhysicsSweepError, PhysicsWorld, SphereSweepHit } from '@forgeax/engine-physics';
import {
  err,
  ok,
  type Result,
  WATER_UNDERWATER_POST_PROCESS_DEFAULTS,
} from '@forgeax/engine-types';
import {
  type Vec3,
  type WaterBodySnapshot,
  type WaterError,
  WaterQueryFlags,
  type WaterQueryInput,
  type WaterQueryResult,
} from './contracts.js';
import { finite, finiteVec, nonnegative, safeInt, u32 } from './validation-schema.js';
import { prepareWaterBodyWaves, type WaterBodyWavePreparation } from './waves.js';

export type WaterIntersection = 'none' | 'underwater' | 'possibly-intersecting';
const OUTSIDE_WATER_DEPTH_M = -0.01;
/** First Physics membership/filter group maps the default WorldStatic water trace channel. */
export const WATER_DEFAULT_UNDERWATER_TRACE_FILTER_MASK = 0x0001_0001;
export type WaterViewRejection =
  | 'not-water'
  | 'not-rendered'
  | 'missing-post-process'
  | 'query-failed'
  | 'excluded'
  | 'lower-surface'
  | 'outside-tolerance';
export type WaterViewError = Readonly<{
  code: 'water-view-input-invalid' | 'water-view-sweep-unavailable' | 'water-view-sweep-failed';
  expected: string;
  hint: string;
  detail: Readonly<{ field: string; cause?: PhysicsSweepError }>;
}>;
export interface WaterViewInput {
  readonly viewId: string;
  readonly traceGeneration: number;
  readonly positionM: Vec3;
  readonly timeSeconds: number;
  /** Length of the selected view near-plane corner in its camera XY plane. */
  readonly nearPlaneCornerDistanceM: number;
  readonly postProcessEnabled?: boolean;
}
export interface WaterViewCandidate {
  readonly bodyGuid: string;
  readonly bodyGeneration: number;
  readonly colliderId: number;
  readonly hasWaves: boolean;
  readonly overlapMaterialPriority: number;
  readonly outcome: 'selected' | 'accepted' | WaterViewRejection;
  readonly query?: WaterQueryResult;
  readonly queryError?: WaterError;
}
/** Independent consumers share one selection receipt, never one underwater boolean. */
export interface WaterViewState {
  readonly viewId: string;
  readonly traceGeneration: number;
  readonly sceneGeneration: number;
  readonly trace: Readonly<{
    coarse: readonly SphereSweepHit[];
    precise: readonly SphereSweepHit[];
    usedPrecise: boolean;
  }>;
  readonly candidates: readonly WaterViewCandidate[];
  readonly selectedBody?: string;
  readonly selectedBodyGeneration?: number;
  readonly intersection: WaterIntersection;
  readonly visualPpActive: boolean;
  readonly immersionDepthM: number;
  readonly audioUnderwater: boolean;
  readonly postProcess?: Readonly<{
    materialGuid: string;
    enabled: boolean;
    priority: number;
    blendRadiusM: number;
    blendWeight: number;
  }>;
}
export interface WaterViewAudioTransition {
  readonly viewId: string;
  readonly traceGeneration: number;
  readonly underwater: boolean;
  readonly immersionDepthM: number;
}
export interface WaterViewSelectionInput {
  readonly view: WaterViewInput;
  readonly sceneGeneration: number;
  readonly bodies: readonly WaterBodySnapshot[];
  readonly collisionFilterMask: number;
  readonly isBodyRendered?: (body: WaterBodySnapshot) => boolean;
  readonly physics: Pick<PhysicsWorld, 'sweepSphereAll'> | undefined;
  readonly queryBody: (
    bodyGuid: string,
    query: WaterQueryInput,
  ) => Result<WaterQueryResult, WaterError>;
}

const viewErr = (
  code: WaterViewError['code'],
  expected: string,
  hint: string,
  field: string,
  cause?: PhysicsSweepError,
): Result<never, WaterViewError> =>
  err({ code, expected, hint, detail: { field, ...(cause === undefined ? {} : { cause }) } });

const VIEW_QUERY_FLAGS =
  WaterQueryFlags.ComputeImmersionDepth |
  WaterQueryFlags.ComputeLocation |
  WaterQueryFlags.IncludeWaves;

type AcceptedCandidate = {
  readonly body: WaterBodySnapshot;
  readonly candidate: WaterViewCandidate & { readonly query: WaterQueryResult };
  readonly materialGuid: string;
  readonly index: number;
};

function evaluateViewCandidates(
  input: WaterViewSelectionInput,
  hits: readonly { hit: SphereSweepHit; body: WaterBodySnapshot }[],
  hasWaves: ReadonlyMap<string, boolean>,
): { candidates: WaterViewCandidate[]; accepted: AcceptedCandidate[] } {
  const candidates: WaterViewCandidate[] = [];
  const accepted: AcceptedCandidate[] = [];
  const seen = new Set<string>();
  let maximumSurfaceM = -Infinity;
  for (const { hit, body } of hits) {
    if (seen.has(body.guid)) continue;
    seen.add(body.guid);
    const diag = {
      bodyGuid: body.guid,
      bodyGeneration: body.sceneGeneration,
      colliderId: hit.colliderId,
      hasWaves: hasWaves.get(body.guid) === true,
      overlapMaterialPriority: body.asset.overlapPriority,
    };
    if (body.asset.renderOptions?.visible === false || input.isBodyRendered?.(body) === false) {
      candidates.push({ ...diag, outcome: 'not-rendered' });
      continue;
    }
    const materialGuid = body.asset.underwaterPostProcessMaterialGuid;
    if (materialGuid === undefined) {
      candidates.push({ ...diag, outcome: 'missing-post-process' });
      continue;
    }
    const query = input.queryBody(body.guid, {
      positionM: input.view.positionM,
      timeSeconds: input.view.timeSeconds,
      expectedBodyGeneration: body.sceneGeneration,
      flags: VIEW_QUERY_FLAGS,
    });
    if (!query.ok) {
      candidates.push({ ...diag, outcome: 'query-failed', queryError: query.error });
      continue;
    }
    const sample = query.value;
    if (sample.excluded) {
      candidates.push({ ...diag, outcome: 'excluded', query: sample });
      continue;
    }
    const surface = sample.surfaceM ?? sample.locationM;
    if (
      surface === undefined ||
      sample.immersionM === undefined ||
      !sample.valid.has('immersion')
    ) {
      candidates.push({ ...diag, outcome: 'query-failed', query: sample });
      continue;
    }
    const surfaceMax =
      surface[1] - (sample.waveInfo?.heightM ?? 0) + (sample.waveInfo?.maxHeightM ?? 0);
    if (surfaceMax <= maximumSurfaceM) {
      candidates.push({ ...diag, outcome: 'lower-surface', query: sample });
      continue;
    }
    maximumSurfaceM = surfaceMax;
    const candidate = { ...diag, outcome: 'accepted' as const, query: sample };
    accepted.push({ body, candidate, materialGuid, index: candidates.length });
    candidates.push(candidate);
  }
  return { candidates, accepted };
}

function selectAcceptedCandidate(
  view: WaterViewInput,
  candidates: WaterViewCandidate[],
  accepted: readonly AcceptedCandidate[],
) {
  const start = view.positionM;
  let intersection: WaterIntersection = 'none';
  let selected:
    | { body: WaterBodySnapshot; query: WaterQueryResult; materialGuid: string }
    | undefined;
  for (const { body, candidate, materialGuid, index } of accepted) {
    const sample = candidate.query;
    const surface = sample.surfaceM ?? sample.locationM;
    const immersionM = sample.immersionM;
    if (surface === undefined || immersionM === undefined) continue;
    const maxWaveHeightM = sample.waveInfo?.maxHeightM ?? 0;
    const immersionWithoutWaves = surface[1] - (sample.waveInfo?.heightM ?? 0) - start[1];
    if (Math.abs(immersionWithoutWaves) - view.nearPlaneCornerDistanceM <= maxWaveHeightM)
      intersection = 'possibly-intersecting';
    else if (
      immersionWithoutWaves - view.nearPlaneCornerDistanceM > maxWaveHeightM &&
      intersection !== 'possibly-intersecting'
    )
      intersection = 'underwater';
    const toleranceY = Math.max(maxWaveHeightM, (sample.waveInfo?.attenuation ?? 1) * 0.1);
    const eligible =
      immersionM >= 0 ||
      (Math.abs(surface[0] - start[0]) <= 0.1 &&
        Math.abs(surface[2] - start[2]) <= 0.1 &&
        Math.abs(surface[1] - start[1]) <= toleranceY);
    if (eligible) {
      selected = { body, query: sample, materialGuid };
      candidates[index] = { ...candidate, outcome: 'selected' };
      break;
    }
    candidates[index] = { ...candidate, outcome: 'outside-tolerance' };
  }
  return { intersection, selected };
}

function buildViewBodyWaveMap(
  bodies: readonly WaterBodySnapshot[],
  prepareWaves?: (body: WaterBodySnapshot) => WaterBodyWavePreparation | undefined,
): Map<string, boolean> {
  return new Map(
    bodies.map((body) => {
      const p = prepareWaves?.(body) ?? prepareWaterBodyWaves(body);
      return [
        body.guid,
        body.asset.type !== 'river' &&
          p.dependency?.status === 'valid' &&
          p.dependency.kind === 'water-wave-set' &&
          p.cooked?.ok === true,
      ] as const;
    }),
  );
}

function buildViewStateResult(
  base: WaterViewState,
  trace: WaterViewState['trace'],
  candidates: readonly WaterViewCandidate[],
  intersection: WaterViewState['intersection'],
  selected: { body: WaterBodySnapshot; query: WaterQueryResult; materialGuid: string } | undefined,
): WaterViewState {
  const settings = selected?.body.asset.underwaterSettings;
  const defaults = WATER_UNDERWATER_POST_PROCESS_DEFAULTS;
  const immersionDepthM = Math.max(
    selected?.query.immersionM ?? OUTSIDE_WATER_DEPTH_M,
    OUTSIDE_WATER_DEPTH_M,
  );
  const enabled = settings?.enabled ?? defaults.enabled;
  const blendWeight = settings?.blendWeight ?? defaults.blendWeight;
  return Object.freeze({
    ...base,
    trace,
    candidates: Object.freeze(candidates.map((c) => Object.freeze(c))),
    intersection,
    visualPpActive: selected !== undefined && enabled && blendWeight > 0,
    immersionDepthM,
    audioUnderwater: immersionDepthM > 0,
    ...(selected === undefined
      ? {}
      : {
          selectedBody: selected.body.guid,
          selectedBodyGeneration: selected.body.sceneGeneration,
          postProcess: Object.freeze({
            materialGuid: selected.materialGuid,
            enabled,
            priority: settings?.priority ?? defaults.priority,
            blendRadiusM: settings?.blendRadiusM ?? defaults.blendRadiusM,
            blendWeight,
          }),
        }),
  });
}

/** Water view selection in meters and Y-up. */
export function selectWaterView(
  input: WaterViewSelectionInput,
): Result<WaterViewState, WaterViewError> {
  return selectPreparedWaterView(input);
}

/** Internal Admitted Body route. */
export function selectPreparedWaterView(
  input: WaterViewSelectionInput,
  prepareWaves?: (body: WaterBodySnapshot) => WaterBodyWavePreparation | undefined,
): Result<WaterViewState, WaterViewError> {
  const view = input.view;
  if (!u32(input.collisionFilterMask))
    return viewErr(
      'water-view-input-invalid',
      'a packed unsigned 32-bit Physics collision filter',
      'configure the WaterSystem underwater trace membership and filter groups',
      'collisionFilterMask',
    );
  if (
    !view.viewId ||
    !safeInt()(view.traceGeneration) ||
    !finiteVec(view.positionM, 3) ||
    !finite(view.timeSeconds) ||
    !nonnegative(view.nearPlaneCornerDistanceM)
  )
    return viewErr(
      'water-view-input-invalid',
      'a generation-qualified view with finite meter position, time and near-plane corner distance',
      'supply the selected camera projection and current frame generation',
      'view',
    );
  const empty = (): WaterViewState =>
    Object.freeze({
      viewId: view.viewId,
      traceGeneration: view.traceGeneration,
      sceneGeneration: input.sceneGeneration,
      trace: Object.freeze({
        coarse: Object.freeze([]),
        precise: Object.freeze([]),
        usedPrecise: false,
      }),
      candidates: Object.freeze([]),
      intersection: 'none',
      visualPpActive: false,
      immersionDepthM: OUTSIDE_WATER_DEPTH_M,
      audioUnderwater: false,
    });
  if (view.postProcessEnabled === false || input.bodies.length === 0) return ok(empty());
  if (input.physics?.sweepSphereAll === undefined)
    return viewErr(
      'water-view-sweep-unavailable',
      'the scene PhysicsWorld supports native all-hit sphere sweeps',
      'attach the 3D physics backend and enable Body collision on the selected query channel',
      'PhysicsWorld.sweepSphereAll',
    );
  const start = view.positionM;
  const sweepStart = vec3.clone(start);
  const sweepEnd = vec3.create(start[0], start[1] + 1, start[2]);
  const coarse = input.physics.sweepSphereAll(sweepStart, sweepEnd, 1, input.collisionFilterMask);
  if (!coarse.ok)
    return viewErr(
      'water-view-sweep-failed',
      coarse.error.expected,
      coarse.error.hint,
      'coarse',
      coarse.error,
    );
  const bodiesByEntity = new Map(
    input.bodies.flatMap((b) =>
      b.instanceEntity === undefined ? [] : [[b.instanceEntity, b] as const],
    ),
  );
  const waterCoarse = coarse.value.filter((hit) => bodiesByEntity.has(hit.entity));
  const usedPrecise = waterCoarse.some(
    (hit) => hit.point[1] !== undefined && hit.point[1] > start[1] - 0.01,
  );
  const precise = usedPrecise
    ? input.physics.sweepSphereAll(sweepStart, sweepStart, 0.1, input.collisionFilterMask)
    : ok<readonly SphereSweepHit[]>([]);
  if (!precise.ok)
    return viewErr(
      'water-view-sweep-failed',
      precise.error.expected,
      precise.error.hint,
      'precise',
      precise.error,
    );
  const hits = (usedPrecise ? precise.value : waterCoarse).flatMap((hit) => {
    const body = bodiesByEntity.get(hit.entity);
    return body === undefined ? [] : [{ hit, body }];
  });
  const hasWaves = buildViewBodyWaveMap(input.bodies, prepareWaves);
  if (!usedPrecise)
    hits.sort(
      (a, b) =>
        Number(hasWaves.get(b.body.guid)) - Number(hasWaves.get(a.body.guid)) ||
        b.body.asset.overlapPriority - a.body.asset.overlapPriority,
    );
  const { candidates, accepted } = evaluateViewCandidates(input, hits, hasWaves);
  const { intersection, selected } = selectAcceptedCandidate(view, candidates, accepted);
  return ok(
    buildViewStateResult(
      empty(),
      Object.freeze({ coarse: coarse.value, precise: precise.value, usedPrecise }),
      candidates,
      intersection,
      selected,
    ),
  );
}
