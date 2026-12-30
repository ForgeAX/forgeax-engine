import { err, ok, type Result } from '@forgeax/engine-types';
import type { Antialias } from './color-space.js';
import {
  type RenderError,
  RenderFeaturePreparedStateMismatchError,
  SceneDataUnavailableError,
} from './render-errors.js';
export type TemporalAttemptState = 'idle' | 'pending' | 'committed' | 'reset' | 'aborted';
export type TemporalResourceInspection = Readonly<
  Record<
    'active' | 'candidate' | 'retiring' | 'activeBytes' | 'candidateBytes' | 'retiringBytes',
    number
  >
>;
export type TemporalInspection = Readonly<
  Record<'epoch' | 'frameIndex' | 'historyBytes' | 'deviceGeneration', number>
> & {
  readonly resources: TemporalResourceInspection;
  readonly coverage: { readonly width: number; readonly height: number };
  readonly resetReason: string | undefined;
  readonly historyValid: boolean;
  readonly viewIdentity: string;
  readonly historyAttempt: TemporalAttemptState;
  readonly status: 'off' | 'first-frame' | 'stable' | 'reset' | 'aborted';
  readonly mode: Antialias;
  readonly temporalUpscaler?: {
    readonly historyScale: 1;
    readonly layout: 'fp16-guide-fp16-moire-separate-support';
    readonly analysisCapacity: { readonly width: number; readonly height: number };
    readonly committedInput: { readonly width: number; readonly height: number };
    readonly analysisValid: boolean;
  };
};
export const SCENE_DATA_TEMPORAL_V1_SCHEMA = 'forgeax::scene-data::temporal-v1' as const;
export const SCENE_DATA_STANDARD_SURFACE_NORMAL_V1_SCHEMA =
  'forgeax::scene-data::standard-surface-normal-v1' as const;
export const SCENE_DATA_STANDARD_GBUFFER_NORMAL_V2_SCHEMA =
  'forgeax::scene-data::standard-gbuffer-normal-v2' as const;
export const SCENE_DATA_STANDARD_SURFACE_DEPTH_V1_SCHEMA =
  'forgeax::scene-data::standard-surface-depth-v1' as const;
export type SceneDataSchemaId =
  | typeof SCENE_DATA_TEMPORAL_V1_SCHEMA
  | typeof SCENE_DATA_STANDARD_GBUFFER_NORMAL_V2_SCHEMA
  | typeof SCENE_DATA_STANDARD_SURFACE_NORMAL_V1_SCHEMA
  | typeof SCENE_DATA_STANDARD_SURFACE_DEPTH_V1_SCHEMA;
export type SceneDataLane = 'direct' | 'clustered' | 'cpu-webgl2';
export type StandardSceneDataContributorProgramFact = Readonly<Record<string, unknown>>;
export type StandardSceneDataMissingContributor = Readonly<Record<string, unknown>>;
export type SceneDataTarget<Schema extends SceneDataSchemaId = SceneDataSchemaId> = Readonly<
  Record<'name' | 'format' | 'viewIdentity' | 'planIdentity' | 'featureIdentity', string>
> & {
  readonly generation: number;
  readonly access: 'sampled-read';
  readonly schema: Schema;
  readonly kind: 'scene-data';
};
export interface SceneDataTargetOwnerIdentity {
  readonly featureIdentity: string;
  readonly planIdentity: string;
  readonly viewIdentity: string;
  readonly generation: number;
  readonly deviceGeneration: number;
  readonly surfaceAdmissionIdentity: string;
  readonly surfaceAdmissionRevision: number;
}
const SCENE_DATA_TARGET_OWNERS = new WeakMap<object, SceneDataTargetOwnerIdentity>();
export function sceneDataTargetOwner(
  target: SceneDataTarget,
): SceneDataTargetOwnerIdentity | undefined {
  return typeof target === 'object' && target !== null
    ? SCENE_DATA_TARGET_OWNERS.get(target)
    : undefined;
}
const TEMPORAL_UPSCALER_JITTER_PRIMES = [
  2, 3, 5, 7, 11, 13, 17, 19, 23, 29, 31, 37, 41, 43, 47, 53, 59, 61, 67, 71, 73, 79, 83, 89, 97,
  101, 103, 107, 109, 113, 127, 131, 137, 139, 149, 151, 157, 163, 167, 173, 179, 181, 191, 193,
  197, 199, 211, 223, 227, 229, 233, 239, 241, 251,
] as const;
export function temporalJitterSampleCount(
  mode: 'taa' | 'temporal-upscaler',
  resolutionFraction: number,
): number {
  const count = Math.round(8 * Math.max(1, 1 / (resolutionFraction * resolutionFraction)));
  if (mode === 'taa') return count;
  for (const prime of TEMPORAL_UPSCALER_JITTER_PRIMES) {
    if (prime >= count) return prime;
  }
  return count;
}
export type SceneDataAvailability =
  | {
      readonly status: 'available';
      readonly completeness: 'exact' | 'exact-with-reactive-fallback';
    }
  | {
      readonly status: 'unavailable';
      readonly reason:
        | 'capability-missing'
        | 'producer-missing'
        | 'coverage-incomplete'
        | 'renderer-recovering';
    };
export type SceneDataInspection = Readonly<
  Record<'generation' | 'omittedMissingContributorCount', number>
> &
  Readonly<Record<'planIdentity' | 'viewIdentity', string>> & {
    readonly missingContributorIds: readonly string[];
    readonly lane: SceneDataLane;
    readonly status: SceneDataAvailability['status'];
    readonly schema: SceneDataSchemaId;
    readonly completeness?: 'exact' | 'exact-with-reactive-fallback';
    readonly reason?:
      | 'capability-missing'
      | 'producer-missing'
      | 'coverage-incomplete'
      | 'renderer-recovering';
  };
export type SceneDataCatalogOptions = Readonly<
  Record<'featureIdentity' | 'planIdentity', string>
> & { readonly [K in 'deviceGeneration' | 'surfaceAdmissionRevision']?: number } & {
  readonly [K in 'producerPresent' | 'recovering']?: boolean;
} & {
  readonly surfaceAdmission?: {
    readonly identity?: string;
    readonly lane?: SceneDataLane;
    readonly status: 'available' | 'unavailable';
    readonly missingContributorIds?: readonly string[];
    readonly missingContributors?: readonly StandardSceneDataMissingContributor[];
    readonly omittedMissingContributorCount?: number;
  };
  readonly viewIdentity?: string;
  readonly generation: number;
  readonly lane?: SceneDataLane;
  readonly rgba16floatRenderable: boolean;
  readonly missingContributorIds?: readonly string[];
};
export type SceneDataCatalog = Readonly<Record<'generation' | 'deviceGeneration', number>> &
  Readonly<Record<'viewIdentity' | 'planIdentity', string>> & {
    readonly availability: SceneDataAvailability;
    readonly schema: typeof SCENE_DATA_TEMPORAL_V1_SCHEMA;
    readonly surfaceAdmissionIdentity?: string | undefined;
    require(schema: SceneDataSchemaId): SceneDataTarget;
    validate(target: SceneDataTarget, generation?: number): Result<SceneDataTarget, RenderError>;
    availabilityFor(schema: SceneDataSchemaId): SceneDataAvailability;
    inspect(schema?: SceneDataSchemaId): SceneDataInspection;
  };
const TARGET_META: Readonly<Record<SceneDataSchemaId, { name: string; format: string }>> = {
  [SCENE_DATA_TEMPORAL_V1_SCHEMA]: { name: 'scene-velocity', format: 'rgba16float' },
  [SCENE_DATA_STANDARD_GBUFFER_NORMAL_V2_SCHEMA]: {
    name: 'gbuffer-normal-roughness',
    format: 'r32uint',
  },
  [SCENE_DATA_STANDARD_SURFACE_NORMAL_V1_SCHEMA]: {
    name: 'forward-normal-roughness',
    format: 'rgba16float',
  },
  [SCENE_DATA_STANDARD_SURFACE_DEPTH_V1_SCHEMA]: { name: 'scene-depth', format: 'depth32float' },
};
export function createSceneDataCatalog(options: SceneDataCatalogOptions): SceneDataCatalog {
  const viewIdentity = options.viewIdentity ?? options.featureIdentity;
  const lane = options.lane ?? options.surfaceAdmission?.lane ?? 'direct';
  const availabilityFor = (schema: SceneDataSchemaId): SceneDataAvailability => {
    if (options.recovering) return { status: 'unavailable', reason: 'renderer-recovering' };
    if (!options.rgba16floatRenderable)
      return { status: 'unavailable', reason: 'capability-missing' };
    if (options.producerPresent === false)
      return { status: 'unavailable', reason: 'producer-missing' };
    const missing =
      schema === SCENE_DATA_TEMPORAL_V1_SCHEMA
        ? (options.missingContributorIds ?? [])
        : (options.surfaceAdmission?.missingContributorIds ?? []);
    if (
      missing.length > 0 ||
      (schema !== SCENE_DATA_TEMPORAL_V1_SCHEMA &&
        options.surfaceAdmission?.status === 'unavailable')
    ) {
      return { status: 'unavailable', reason: 'coverage-incomplete' };
    }
    return { status: 'available', completeness: 'exact' };
  };
  return {
    schema: SCENE_DATA_TEMPORAL_V1_SCHEMA,
    generation: options.generation,
    viewIdentity,
    deviceGeneration: options.deviceGeneration ?? 0,
    surfaceAdmissionIdentity: options.surfaceAdmission?.identity,
    planIdentity: options.planIdentity,
    availability: availabilityFor(SCENE_DATA_TEMPORAL_V1_SCHEMA),
    availabilityFor,
    require(schema) {
      const st = availabilityFor(schema);
      if (st.status !== 'available') {
        const missing =
          schema === SCENE_DATA_TEMPORAL_V1_SCHEMA
            ? (options.missingContributorIds ?? [])
            : (options.surfaceAdmission?.missingContributorIds ?? []);
        throw new SceneDataUnavailableError({
          featureIdentity: options.featureIdentity,
          schema,
          lane,
          reason: st.reason,
          missingContributorIds: missing,
          omittedMissingContributorCount: Math.max(0, missing.length - 32),
          recovery: 'next-frame',
        });
      }
      const meta = TARGET_META[schema];
      const tok = Object.freeze({
        kind: 'scene-data' as const,
        schema,
        name: meta.name,
        format: meta.format,
        access: 'sampled-read' as const,
        generation: options.generation,
        viewIdentity,
        planIdentity: options.planIdentity,
        featureIdentity: options.featureIdentity,
      });
      SCENE_DATA_TARGET_OWNERS.set(
        tok,
        Object.freeze({
          featureIdentity: options.featureIdentity,
          planIdentity: options.planIdentity,
          viewIdentity,
          generation: options.generation,
          deviceGeneration: options.deviceGeneration ?? 0,
          surfaceAdmissionIdentity: options.surfaceAdmission?.identity ?? lane,
          surfaceAdmissionRevision: options.surfaceAdmissionRevision ?? 0,
        }),
      );
      return tok;
    },
    validate(target, generation = options.generation) {
      if (
        target.planIdentity !== options.planIdentity ||
        target.featureIdentity !== options.featureIdentity ||
        target.viewIdentity !== viewIdentity ||
        generation !== options.generation ||
        target.generation !== options.generation
      ) {
        return err(
          new RenderFeaturePreparedStateMismatchError({
            featureIdentity: options.featureIdentity,
            order: 0,
            stage: 'contribute',
            operation: 'validate scene-data target',
            resourceKind: 'scene-data',
            reason:
              target.viewIdentity !== viewIdentity
                ? 'foreign-view'
                : target.generation !== options.generation
                  ? 'generation-mismatch'
                  : 'foreign-feature',
            expectedGeneration: options.generation,
            actualGeneration: target.generation,
            recovery: 'next-frame',
          } as never),
        );
      }
      return ok(target);
    },
    inspect(schema = SCENE_DATA_TEMPORAL_V1_SCHEMA) {
      const st = availabilityFor(schema);
      const missing =
        schema === SCENE_DATA_TEMPORAL_V1_SCHEMA
          ? [...(options.missingContributorIds ?? [])]
          : [...(options.surfaceAdmission?.missingContributorIds ?? [])];
      const base = {
        schema,
        generation: options.generation,
        planIdentity: options.planIdentity,
        viewIdentity,
        lane,
        missingContributorIds: Object.freeze(missing.slice(0, 32)),
        omittedMissingContributorCount: Math.max(0, missing.length - 32),
      };
      return Object.freeze(
        st.status === 'available'
          ? { ...base, status: st.status, completeness: st.completeness }
          : { ...base, status: st.status, reason: st.reason },
      );
    },
  };
}
