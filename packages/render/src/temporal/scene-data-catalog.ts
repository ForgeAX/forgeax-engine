import { err, ok, type Result } from '@forgeax/engine-types';
import type { RenderError } from '../errors/render';
import { SceneDataUnavailableError } from '../errors/render';
import { definedProps } from '../gpu-resource';
import {
  registerSceneDataTarget,
  SCENE_DATA_STANDARD_GBUFFER_NORMAL_V2_DESCRIPTOR,
  SCENE_DATA_STANDARD_GBUFFER_NORMAL_V2_SCHEMA,
  SCENE_DATA_STANDARD_SURFACE_DEPTH_V1_DESCRIPTOR,
  SCENE_DATA_STANDARD_SURFACE_DEPTH_V1_SCHEMA,
  SCENE_DATA_STANDARD_SURFACE_NORMAL_V1_DESCRIPTOR,
  SCENE_DATA_STANDARD_SURFACE_NORMAL_V1_SCHEMA,
  SCENE_DATA_TEMPORAL_V1_DESCRIPTOR,
  SCENE_DATA_TEMPORAL_V1_SCHEMA,
  type SceneDataLane,
  type SceneDataSchemaId,
  type SceneDataTarget,
  type StandardSceneSurfaceAdmission,
  sceneDataTargetOwner,
  sceneDataTokenMismatch,
} from './scene-data';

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

export interface SceneDataInspection {
  readonly schema: SceneDataSchemaId;
  readonly status: SceneDataAvailability['status'];
  readonly generation: number;
  readonly planIdentity: string;
  readonly viewIdentity: string;
  readonly lane: SceneDataLane;
  readonly completeness?: 'exact' | 'exact-with-reactive-fallback';
  readonly reason?: Exclude<SceneDataAvailability, { status: 'available' }>['reason'];
  readonly missingContributorIds: readonly string[];
  readonly omittedMissingContributorCount: number;
}

export interface SceneDataCatalogOptions {
  readonly featureIdentity: string;
  readonly viewIdentity?: string;
  readonly deviceGeneration?: number;
  readonly generation: number;
  readonly planIdentity: string;
  readonly lane?: SceneDataLane;
  readonly rgba16floatRenderable: boolean;
  readonly producerPresent?: boolean;
  readonly coverageComplete?: boolean;
  readonly recovering?: boolean;
  readonly reactiveFallback?: boolean;
  readonly missingContributorIds?: readonly string[];
  /** Immutable admission shared by planning, catalog authorization and graph production. */
  readonly surfaceAdmission?: StandardSceneSurfaceAdmission;
  /** Host-local monotonic cut; prevents an old token becoming valid after a topology rollback. */
  readonly surfaceAdmissionRevision?: number;
}

export interface SceneDataCatalog {
  readonly schema: typeof SCENE_DATA_TEMPORAL_V1_SCHEMA;
  readonly generation: number;
  readonly viewIdentity: string;
  readonly deviceGeneration: number;
  readonly surfaceAdmissionIdentity: string | undefined;
  readonly planIdentity: string;
  readonly availability: SceneDataAvailability;
  require<Schema extends SceneDataSchemaId>(schema: Schema): SceneDataTarget<Schema>;
  validate(target: SceneDataTarget, generation?: number): Result<SceneDataTarget, RenderError>;
  availabilityFor(schema: SceneDataSchemaId): SceneDataAvailability;
  inspect(schema?: SceneDataSchemaId): SceneDataInspection;
}

function surfaceAvailability(
  options: SceneDataCatalogOptions,
  schema: SceneDataSchemaId,
): SceneDataAvailability {
  const admission = options.surfaceAdmission;
  if (
    (schema === SCENE_DATA_STANDARD_GBUFFER_NORMAL_V2_SCHEMA &&
      admission?.renderPath !== 'deferred') ||
    schema === SCENE_DATA_STANDARD_SURFACE_NORMAL_V1_SCHEMA
  )
    return { status: 'unavailable', reason: 'producer-missing' };
  const viewIdentity = options.viewIdentity ?? options.featureIdentity;
  if (
    admission === undefined ||
    admission.status !== 'available' ||
    admission.viewIdentity !== viewIdentity ||
    admission.generation !== options.generation ||
    (options.deviceGeneration !== undefined &&
      admission.deviceGeneration !== options.deviceGeneration)
  ) {
    return {
      status: 'unavailable',
      reason: admission?.status === 'unavailable' ? admission.reason : 'producer-missing',
    };
  }

  return { status: 'available', completeness: 'exact' };
}

function availability(
  options: SceneDataCatalogOptions,
  schema: SceneDataSchemaId,
): SceneDataAvailability {
  if (options.recovering) return { status: 'unavailable', reason: 'renderer-recovering' };
  const temporal = schema === SCENE_DATA_TEMPORAL_V1_SCHEMA;
  if (temporal && !options.rgba16floatRenderable)
    return { status: 'unavailable', reason: 'capability-missing' };
  if (temporal && options.producerPresent === false)
    return { status: 'unavailable', reason: 'producer-missing' };
  if (temporal && options.coverageComplete === false)
    return { status: 'unavailable', reason: 'coverage-incomplete' };
  if (!temporal) return surfaceAvailability(options, schema);
  return {
    status: 'available',
    completeness: temporal && options.reactiveFallback ? 'exact-with-reactive-fallback' : 'exact',
  };
}

const SCHEMA_TARGET_EXTRAS: Readonly<Record<SceneDataSchemaId, Readonly<Record<string, unknown>>>> =
  {
    [SCENE_DATA_TEMPORAL_V1_SCHEMA]: { format: SCENE_DATA_TEMPORAL_V1_DESCRIPTOR.format },
    [SCENE_DATA_STANDARD_GBUFFER_NORMAL_V2_SCHEMA]:
      SCENE_DATA_STANDARD_GBUFFER_NORMAL_V2_DESCRIPTOR,
    [SCENE_DATA_STANDARD_SURFACE_NORMAL_V1_SCHEMA]:
      SCENE_DATA_STANDARD_SURFACE_NORMAL_V1_DESCRIPTOR,
    [SCENE_DATA_STANDARD_SURFACE_DEPTH_V1_SCHEMA]: SCENE_DATA_STANDARD_SURFACE_DEPTH_V1_DESCRIPTOR,
  };

function baseOwnerIdentity(
  options: SceneDataCatalogOptions,
): import('./scene-data').SceneDataCatalogIdentity {
  return {
    featureIdentity: options.featureIdentity,
    viewIdentity: options.viewIdentity ?? options.featureIdentity,
    planIdentity: options.planIdentity,
    generation: options.generation,
    deviceGeneration: options.deviceGeneration ?? 0,
  };
}

function createTarget<Schema extends SceneDataSchemaId>(
  owner: SceneDataCatalogOptions,
  schema: Schema,
): SceneDataTarget<Schema> {
  const target = Object.freeze({
    kind: 'scene-data' as const,
    schema,
    access: 'sampled-read' as const,
    sampleCount: 1 as const,
    extent: 'render-resolution' as const,
    ...SCHEMA_TARGET_EXTRAS[schema],
  }) as unknown as SceneDataTarget<Schema>;
  const surface = schema !== SCENE_DATA_TEMPORAL_V1_SCHEMA;
  registerSceneDataTarget(
    target,
    definedProps({
      ...baseOwnerIdentity(owner),
      surfaceAdmissionIdentity: surface ? owner.surfaceAdmission?.identity : undefined,
      surfaceAdmissionRevision: surface ? owner.surfaceAdmissionRevision : undefined,
    }),
  );
  return target;
}

function unavailableError(
  options: SceneDataCatalogOptions,
  schema: SceneDataSchemaId,
  reason: Exclude<SceneDataAvailability, { status: 'available' }>['reason'],
): RenderError {
  const recovery =
    reason === 'capability-missing'
      ? 'enable-capability'
      : reason === 'renderer-recovering'
        ? 'renderer-recover'
        : 'next-frame';
  const temporal = schema === SCENE_DATA_TEMPORAL_V1_SCHEMA;
  const surfaceUnavailable =
    !temporal &&
    reason === 'coverage-incomplete' &&
    options.surfaceAdmission?.status === 'unavailable'
      ? options.surfaceAdmission
      : undefined;
  const missingContributorIds = temporal
    ? (options.missingContributorIds ?? [])
    : (options.surfaceAdmission?.missingContributorIds ?? []);
  return new SceneDataUnavailableError({
    featureIdentity: options.featureIdentity,
    schema,
    lane: options.lane ?? options.surfaceAdmission?.lane ?? 'direct',
    reason,
    missingContributorIds,
    ...(surfaceUnavailable === undefined
      ? {}
      : { missingContributors: surfaceUnavailable.missingContributors }),
    omittedMissingContributorCount:
      surfaceUnavailable?.omittedMissingContributorCount ??
      Math.max(0, missingContributorIds.length - 32),
    recovery,
  });
}

export function createSceneDataCatalog(options: SceneDataCatalogOptions): SceneDataCatalog {
  const state = availability(options, SCENE_DATA_TEMPORAL_V1_SCHEMA);
  const viewIdentity = options.viewIdentity ?? options.featureIdentity;
  const surface = options.surfaceAdmission;
  const owner: import('./scene-data').SceneDataCatalogIdentity = {
    ...baseOwnerIdentity(options),
    ...(options.surfaceAdmissionRevision === undefined
      ? {}
      : { surfaceAdmissionRevision: options.surfaceAdmissionRevision }),
  };
  if (surface !== undefined)
    Object.defineProperty(owner, 'surfaceAdmissionIdentity', {
      enumerable: true,
      get: () => surface.identity,
    });
  const missing = [...(options.missingContributorIds ?? [])];
  const inspection = (schema: SceneDataSchemaId): SceneDataInspection => {
    const schemaState = availability(options, schema);
    const temporal = schema === SCENE_DATA_TEMPORAL_V1_SCHEMA;
    const schemaMissing = temporal
      ? missing
      : [...(options.surfaceAdmission?.missingContributorIds ?? [])];
    const inspectionBase = {
      schema,
      generation: options.generation,
      planIdentity: options.planIdentity,
      viewIdentity,
      lane: options.lane ?? options.surfaceAdmission?.lane ?? 'direct',
      missingContributorIds: Object.freeze(schemaMissing.slice(0, 32)),
      omittedMissingContributorCount:
        !temporal && options.surfaceAdmission?.status === 'unavailable'
          ? options.surfaceAdmission.omittedMissingContributorCount
          : Math.max(0, schemaMissing.length - 32),
    };
    return Object.freeze(
      schemaState.status === 'available'
        ? { ...inspectionBase, status: schemaState.status, completeness: schemaState.completeness }
        : { ...inspectionBase, status: schemaState.status, reason: schemaState.reason },
    );
  };
  const mismatch = (
    reason: Parameters<typeof sceneDataTokenMismatch>[1],
    target: SceneDataTarget,
  ) => err(sceneDataTokenMismatch('validate scene-data target', reason, owner, target));
  return {
    schema: SCENE_DATA_TEMPORAL_V1_SCHEMA,
    generation: options.generation,
    viewIdentity,
    deviceGeneration: options.deviceGeneration ?? 0,
    get surfaceAdmissionIdentity() {
      return owner.surfaceAdmissionIdentity;
    },
    planIdentity: options.planIdentity,
    availability: state,
    require(schema) {
      const schemaState = availability(options, schema);
      if (schemaState.status !== 'available')
        throw unavailableError(options, schema, schemaState.reason);
      if (!(schema in SCHEMA_TARGET_EXTRAS))
        throw sceneDataTokenMismatch(
          'require scene-data target',
          'foreign-kind',
          baseOwnerIdentity(options),
          undefined,
        );
      return createTarget(options, schema);
    },
    validate(target, generation = options.generation) {
      const targetOwner = sceneDataTargetOwner(target);
      const surfaceSchema = target.schema !== SCENE_DATA_TEMPORAL_V1_SCHEMA;
      if (
        targetOwner === undefined ||
        targetOwner.planIdentity !== owner.planIdentity ||
        targetOwner.featureIdentity !== owner.featureIdentity ||
        (surfaceSchema &&
          (targetOwner.surfaceAdmissionIdentity !== owner.surfaceAdmissionIdentity ||
            targetOwner.surfaceAdmissionRevision !== owner.surfaceAdmissionRevision))
      )
        return mismatch('foreign-feature', target);
      if (targetOwner.viewIdentity !== owner.viewIdentity) return mismatch('foreign-view', target);
      if (generation !== owner.generation || targetOwner.generation !== owner.generation)
        return mismatch('generation-mismatch', target);
      if (targetOwner.deviceGeneration !== owner.deviceGeneration)
        return mismatch('device-generation-mismatch', target);
      if (target.access !== 'sampled-read') return mismatch('layout-mismatch', target);
      return ok(target);
    },
    availabilityFor(schema) {
      return availability(options, schema);
    },
    inspect(schema = SCENE_DATA_TEMPORAL_V1_SCHEMA) {
      return inspection(schema);
    },
  };
}

export {
  SCENE_DATA_STANDARD_GBUFFER_NORMAL_V2_DESCRIPTOR,
  SCENE_DATA_STANDARD_GBUFFER_NORMAL_V2_SCHEMA,
  SCENE_DATA_STANDARD_SURFACE_DEPTH_V1_DESCRIPTOR,
  SCENE_DATA_STANDARD_SURFACE_DEPTH_V1_SCHEMA,
  SCENE_DATA_STANDARD_SURFACE_NORMAL_V1_DESCRIPTOR,
  SCENE_DATA_STANDARD_SURFACE_NORMAL_V1_SCHEMA,
  SCENE_DATA_TEMPORAL_V1_DESCRIPTOR,
  SCENE_DATA_TEMPORAL_V1_SCHEMA,
};
