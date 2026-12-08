import type { MaterialCookProgramContext } from '@forgeax/engine-pack';
import type { MaterialProgramAddress } from '@forgeax/engine-types';
import { RenderFeaturePreparedStateMismatchError } from '../errors/render';

/** The closed semantic schema namespace published by the render owner. */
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

export type StandardSceneSurfaceProducer =
  | 'clear-background'
  | 'standard-forward-surface-pass'
  | 'standard-deferred-gbuffer';

export type StandardSceneDataContributorRejectionReason =
  | 'material-snapshot-missing'
  | 'selected-pass-missing'
  | 'authored-program-not-standard-pbr'
  | 'unsupported-geometry'
  | 'unsupported-deformation'
  | 'missing-fragment-entry';

export type StandardSceneDataContributorRejectedField =
  | 'material-snapshot'
  | 'selected-pass'
  | 'authored-shader-id'
  | 'geometry'
  | 'deformation'
  | 'fragment-entry-point';

export type StandardSceneDataContributorTuple = readonly [
  entityKey: number,
  materialHandle: number,
  passIndex: number,
];

export interface StandardSceneDataContributorProgramFact {
  readonly pass: string;
  readonly authoredModule: string;
  readonly authoredShaderId: string | undefined;
  readonly selectedProgramKey: string | undefined;
  readonly registryLookupKey: string | undefined;
  readonly fragmentEntryPoints: readonly string[];
  readonly publicationIdentity:
    | {
        readonly materialGuid: string;
        readonly publicationGeneration: number;
        readonly specializationKey: string;
        readonly artifactHash: string;
      }
    | undefined;
  readonly program:
    | {
        readonly context: MaterialCookProgramContext;
        readonly address: MaterialProgramAddress;
        readonly specializationKey: string;
        readonly artifactHash: string;
      }
    | undefined;
}

/** Bounded facts explaining why one required view contribution was rejected. */
export interface StandardSceneDataMissingContributor {
  readonly id: string;
  readonly sourceTuple: StandardSceneDataContributorTuple | undefined;
  readonly reason: StandardSceneDataContributorRejectionReason;
  readonly rejectedField: StandardSceneDataContributorRejectedField;
  readonly dispatchProgramKey: string;
  readonly authoredModule: string | undefined;
  readonly authoredShaderId: string | undefined;
  readonly canonicalStandardPbr: boolean;
  readonly materialContextGeometry: string;
  readonly deformation: 'rigid' | 'skin' | 'morph' | 'unknown';
  readonly morphWeightsPresent: boolean;
  readonly skinBindingPresent: boolean;
  readonly selectedPass: string | undefined;
  readonly expectedFragmentEntry: string;
  readonly publishedFragmentEntries: readonly string[];
  readonly registryLookupKey: string | undefined;
  readonly publicationIdentity: StandardSceneDataContributorProgramFact['publicationIdentity'];
  readonly selectedProgram: StandardSceneDataContributorProgramFact['program'];
  readonly programCandidates: readonly StandardSceneDataContributorProgramFact[];
  readonly omittedProgramCandidateCount: number;
}

interface StandardSceneSurfaceAdmissionBase {
  readonly identity: string;
  readonly viewIdentity: string;
  readonly generation: number;
  readonly deviceGeneration: number;
  readonly lane: SceneDataLane;
  /** Full contributor proof, independent of diagnostic row retention. */
  readonly deferredGBufferEmpty?: boolean;
}

export type StandardSceneSurfaceAdmission = StandardSceneSurfaceAdmissionBase &
  (
    | {
        readonly renderPath: 'forward' | 'deferred';
        readonly status: 'available';
        readonly producer: StandardSceneSurfaceProducer;
        readonly missingContributorIds: readonly [];
      }
    | {
        readonly renderPath: 'forward' | 'deferred' | undefined;
        readonly status: 'unavailable';
        readonly reason: 'producer-missing' | 'coverage-incomplete';
        /** Stock Deferred AO precedes valid Forward-only opaque writers. This
         * does not certify full-scene normal/depth coverage for feature consumers. */
        readonly deferredAoCompatible?: boolean;
        readonly missingContributorIds: readonly string[];
        readonly missingContributors: readonly StandardSceneDataMissingContributor[];
        readonly omittedMissingContributorCount: number;
      }
  );

export interface SceneDataTargetOwnerIdentity {
  readonly featureIdentity: string;
  readonly viewIdentity: string;
  readonly planIdentity: string;
  readonly generation: number;
  readonly deviceGeneration: number;
  readonly surfaceAdmissionIdentity?: string;
  readonly surfaceAdmissionRevision?: number;
}

export interface SceneDataSurfaceBinding {
  readonly schema: SceneDataSchemaId;
  readonly owners: readonly SceneDataTargetOwnerIdentity[];
}

export const SCENE_DATA_TEMPORAL_V1_DESCRIPTOR = Object.freeze({
  schema: SCENE_DATA_TEMPORAL_V1_SCHEMA,
  format: 'rgba16float',
  sampleCount: 1,
  extent: 'render-resolution',
  clearValue: [0, 0, -1, 1] as const,
  channels: Object.freeze({
    motionUv: 'rg',
    viewDepth: 'b-log2-1-plus-depth',
    reactive: 'a',
  } as const),
} as const);
export type SceneDataTemporalV1Descriptor = typeof SCENE_DATA_TEMPORAL_V1_DESCRIPTOR;

/** Current-view Standard surface normal retained for AO and material consumers. */
export const SCENE_DATA_STANDARD_SURFACE_NORMAL_V1_DESCRIPTOR = Object.freeze({
  schema: SCENE_DATA_STANDARD_SURFACE_NORMAL_V1_SCHEMA,
  format: 'r32uint',
  sampleCount: 1,
  extent: 'render-resolution',
  space: 'world',
  encoding: 'octahedral-normal-x12-y12-roughness-u8',
  coverage: 'opaque-alpha-mask',
} as const);
export type SceneDataStandardSurfaceNormalV1Descriptor =
  typeof SCENE_DATA_STANDARD_SURFACE_NORMAL_V1_DESCRIPTOR;

/** Complete Deferred normal/roughness/AO with explicit GBuffer coverage. */
export const SCENE_DATA_STANDARD_GBUFFER_NORMAL_V2_DESCRIPTOR = Object.freeze({
  schema: SCENE_DATA_STANDARD_GBUFFER_NORMAL_V2_SCHEMA,
  format: 'rg32uint',
  sampleCount: 1,
  extent: 'render-resolution',
  space: 'world',
  encoding: 'xyz10-valid30-dfg31-roughness8-occlusion8',
  coverage: 'opaque-alpha-mask',
  validity: 'word0-bit30',
} as const);
export type SceneDataStandardGBufferNormalV2Descriptor =
  typeof SCENE_DATA_STANDARD_GBUFFER_NORMAL_V2_DESCRIPTOR;

/** Current-view Standard device depth paired with the surface-normal schema. */
export const SCENE_DATA_STANDARD_SURFACE_DEPTH_V1_DESCRIPTOR = Object.freeze({
  schema: SCENE_DATA_STANDARD_SURFACE_DEPTH_V1_SCHEMA,
  format: 'depth32float-stencil8',
  sampleCount: 1,
  extent: 'render-resolution',
  space: 'camera-device-depth',
  encoding: 'rhi-zero-to-one',
  reconstruction: 'current-camera-inverse-projection',
  coverage: 'opaque-alpha-mask',
} as const);
export type SceneDataStandardSurfaceDepthV1Descriptor =
  typeof SCENE_DATA_STANDARD_SURFACE_DEPTH_V1_DESCRIPTOR;

interface SceneDataTargetBase<Schema extends SceneDataSchemaId> {
  readonly kind: 'scene-data';
  readonly schema: Schema;
  readonly access: 'sampled-read';
  readonly sampleCount: 1;
  readonly extent: 'render-resolution';
  readonly __sceneDataTarget: unique symbol;
}

type DescriptorTargetFields<D> = Omit<
  D,
  'schema' | 'sampleCount' | 'extent' | 'clearValue' | 'channels'
>;

interface SceneDataDescriptorMap {
  readonly [SCENE_DATA_TEMPORAL_V1_SCHEMA]: SceneDataTemporalV1Descriptor;
  readonly [SCENE_DATA_STANDARD_GBUFFER_NORMAL_V2_SCHEMA]: SceneDataStandardGBufferNormalV2Descriptor;
  readonly [SCENE_DATA_STANDARD_SURFACE_NORMAL_V1_SCHEMA]: SceneDataStandardSurfaceNormalV1Descriptor;
  readonly [SCENE_DATA_STANDARD_SURFACE_DEPTH_V1_SCHEMA]: SceneDataStandardSurfaceDepthV1Descriptor;
}

/** Opaque, sampled-read-only semantic data token. */
export type SceneDataTarget<Schema extends SceneDataSchemaId = SceneDataSchemaId> =
  Schema extends SceneDataSchemaId
    ? SceneDataTargetBase<Schema> & DescriptorTargetFields<SceneDataDescriptorMap[Schema]>
    : never;

const targetOwners = new WeakMap<object, SceneDataCatalogIdentity>();

export type SceneDataCatalogIdentity = SceneDataTargetOwnerIdentity;

export function registerSceneDataTarget(
  target: SceneDataTarget,
  owner: SceneDataCatalogIdentity,
): void {
  targetOwners.set(target, owner);
}

export function sceneDataTargetOwner(
  target: SceneDataTarget,
): SceneDataCatalogIdentity | undefined {
  return typeof target === 'object' && target !== null ? targetOwners.get(target) : undefined;
}

export function sceneDataTokenMismatch(
  operation: string,
  reason:
    | 'foreign-feature'
    | 'foreign-view'
    | 'foreign-kind'
    | 'generation-mismatch'
    | 'device-generation-mismatch'
    | 'layout-mismatch',
  owner: SceneDataCatalogIdentity,
  target: Partial<SceneDataTarget> | undefined,
): RenderFeaturePreparedStateMismatchError {
  const base = {
    featureIdentity: owner.featureIdentity,
    order: -1,
    stage: 'contribute' as const,
    operation,
    resourceKind: 'attachment' as const,
  };
  const actual = targetOwners.get(target as object);
  const details = {
    'generation-mismatch': {
      expectedGeneration: owner.generation,
      actualGeneration: actual?.generation ?? -1,
      recovery: 'renderer-recover' as const,
    },
    'device-generation-mismatch': {
      expectedGeneration: owner.deviceGeneration,
      actualGeneration: actual?.deviceGeneration ?? -1,
      recovery: 'renderer-recover' as const,
    },
    'foreign-feature': {
      expectedFeatureIdentity: owner.featureIdentity,
      actualFeatureIdentity: actual?.featureIdentity ?? 'unknown',
      recovery: 'next-frame' as const,
    },
    'foreign-view': {
      expectedViewIdentity: owner.viewIdentity,
      actualViewIdentity: actual?.viewIdentity ?? 'unknown',
      recovery: 'next-frame' as const,
    },
    'foreign-kind': {
      expectedKind: 'attachment' as const,
      actualKind: 'pipeline' as const,
      recovery: 'next-frame' as const,
    },
    'layout-mismatch': {
      expectedLayout: 'sampled-read-temporal-v1',
      actualLayout: target?.access ?? 'unknown',
      recovery: 'next-frame' as const,
    },
  }[reason];
  return new RenderFeaturePreparedStateMismatchError({
    ...base,
    reason,
    ...details,
  } as ConstructorParameters<typeof RenderFeaturePreparedStateMismatchError>[0]);
}

const SCENE_DATA_SCHEMA_FIELDS: Readonly<
  Record<SceneDataSchemaId, readonly [Readonly<Record<string, unknown>>, readonly string[]]>
> = {
  [SCENE_DATA_TEMPORAL_V1_SCHEMA]: [SCENE_DATA_TEMPORAL_V1_DESCRIPTOR, ['format']],
  [SCENE_DATA_STANDARD_GBUFFER_NORMAL_V2_SCHEMA]: [
    SCENE_DATA_STANDARD_GBUFFER_NORMAL_V2_DESCRIPTOR,
    ['format', 'space', 'encoding', 'coverage', 'validity'],
  ],
  [SCENE_DATA_STANDARD_SURFACE_NORMAL_V1_SCHEMA]: [
    SCENE_DATA_STANDARD_SURFACE_NORMAL_V1_DESCRIPTOR,
    ['format', 'space', 'encoding', 'coverage'],
  ],
  [SCENE_DATA_STANDARD_SURFACE_DEPTH_V1_SCHEMA]: [
    SCENE_DATA_STANDARD_SURFACE_DEPTH_V1_DESCRIPTOR,
    ['format', 'space', 'encoding', 'reconstruction', 'coverage'],
  ],
};

export function isSceneDataTarget(value: unknown): value is SceneDataTarget {
  if (value === null || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  if (
    candidate.kind !== 'scene-data' ||
    candidate.access !== 'sampled-read' ||
    candidate.sampleCount !== 1 ||
    candidate.extent !== 'render-resolution' ||
    !targetOwners.has(value)
  )
    return false;
  const spec = SCENE_DATA_SCHEMA_FIELDS[candidate.schema as SceneDataSchemaId];
  return spec?.[1].every((field) => candidate[field] === spec[0][field]) ?? false;
}
