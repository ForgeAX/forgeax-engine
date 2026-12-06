import type { RhiError } from '@forgeax/engine-rhi';
import type { AssetError } from '@forgeax/engine-types';
import type { Antialias } from '../components/camera';
import type { DeviceResourceKind, DeviceScopeReceipt } from '../device/resource-types';
import type { SunCardinalityError } from '../environment/frame';
import type { MotionBlurValidationError } from '../features/motion-blur/motion-blur-params';
import type {
  PreparedKind,
  RenderFeatureCapabilityKey,
  RenderFeatureRecovery,
  RenderFeatureStage,
} from '../features/vocabulary';
import type {
  RenderSurfaceFailureDetail,
  SurfaceFailureCode,
  SurfaceFailureKind,
} from '../graph-types';
import type { AutoExposureError } from '../pipeline/standard-output/auto-exposure/inspection';
import type { RenderPublicationError } from '../publication/contract';
import type {
  SceneDataLane,
  SceneDataSchemaId,
  StandardSceneDataContributorProgramFact,
  StandardSceneDataMissingContributor,
} from '../temporal/scene-data';

type TransmissionCapabilityFact =
  | 'format'
  | 'renderAttachment'
  | 'copySrc'
  | 'textureBinding'
  | 'mipView'
  | 'filteringSampler'
  | 'bindGroupLayout'
  | 'msaaResolve'
  | 'resourceCreation';

import type { CloudLayerError } from './cloud';
import { defineDetailError, defineRenderError, defineStaticError } from './factory';
import type { RecoveryOutcome, RecoveryPhase } from './recover';
import type { SceneSdfUnavailableError } from './scene-sdf';

// Public render errors keep one machine-readable order: closed `code`,
// expected state, actionable `hint`, then typed `detail`.

export type {
  AutoExposureCapabilityUnavailableDetail,
  AutoExposureError,
  AutoExposureErrorCode,
  AutoExposureErrorDetail,
  AutoExposureErrorDetailByCode,
  AutoExposureErrorRecord,
  AutoExposureInspection,
  AutoExposureInspectionInput,
  AutoExposureInvalidParameterDetail,
  AutoExposureReceipt,
  AutoExposureResetReason,
  AutoExposureStageFailedDetail,
  AutoExposureStaleGenerationDetail,
} from '../pipeline/standard-output/auto-exposure/inspection';
export {
  AutoExposureCapabilityUnavailableError,
  AutoExposureInvalidParameterError,
  AutoExposureStageFailedError,
  AutoExposureStaleGenerationError,
} from '../pipeline/standard-output/auto-exposure/inspection';

export interface LifecycleConstructionFailureDetail {
  readonly owner: string;
  readonly generation: number;
  readonly operation: 'create' | 'dispose';
  readonly resourceKind: DeviceResourceKind;
  readonly cause: unknown;
  readonly cleanupFailures: readonly {
    readonly resourceKind: DeviceResourceKind;
    readonly cause: unknown;
  }[];
  readonly receipt: DeviceScopeReceipt;
}

export class LifecycleConstructionError extends defineDetailError(
  'lifecycle-construction-failed',
  (detail: LifecycleConstructionFailureDetail) =>
    `lifecycle-construction-failed: ${detail.resourceKind} lifecycle transaction failed`,
  'all DeviceScope resources establish and terminate in order',
  'inspect detail and cleanupFailures, then recover or rebuild the DeviceScope',
) {}

const SURFACE_FAILURE_POLICY: Readonly<
  Record<SurfaceFailureCode, { readonly expected: string; readonly hint: string }>
> = {
  'surface-allocation-failed': {
    expected: 'the required surface resource can be allocated with its declared format and usage',
    hint: 'inspect the capability detail, release transient resources, and retry the candidate graph',
  },
  'surface-attachment-failed': {
    expected: 'the float target is renderable as the declared attachment',
    hint: 'verify float color attachment support and retry without hiding the failure',
  },
  'surface-sampled-read-failed': {
    expected: 'the float target can be sampled by the next post-processing stage',
    hint: 'verify sampled-read support for the declared format before rebuilding the graph',
  },
  'surface-view-domain-failed': {
    expected: 'surface storage and display views preserve their declared color domains',
    hint: 'repair the explicit format/domain pair and retry the candidate graph',
  },
  'surface-raw-endpoint-failed': {
    expected: 'the surface presentation endpoint has descriptor, acquisition, and validation proof',
    hint: 'run the concrete presentation probe; keep the last-known-good surface when proof is absent',
  },
};

/** Render-surface failure with an exhaustive code and actionable detail. */
export class RenderSurfaceError<
  Code extends SurfaceFailureCode = SurfaceFailureCode,
> extends Error {
  readonly code: Code;
  readonly expected: string;
  readonly hint: string;
  readonly detail: RenderSurfaceFailureDetail;

  constructor(code: Code, detail: RenderSurfaceFailureDetail) {
    const policy = SURFACE_FAILURE_POLICY[code];
    if (policy === undefined) throw new Error(`unknown render surface failure code: ${code}`);
    super(`[RenderSurfaceError ${code}] expected: ${policy.expected}; hint: ${policy.hint}`);
    this.name = 'RenderSurfaceError';
    this.code = code;
    this.expected = policy.expected;
    this.hint = policy.hint;
    this.detail = detail;
  }
}

export type { RenderSurfaceFailureDetail, SurfaceFailureCode, SurfaceFailureKind };

export type RenderSurfaceExpectedError = {
  readonly [Code in SurfaceFailureCode]: RenderSurfaceError<Code>;
}[SurfaceFailureCode];

/** Construct the closed surface error from its failure-stage discriminant. */
export function createRenderSurfaceError(
  kind: SurfaceFailureKind,
  detail: RenderSurfaceFailureDetail,
): RenderSurfaceExpectedError {
  return new RenderSurfaceError(`surface-${kind}-failed` as SurfaceFailureCode, detail);
}

export type LightResourceFailureReason = 'asset' | 'format' | 'capability' | 'capacity';

export interface LightResourceUnavailableDetail {
  readonly entity: number;
  readonly feature: 'ies' | 'cookie' | 'probe';
  readonly generation: number;
  readonly sourceKey: string;
  readonly reason: LightResourceFailureReason;
}

export class LightResourceUnavailableError extends defineRenderError(
  'light-resource-unavailable',
  (detail: LightResourceUnavailableDetail, expected: string, actual: string, hint: string) => ({
    message: `light-resource-unavailable: ${detail.feature} ${actual}`,
    expected,
    hint,
    detail,
  }),
) {}

export function createLightResourceUnavailable(input: {
  readonly entity: number;
  readonly feature: LightResourceUnavailableDetail['feature'];
  readonly generation: number;
  readonly sourceKey: string;
  readonly reason: LightResourceFailureReason;
  readonly expected: string;
  readonly actual: string;
  readonly hint: string;
}): LightResourceUnavailableError {
  return new LightResourceUnavailableError(
    {
      entity: input.entity,
      feature: input.feature,
      generation: input.generation,
      sourceKey: input.sourceKey,
      reason: input.reason,
    },
    input.expected,
    input.actual,
    input.hint,
  );
}

export interface TemporalFrameSubmitDetail {
  readonly reason: 'queue-submit-failed';
}

export class TemporalFrameSubmitError extends defineRenderError(
  'temporal-frame-submit-rejected',
  'the staged frame is accepted by queue.submit before temporal facts advance',
  'inspect the queue submission and retry the frame after the device is available',
  (reason: 'queue-submit-failed'): readonly [string, TemporalFrameSubmitDetail] => [
    `temporal-frame-submit-rejected: ${reason}`,
    { reason },
  ],
) {}

export type ShadowInvalidConfigBound =
  | { readonly kind: 'range'; readonly min: number; readonly max: number }
  | { readonly kind: 'lower-bound'; readonly operator: '>' | '>='; readonly value: number }
  | { readonly kind: 'allowed-values'; readonly values: readonly number[] };

export interface ShadowInvalidConfigDetail {
  readonly field: string;
  readonly actual: number;
  readonly bound: ShadowInvalidConfigBound;
  readonly reason: string;
}

function shadowBoundExpected(field: string, bound: ShadowInvalidConfigBound): string {
  switch (bound.kind) {
    case 'range':
      return `${field} in [${bound.min}, ${bound.max}]`;
    case 'lower-bound':
      return `${field} ${bound.operator} ${bound.value}`;
    case 'allowed-values':
      return `${field} in {${bound.values.join(', ')}}`;
  }
}

function shadowBoundReason(bound: ShadowInvalidConfigBound): string {
  switch (bound.kind) {
    case 'range':
      return `a value in [${bound.min}, ${bound.max}]`;
    case 'lower-bound':
      return `a value ${bound.operator} ${bound.value}`;
    case 'allowed-values':
      return `one of [${bound.values.join(', ')}]`;
  }
}

/** Structured error for Directional, Point, and Spot shadow component validation. */
export class ShadowInvalidConfigError extends defineRenderError(
  'shadow-invalid-config',
  (field: string, actual: number, bound: ShadowInvalidConfigBound, reason?: string) => {
    const resolvedReason = reason ?? shadowBoundReason(bound);
    return {
      message: `shadow component .${field} is invalid: ${resolvedReason}; got ${actual}`,
      expected: shadowBoundExpected(field, bound),
      hint: `set ${field} to ${resolvedReason}; got ${actual}`,
      detail: { field, actual, bound, reason: resolvedReason } as ShadowInvalidConfigDetail,
    };
  },
) {}

export interface EquirectProjectionFailureCause {
  readonly code: AssetError['code'] | RhiError['code'];
  readonly expected: string;
  readonly hint: string;
}

export interface EquirectProjectionFailedDetail {
  readonly handle: number;
  readonly cause: EquirectProjectionFailureCause;
}

export class EquirectProjectionFailedError extends defineRenderError(
  'equirect-projection-failed',
  (handle: number, cause: EquirectProjectionFailureCause) => ({
    message: `equirect handle ${handle} cubemap projection failed: ${cause.code}`,
    expected: `equirect handle ${handle} projects to a GPU cubemap + IBL precompute`,
    hint:
      `equirect handle ${handle} referenced by Skylight/SkyboxBackground failed projection with ` +
      `${cause.code} (${cause.hint}); fix detail.cause, then declare Skylight/SkyboxBackground with a new ` +
      `equirect handle. The projection is internal (no user upload call); the record arm does not retry`,
    detail: {
      handle,
      cause: { code: cause.code, expected: cause.expected, hint: cause.hint },
    } as EquirectProjectionFailedDetail,
  }),
) {}

export interface StandardClusterTransportUnavailableDetail {
  readonly requested: number;
  readonly admitted: 0;
}

export class StandardClusterTransportUnavailableError extends defineRenderError(
  'standard-cluster-transport-unavailable',
  'all requested local lights have a proven Cluster transport',
  'enable a proven Cluster storage transport before drawing',
  (
    requested: number,
    hint: string = 'enable a proven Cluster storage transport before drawing',
  ) => ({
    message: `Standard Cluster transport unavailable for ${requested} local lights`,
    hint,
    detail: { requested, admitted: 0 } as StandardClusterTransportUnavailableDetail,
  }),
) {}

export interface StandardProfileInvalidDetail {
  readonly field: string;
  readonly actual: unknown;
}

export class StandardProfileInvalidError extends defineRenderError(
  'standard-profile-invalid',
  (message: string, detail?: StandardProfileInvalidDetail) => {
    const resolved = detail ?? { field: 'profile', actual: message };
    const isGrid = resolved.field === 'clusterGrid';
    return {
      message,
      expected: isGrid
        ? 'clusterGrid.{x,y,z} each positive integer in [1, 64]'
        : 'StandardProfile contains only supported fields and values',
      hint: isGrid
        ? 'set clusterGrid.x, clusterGrid.y, and clusterGrid.z to positive integers in [1, 64]'
        : 'repair the Standard profile fields and retry setProfile',
      detail: resolved,
    };
  },
) {}

export class PointShadowAtlasUninitializedError extends defineStaticError(
  'point-shadow-atlas-uninitialized',
  'ShadowAtlas.faceView called before ensure(); the cube_array texture is not allocated',
  'ShadowAtlas.ensure() invoked before faceView()',
  'Gate faceView on isAllocated() or call ensure() once in the per-frame extract step before iterating face views',
) {}

export interface PointShadowAtlasBoundsViolationDetail {
  readonly axis: 'layer' | 'face';
  readonly value: number;
  readonly max: number;
}

export class PointShadowAtlasBoundsViolationError extends defineRenderError(
  'point-shadow-atlas-bounds-violation',
  (axis: 'layer' | 'face', value: number, max: number) => ({
    message: `ShadowAtlas.faceView ${axis} out of range: ${value} (must be in [0, ${max}))`,
    expected: `0 <= ${axis} < ${max}`,
    hint:
      axis === 'layer'
        ? `clamp PointLight.shadowAtlasLayer to [0, ${max}); the cap on layers equals PointLightShadow cardinality (4)`
        : `clamp face index to [0, ${max}); cube faces are indexed 0..5 in +X/-X/+Y/-Y/+Z/-Z order`,
    detail: { axis, value, max } as PointShadowAtlasBoundsViolationDetail,
  }),
) {}

export class VideoUploadUnsupportedError extends defineStaticError(
  'video-upload-unsupported',
  'video upload unsupported — no host video source for this VideoPlayer',
  'a host video source for the VideoPlayer entity; both the copy path and zero-copy importExternalTexture read it',
  'register a VideoSourceProvider that returns the HTMLVideoElement or VideoFrame for this entity, or render a static texture instead',
) {}

export class VertexStorageBufferUnavailableError extends defineStaticError(
  'vertex-storage-buffer-unavailable',
  'vertex-stage storage buffer unavailable — skinning cannot operate',
  'device.caps supports vertex-stage storage buffer (maxStorageBuffersPerShaderStage >= 1)',
  'this device does not support vertex-stage storage buffers; skinning requires vertex-stage storage buffer access (OOS-uniform-palette fallback not implemented)',
) {}

export interface VertexColorVariantConflictDetail {
  readonly authored: true;
  readonly authoredValue: string;
  readonly projected: boolean;
}

export class VertexColorVariantConflictError extends defineRenderError(
  'vertex-color-variant-conflict',
  (authoredValue: string, projected: boolean) => {
    const expected = `VERTEX_COLOR_AVAILABLE=${projected ? 'true' : 'false'}`;
    return {
      message: `authored vertex-color variant ${authoredValue} disagrees with projected ${expected}`,
      expected,
      hint: 'derive the shader variant from the mesh VertexLayoutProjection; COLOR_0 presence is a geometry fact',
      detail: { authored: true, authoredValue, projected } as VertexColorVariantConflictDetail,
    };
  },
) {}

export interface SkinPaletteOverflowDetail {
  readonly requestedBytes: number;
  readonly limit: number;
}

export class SkinPaletteOverflowError extends defineRenderError(
  'skin-palette-overflow',
  (requestedBytes: number, limit: number) => ({
    message: `skin palette buffer needs ${requestedBytes} B, exceeds device limit ${limit} B`,
    expected: `skinned joint palette (${requestedBytes} B) fits within device.limits.maxStorageBufferBindingSize (${limit} B)`,
    hint: 'palette buffer exceeds device maxStorageBufferBindingSize; reduce skinned entity count or split into multiple palette buffers (OOS-skin-palette-batch)',
    detail: { requestedBytes, limit } as SkinPaletteOverflowDetail,
  }),
) {}

export interface SkinDemandMissingDetail {
  readonly entityKey: number;
  readonly pass: 'main' | 'shadow';
}

export class SkinDemandMissingError extends defineRenderError(
  'skin-demand-missing',
  (entityKey: number, pass: 'main' | 'shadow') => ({
    message: `Skin draw for entity ${entityKey} (world ) was not demanded for this view`,
    expected:
      "every CPU-recorded Skin draw belongs to its view's ViewSkinDemand set (render-skin-demand, RenderQueue)",
    hint: `entity ${entityKey} of world  reached the ${pass} pass without a demanded Skin palette; the demand set derives from the view's ViewFrame rows and shadow casters, so a recorded row outside them means the recording selected a row its RenderQueue inputs did not name`,
    detail: { entityKey, pass } as SkinDemandMissingDetail,
  }),
) {}

export interface SkinMaterialMismatchDetail {
  readonly entity: number;
  readonly actualShader: string | undefined;
}

export class SkinMaterialMismatchError extends defineRenderError(
  'skin-material-mismatch',
  (entity: number, actualShader: string | undefined) => ({
    message: `Skin / material mismatch on entity ${entity}: expected forgeax::pbr-skin, got ${actualShader ?? '<empty>'}`,
    expected: "Skin entity's first material program module === 'forgeax::pbr-skin'",
    hint: `entity ${entity} has Skin but the first material program module is ${actualShader ?? '<empty>'}; pass skinned: true to Materials.standard / Materials.surface, load the mesh via the gltf importer (cooker auto-routes 'forgeax::pbr-skin' for skinned primitives), or remove the Skin component to render the entity unskinned`,
    detail: { entity, actualShader } as SkinMaterialMismatchDetail,
  }),
) {}

export interface MaterialSkinAttrMissingDetail {
  readonly entity: number;
  readonly missing: 'skinIndex' | 'skinWeight' | 'both';
}

export class MaterialSkinAttrMissingError extends defineRenderError(
  'material-skin-attr-missing',
  (entity: number, missing: 'skinIndex' | 'skinWeight' | 'both') => ({
    message: `material/skin attribute mismatch on entity ${entity}: pbr-skin material with mesh missing ${missing}`,
    expected: 'pbr-skin material requires mesh.attributes.skinIndex + skinWeight',
    hint: `entity ${entity} uses forgeax::pbr-skin but its MeshAsset is missing ${missing}; switch the entity to a skinned glTF mesh authored with JOINTS_0 + WEIGHTS_0, or change the material to a non-skin shader via Materials.standard / Materials.unlit`,
    detail: { entity, missing } as MaterialSkinAttrMissingDetail,
  }),
) {}

export interface TransmissionCapabilityMissingDetail {
  readonly material: string;
  readonly capability: 'transmission';
  readonly stage: 'prepare' | 'record';
  readonly lane: 'standard-forward';
  readonly format: string;
  readonly missing: readonly TransmissionCapabilityFact[];
}

export class TransmissionCapabilityMissingError extends defineRenderError(
  'transmission-capability-missing',
  'the renderer exposes the transmission capability for this material',
  'disable transmission or provide the renderer capability before drawing',
  (
    material: string,
    stage: 'prepare' | 'record',
    evidence: {
      readonly lane: 'standard-forward';
      readonly format: string;
      readonly missing: readonly TransmissionCapabilityFact[];
    },
  ): readonly [string, TransmissionCapabilityMissingDetail] => [
    `transmission capability is missing for material '${material}'`,
    { material, capability: 'transmission', stage, ...evidence },
  ],
) {}

export interface MaterialSampledTextureBudgetExceededDetail {
  readonly materialHandle: number;
  readonly limit: number;
  readonly required: number;
  readonly conflicts: readonly string[];
}

export class MaterialSampledTextureBudgetExceededError extends defineDetailError(
  'material-sampled-texture-budget-exceeded',
  (detail: MaterialSampledTextureBudgetExceededDetail) =>
    `material ${detail.materialHandle} needs ${detail.required} sampled textures with ${detail.conflicts.join(', ')}; device limit is ${detail.limit}`,
  'the material sampled-texture bindings fit the device per-stage limit',
  'remove optional material textures, select fitted direct multiscattering, pack shared transmission maps, or use a device with maxSampledTexturesPerShaderStage >= required',
) {}

export interface MaterialDomainMismatchDetail {
  readonly entity: number;
  readonly materialHandle: number;
  readonly consumer: 'MeshRenderer' | 'LightFunction';
  readonly expectedDomains: readonly string[];
  readonly actualDomain: string;
}

export class MaterialDomainMismatchError extends defineRenderError(
  'material-domain-mismatch',
  (detail: MaterialDomainMismatchDetail) => {
    const expectedList = detail.expectedDomains.join(' or ');
    return {
      message: `material-domain-mismatch: ${detail.consumer} on entity ${detail.entity} received '${detail.actualDomain}' material (handle ${detail.materialHandle}); expected ${expectedList}`,
      expected: `${detail.consumer} material has domain ${expectedList}`,
      hint:
        detail.consumer === 'LightFunction'
          ? "assign a MaterialAsset created with Materials.lightFunction(...) (domain: 'light-function') to LightFunction.material"
          : 'assign a surface-domain MaterialAsset (Materials.standard / Materials.surface / Materials.unlit) to MeshRenderer.materials',
      detail,
    };
  },
) {}

// -- RenderFeature errors ---------------------------------------------------

type RenderFeatureError =
  | RenderFeatureRegistrationConflictError
  | RenderFeatureStageFailedError
  | RenderFeatureCapabilityMissingError
  | RenderFeaturePassOrderConflictError
  | RenderFeaturePreparationFailedError
  | RenderFeaturePreparedStateMismatchError
  | RenderFeatureDrawRecordingFailedError
  | RenderFeatureInputUnavailableError
  | RenderFeatureBatchIncompleteError;

export type RenderFeatureErrorCode = RenderFeatureError['code'];

export interface RenderFeatureRegistrationConflictDetail {
  readonly featureIdentity: string;
  readonly order: number;
  readonly conflictingOrder: number;
}

export interface RenderFeatureCleanupFailure {
  readonly featureIdentity: string;
  readonly order: number;
  readonly code: string;
}

export interface RenderFeatureStageFailedDetail {
  readonly featureIdentity: string;
  readonly order: number;
  readonly stage: RenderFeatureStage;
  readonly recovery: RenderFeatureRecovery;
  readonly cleanupFailures?: readonly RenderFeatureCleanupFailure[];
  readonly cause?: unknown;
}

export interface RenderFeatureCapabilityMissingDetail {
  readonly featureIdentity: string;
  readonly order: number;
  readonly capability: RenderFeatureCapabilityKey;
}

export interface RenderFeaturePassOrderConflictDetail {
  readonly featureIdentity: string;
  readonly order: number;
  readonly passIdentity: string;
  readonly dependencyIdentity: string;
}

export interface RenderFeaturePreparationFailedDetail {
  readonly featureIdentity: string;
  readonly order: number;
  readonly stage: 'prepare';
  readonly operation: string;
  readonly resourceKind: PreparedKind | 'texture-view' | 'sampler' | 'uniform-data';
  readonly resourceName: string;
  readonly reason: string;
  readonly recovery: RenderFeatureRecovery;
}

export type RenderFeaturePreparedStateMismatchDetail = {
  readonly featureIdentity: string;
  readonly order: number;
  readonly stage: 'contribute';
  readonly operation: string;
  readonly resourceKind: PreparedKind;
  readonly recovery: RenderFeatureRecovery;
} & (
  | { readonly reason: 'missing-prepared-state'; readonly missingResource: string }
  | {
      readonly reason: 'foreign-feature';
      readonly expectedFeatureIdentity: string;
      readonly actualFeatureIdentity: string;
    }
  | {
      readonly reason: 'foreign-view';
      readonly expectedViewIdentity: string;
      readonly actualViewIdentity: string;
    }
  | {
      readonly reason: 'foreign-kind';
      readonly expectedKind: PreparedKind;
      readonly actualKind: PreparedKind;
    }
  | {
      readonly reason: 'generation-mismatch';
      readonly expectedGeneration: number;
      readonly actualGeneration: number;
    }
  | {
      readonly reason: 'device-generation-mismatch';
      readonly expectedGeneration: number;
      readonly actualGeneration: number;
    }
  | {
      readonly reason: 'layout-mismatch';
      readonly expectedLayout: string;
      readonly actualLayout: string;
    }
  | {
      readonly reason: 'format-mismatch';
      readonly expectedFormat: string;
      readonly actualFormat: string;
    }
);

export interface RenderFeatureDrawRecordingFailedDetail {
  readonly featureIdentity: string;
  readonly order: number;
  readonly stage: 'record';
  readonly operation: string;
  readonly resourceKind: PreparedKind;
  readonly reason: string;
  readonly backendReason: string;
  readonly recovery: RenderFeatureRecovery;
}

export type RenderFeatureInputUnavailableReason =
  | 'not-prepared'
  | 'view-frame-failed'
  | 'camera-configuration-rejected'
  | 'published-feature-unimplemented';

export interface RenderFeatureInputUnavailableDetail {
  readonly view: string;
  readonly reason: RenderFeatureInputUnavailableReason;
  readonly featureIdentity?: string;
}

export interface RenderFeatureBatchIncompleteDetail {
  readonly missing: readonly string[];
}

export type RenderFeatureErrorDetailByCode = {
  [Failure in RenderFeatureError as Failure['code']]: Failure['detail'];
};

export type RenderFeatureErrorDescriptor = {
  [Code in RenderFeatureErrorCode]: {
    readonly code: Code;
    readonly expected: string;
    readonly hint: string;
    readonly detail: RenderFeatureErrorDetailByCode[Code];
  };
}[RenderFeatureErrorCode];

const renderFeatureRecoveryHintByRecovery = {
  'next-frame': (featureIdentity: string, stage: RenderFeatureStage) =>
    `correct '${featureIdentity}' ${stage} data and retry on the next frame`,
  'renderer-recover': (featureIdentity: string, _stage: RenderFeatureStage) =>
    `wait for renderer recovery before retrying '${featureIdentity}'`,
  registration: (featureIdentity: string, _stage: RenderFeatureStage) =>
    `correct '${featureIdentity}' registration before retrying`,
} satisfies Record<
  RenderFeatureRecovery,
  (featureIdentity: string, stage: RenderFeatureStage) => string
>;

export class RenderFeatureRegistrationConflictError extends defineRenderError(
  'render-feature-registration-conflict',
  (featureIdentity: string, order: number, conflictingOrder: number) => ({
    message: `render feature registration conflict for '${featureIdentity}'`,
    expected: `feature identity '${featureIdentity}' is unique`,
    hint: `rename '${featureIdentity}' or remove the duplicate feature before registration`,
    detail: {
      featureIdentity,
      order,
      conflictingOrder,
    } as RenderFeatureRegistrationConflictDetail,
  }),
) {}

export class RenderFeatureStageFailedError extends defineRenderError(
  'render-feature-stage-failed',
  (
    featureIdentity: string,
    order: number,
    stage: RenderFeatureStage,
    recovery: RenderFeatureRecovery,
    cause?: unknown,
  ) => ({
    message: `render feature '${featureIdentity}' failed during ${stage}`,
    expected: `feature '${featureIdentity}' completes its ${stage} stage without an error`,
    hint: renderFeatureRecoveryHintByRecovery[recovery](featureIdentity, stage),
    detail: {
      featureIdentity,
      order,
      stage,
      recovery,
      ...(cause === undefined ? {} : { cause }),
    } as RenderFeatureStageFailedDetail,
  }),
) {}

export class RenderFeatureCapabilityMissingError extends defineRenderError(
  'render-feature-capability-missing',
  (
    featureIdentity: string,
    order: number,
    capability: RenderFeatureCapabilityMissingDetail['capability'],
  ) => ({
    message: `render feature '${featureIdentity}' requires missing capability '${capability}'`,
    expected: `device capability '${capability}' is available for feature '${featureIdentity}'`,
    hint: `disable '${featureIdentity}' or use a device with '${capability}' capability`,
    detail: { featureIdentity, order, capability } as RenderFeatureCapabilityMissingDetail,
  }),
) {}

export class RenderFeaturePassOrderConflictError extends defineRenderError(
  'render-feature-pass-order-conflict',
  (featureIdentity: string, order: number, passIdentity: string, dependencyIdentity: string) => ({
    message: `render feature '${featureIdentity}' pass order conflict`,
    expected: `feature pass '${passIdentity}' follows dependency '${dependencyIdentity}'`,
    hint: `reorder '${featureIdentity}' passes so '${passIdentity}' follows '${dependencyIdentity}'`,
    detail: {
      featureIdentity,
      order,
      passIdentity,
      dependencyIdentity,
    } as RenderFeaturePassOrderConflictDetail,
  }),
) {}

export class RenderFeaturePreparationFailedError extends defineRenderError(
  'render-feature-preparation-failed',
  (
    featureIdentity: string,
    order: number,
    operation: string,
    resourceKind: RenderFeaturePreparationFailedDetail['resourceKind'],
    resourceName: string,
    reason: string,
    recovery: RenderFeatureRecovery,
  ) => ({
    message: `render feature '${featureIdentity}' preparation failed for '${resourceName}'`,
    expected: `${resourceKind} '${resourceName}' is prepared during ${operation}`,
    hint: `repair '${resourceName}' and retry feature '${featureIdentity}' on ${recovery}`,
    detail: {
      featureIdentity,
      order,
      stage: 'prepare',
      operation,
      resourceKind,
      resourceName,
      reason,
      recovery,
    } as RenderFeaturePreparationFailedDetail,
  }),
) {}

export class RenderFeaturePreparedStateMismatchError extends defineDetailError(
  'render-feature-prepared-state-mismatch',
  (detail: RenderFeaturePreparedStateMismatchDetail) =>
    `render feature '${detail.featureIdentity}' prepared state mismatch`,
  (detail) => `${detail.resourceKind} state is compatible for '${detail.operation}'`,
  (detail) => `repair '${detail.reason}' for feature '${detail.featureIdentity}' and retry`,
) {}

export class RenderFeatureDrawRecordingFailedError extends defineRenderError(
  'render-feature-draw-recording-failed',
  (
    featureIdentity: string,
    order: number,
    operation: string,
    resourceKind: RenderFeatureDrawRecordingFailedDetail['resourceKind'],
    reason: string,
    backendReason: string,
    recovery: RenderFeatureRecovery,
  ) => ({
    message: `render feature '${featureIdentity}' draw recording failed`,
    expected: `${resourceKind} recording succeeds for '${operation}'`,
    hint: `repair '${reason}' and retry feature '${featureIdentity}' after ${recovery}`,
    detail: {
      featureIdentity,
      order,
      stage: 'record',
      operation,
      resourceKind,
      reason,
      backendReason,
      recovery,
    } as RenderFeatureDrawRecordingFailedDetail,
  }),
) {}

const renderFeatureInputUnavailableHint = {
  'not-prepared': 'register render-feature-views in the Render World that stages the view',
  'view-frame-failed': 'recover the view frame failure reported by render-view-frame',
  'camera-configuration-rejected': 'repair the reported camera Standard configuration',
  'published-feature-unimplemented':
    'install the published Feature on the receiving Renderer or stop publishing it',
} satisfies Record<RenderFeatureInputUnavailableReason, string>;

export class RenderFeatureInputUnavailableError extends defineDetailError(
  'render-feature-input-unavailable',
  (detail: RenderFeatureInputUnavailableDetail) =>
    `render view '${detail.view}' has no Feature frame input: ${detail.reason}`,
  (detail) => `render-feature-views prepares the Feature frame input of view '${detail.view}'`,
  (detail) => renderFeatureInputUnavailableHint[detail.reason],
) {}

export class RenderFeatureBatchIncompleteError extends defineDetailError(
  'render-feature-batch-incomplete',
  (detail: RenderFeatureBatchIncompleteDetail) =>
    `Feature frame sealed without Features: ${detail.missing.join(', ')}`,
  'every installed Feature joins the Renderer frame in RenderPrepare',
  'keep each installed render-feature:<id> system in RenderPrepare; install Features through the Renderer',
) {}

// -- Observation / SceneData / Temporal / Contract errors -------------------

export type ObservationUnavailableReason =
  | 'no-frame'
  | 'resource'
  | 'copy-src'
  | 'stale'
  | 'identity'
  | 'format'
  | 'readback-failed';

export interface ObservationUnavailableDetail {
  readonly reason: ObservationUnavailableReason;
  readonly recovery: 'draw-current-frame' | 'enable-copy-src' | 'retry-readback';
}

export class ObservationUnavailableError extends defineRenderError(
  'observation-unavailable',
  (reason: ObservationUnavailableReason, hint: string) => {
    const recovery: ObservationUnavailableDetail['recovery'] =
      reason === 'copy-src'
        ? 'enable-copy-src'
        : reason === 'resource' || reason === 'readback-failed'
          ? 'retry-readback'
          : 'draw-current-frame';
    return {
      message: `current-frame observation unavailable: ${reason}`,
      expected: 'a fresh producer-owned rgba16float current-frame observation',
      hint,
      detail: { reason, recovery } as ObservationUnavailableDetail,
    };
  },
) {}

export type SceneDataUnavailableReason =
  | 'capability-missing'
  | 'producer-missing'
  | 'coverage-incomplete'
  | 'renderer-recovering';

export interface SceneDataUnavailableDetail {
  readonly featureIdentity: string;
  readonly schema: SceneDataSchemaId;
  readonly lane: SceneDataLane;
  readonly reason: SceneDataUnavailableReason;
  readonly missingContributorIds: readonly string[];
  readonly missingContributors?: readonly StandardSceneDataMissingContributor[];
  readonly omittedMissingContributorCount: number;
  readonly recovery: 'enable-capability' | 'next-frame' | 'renderer-recover';
}

function freezeSceneDataProgram(
  program: StandardSceneDataContributorProgramFact['program'],
): StandardSceneDataContributorProgramFact['program'] {
  return program === undefined
    ? undefined
    : Object.freeze({ ...program, context: Object.freeze({ ...program.context }) });
}

function freezeSceneDataProgramFact(
  fact: StandardSceneDataContributorProgramFact,
): StandardSceneDataContributorProgramFact {
  return Object.freeze({
    ...fact,
    fragmentEntryPoints: Object.freeze([...fact.fragmentEntryPoints]),
    publicationIdentity:
      fact.publicationIdentity === undefined
        ? undefined
        : Object.freeze({ ...fact.publicationIdentity }),
    program: freezeSceneDataProgram(fact.program),
  });
}

export class SceneDataUnavailableError extends defineDetailError(
  'scene-data-unavailable',
  (detail: SceneDataUnavailableDetail) =>
    `scene data '${detail.schema}' unavailable for '${detail.featureIdentity}'`,
  'the requested semantic scene data is available for the active plan',
  (detail) =>
    detail.recovery === 'enable-capability'
      ? 'enable rgba16floatRenderable and retry the current frame'
      : detail.recovery === 'renderer-recover'
        ? 'wait for renderer recovery, then retry the frame'
        : 'restore the producer coverage and retry on the next frame',
  (detail) =>
    Object.freeze({
      ...detail,
      missingContributorIds: Object.freeze([...detail.missingContributorIds].slice(0, 32)),
      ...(detail.missingContributors === undefined
        ? {}
        : {
            missingContributors: Object.freeze(
              [...detail.missingContributors].slice(0, 32).map((contributor) =>
                Object.freeze({
                  ...contributor,
                  ...(contributor.sourceTuple === undefined
                    ? {}
                    : { sourceTuple: Object.freeze([...contributor.sourceTuple] as const) }),
                  publishedFragmentEntries: Object.freeze([
                    ...contributor.publishedFragmentEntries,
                  ]),
                  publicationIdentity:
                    contributor.publicationIdentity === undefined
                      ? undefined
                      : Object.freeze({ ...contributor.publicationIdentity }),
                  selectedProgram: freezeSceneDataProgram(contributor.selectedProgram),
                  programCandidates: Object.freeze(
                    contributor.programCandidates.map(freezeSceneDataProgramFact),
                  ),
                }),
              ),
            ),
          }),
      omittedMissingContributorCount: Math.max(
        detail.omittedMissingContributorCount,
        Math.max(0, detail.missingContributorIds.length - 32),
      ),
    }),
) {}

export class TaaUnavailableError extends defineRenderError(
  'taa-unavailable',
  'Standard TAA has a renderable rgba16float target and a complete resolve path',
  'enable rgba16float rendering or select none/fxaa explicitly; do not treat TAA as no-AA',
  (
    reason: 'capability' | 'topology' | 'history',
    observed?: string,
  ): readonly [
    string,
    { readonly reason: 'capability' | 'topology' | 'history'; readonly observed?: string },
  ] => [`taa-unavailable: ${reason}`, observed === undefined ? { reason } : { reason, observed }],
) {}

export interface FrameReceiptStaleDetail {
  readonly frameId: number;
  readonly receiptGeneration: number;
  readonly currentGeneration: number;
}

export class FrameReceiptStaleError extends defineDetailError<
  'frame-receipt-stale',
  FrameReceiptStaleDetail
>(
  'frame-receipt-stale',
  'frame receipt belongs to a retired device generation',
  'the observation receipt belongs to the active device generation',
  'draw a new frame and call observe with its returned FrameReceipt',
) {}

export interface RendererContractFailureDetail {
  readonly operation: 'construct' | 'attach' | 'draw' | 'request-observation' | 'observe';
  readonly cause: string;
}

export class RendererContractFailureError extends defineRenderError(
  'renderer-contract-failed',
  'renderer owner contracts remain valid at the public boundary',
  'repair the owner contract and retry the operation',
  (
    operation: RendererContractFailureDetail['operation'],
    cause: string,
  ): readonly [string, RendererContractFailureDetail] => [
    `renderer ${operation} contract failed: ${cause}`,
    { operation, cause },
  ],
) {}

export interface DebugOverlayFailedDetail {
  readonly reason: import('../render-contract').DebugOverlayFailureCode;
  readonly cause: unknown;
}

export class DebugOverlayFailedError extends defineRenderError(
  'debug-overlay-failed',
  'the debug overlay source, upload and pipeline succeed',
  'repair the owner named by detail.reason (source take, vertex upload, or overlay pipeline); the scene frame continues without the overlay',
  (
    reason: DebugOverlayFailedDetail['reason'],
    cause: unknown,
  ): readonly [string, DebugOverlayFailedDetail] => [
    `debug overlay skipped: ${reason}`,
    { reason, cause },
  ],
) {}

export interface EnvironmentSourceConflictDetail {
  readonly owners: readonly {
    readonly kind: 'image' | 'atmosphere';
    readonly entityKey: number;
    readonly sourceKey: string;
  }[];
}

export class EnvironmentSourceConflictError extends defineRenderError(
  'environment-source-conflict',
  'exactly one environment source owns the frame',
  'remove all but one image or atmosphere environment owner',
  (
    owners: readonly EnvironmentSourceConflictDetail['owners'][number][],
  ): readonly [string, EnvironmentSourceConflictDetail] => [
    'environment source owners conflict',
    { owners: owners.map((owner) => Object.freeze({ ...owner })) },
  ],
) {}

export interface FogCardinalityDetail {
  readonly count: number;
}

export class FogCardinalityError extends defineRenderError(
  'fog-cardinality',
  'zero or one Fog owner contributes to a frame',
  'remove extra Fog owners so the resource owner has at most one',
  (count: number): readonly [string, FogCardinalityDetail] => [
    `Fog owner cardinality is ${count}`,
    { count },
  ],
) {}

export interface TaaCapsInsufficientDetail {
  readonly required: readonly string[];
  readonly available: readonly string[];
}

export class TaaCapsInsufficientError extends defineRenderError(
  'taa-caps-insufficient',
  'the backend exposes the capabilities required by TAA',
  'select a backend with the required TAA capabilities or disable TAA on Camera',
  (
    required: readonly string[],
    available: readonly string[],
  ): readonly [string, TaaCapsInsufficientDetail] => [
    'TAA capabilities are insufficient',
    { required: [...required], available: [...available] },
  ],
) {}

export interface EnvironmentGenerationFailedDetail {
  readonly sourceKey: string;
  readonly stage: 'prepare' | 'build' | 'execute' | 'finish' | 'submit';
}

export class EnvironmentGenerationFailedError extends defineRenderError(
  'environment-generation-failed',
  'the selected environment generation completes its owner stage',
  'inspect the stage and sourceKey, then retry after correcting the environment',
  (
    sourceKey: string,
    stage: EnvironmentGenerationFailedDetail['stage'],
  ): readonly [string, EnvironmentGenerationFailedDetail] => [
    `environment generation failed during ${stage}`,
    { sourceKey, stage },
  ],
) {}

export interface AtmosphereInvalidParameterDetail {
  readonly field: string;
  readonly value: number;
}

export interface AtmosphereParameterRange {
  readonly min: number;
  readonly max: number;
}

export class AtmosphereInvalidParameterError extends defineRenderError(
  'atmosphere-invalid-parameter',
  (field: string, value: number, range: AtmosphereParameterRange) => {
    const rangeText = Number.isFinite(range.max)
      ? `[${range.min}, ${range.max}]`
      : `>= ${range.min}`;
    return {
      message: `Atmosphere.${field} is invalid`,
      expected: `Atmosphere.${field} must be finite and ${rangeText}`,
      hint: `set Atmosphere.${field} to a finite value ${rangeText}`,
      detail: { field, value } as AtmosphereInvalidParameterDetail,
    };
  },
) {}

export interface DynamicResolutionInvalidParameterDetail {
  readonly field: 'targetGpuMs' | 'minScale' | 'maxScale';
  readonly value: number;
  readonly expected: string;
}

export class DynamicResolutionInvalidParameterError extends defineDetailError(
  'dynamic-resolution-invalid-parameter',
  (detail: DynamicResolutionInvalidParameterDetail) =>
    `DynamicResolution.${detail.field} is invalid`,
  (detail) => `DynamicResolution.${detail.field} must be ${detail.expected}`,
  (detail) => `set DynamicResolution.${detail.field} to a value that is ${detail.expected}`,
) {}

export interface DynamicResolutionRequiresTaaDetail {
  readonly antialias: Exclude<Antialias, 'taa' | 'tsr'>;
}

export class DynamicResolutionRequiresTaaError extends defineDetailError<
  'dynamic-resolution-requires-taa',
  DynamicResolutionRequiresTaaDetail
>(
  'dynamic-resolution-requires-taa',
  'DynamicResolution requires temporal antialiasing',
  "DynamicResolution requires Camera.antialias to be 'taa' or 'tsr'",
  "set Camera.antialias to 'taa' or 'tsr', or remove DynamicResolution before retrying",
) {}

export interface DynamicResolutionTimingUnavailableDetail {
  readonly generation: number;
  readonly operation: 'timestamp-query';
}

export class DynamicResolutionTimingUnavailableError extends defineDetailError(
  'dynamic-resolution-timing-unavailable',
  (detail: DynamicResolutionTimingUnavailableDetail) =>
    `DynamicResolution timing is unavailable for generation ${detail.generation}`,
  'adaptive resolution receives a completed GPU timing sample',
  'use fixed minScale=maxScale or retry after timestamp support is available',
) {}

export type DynamicResolutionError =
  | DynamicResolutionInvalidParameterError
  | DynamicResolutionRequiresTaaError
  | DynamicResolutionTimingUnavailableError;

export class OutlineInvalidParameterError extends defineRenderError(
  'outline-invalid-parameter',
  (field: string, value: number, expected: string) => ({
    message: `Outline.${field} must be ${expected}`,
    expected,
    hint: `repair Outline.${field} on the active camera`,
    detail: { field, value } as { readonly field: string; readonly value: number },
  }),
) {}

export class LensFlareInvalidParameterError extends defineRenderError(
  'lens-flare-invalid-parameter',
  (
    field: keyof import('../components/lens-flare').LensFlareData,
    value: number,
    minimum: number,
    maximum: number,
  ) => ({
    message: `LensFlare.${field} is invalid`,
    expected: `finite LensFlare.${field} in [${minimum}, ${maximum}]`,
    hint: `repair LensFlare.${field} on the camera and retry`,
    detail: { field, value, minimum, maximum } as {
      readonly field: keyof import('../components/lens-flare').LensFlareData;
      readonly value: number;
      readonly minimum: number;
      readonly maximum: number;
    },
  }),
) {}

export class LightShaftsInvalidParameterError extends defineRenderError(
  'light-shafts-invalid-parameter',
  (
    field: keyof import('../components/light-shafts').LightShaftsData,
    value: number,
    minimum: number,
    maximum: number,
  ) => ({
    message: `LightShafts.${field} is invalid`,
    expected:
      field === 'samples'
        ? `integer LightShafts.samples in [${minimum}, ${maximum}]`
        : `finite LightShafts.${field} in [${minimum}, ${maximum}]`,
    hint: `repair LightShafts.${field} on the camera and retry`,
    detail: { field, value, minimum, maximum },
  }),
) {}

export class LensEffectsInvalidParameterError extends defineRenderError(
  'lens-effects-invalid-parameter',
  (
    field: keyof import('../components/lens-effects').LensEffectsData,
    value: number,
    minimum: number,
    maximum: number,
  ) => ({
    message: `LensEffects.${field} is invalid`,
    expected: `finite LensEffects.${field} in [${minimum}, ${maximum}]`,
    hint: `repair LensEffects.${field} on the camera and retry`,
    detail: { field, value, minimum, maximum } as {
      readonly field: keyof import('../components/lens-effects').LensEffectsData;
      readonly value: number;
      readonly minimum: number;
      readonly maximum: number;
    },
  }),
) {}

export interface BarrelDistortionInvalidParameterDetail {
  readonly field: 'width' | 'height' | 'strength' | 'centerX' | 'centerY';
  readonly value: number;
  readonly expected: string;
}

export class BarrelDistortionInvalidParameterError extends defineDetailError(
  'barrel-distortion-invalid-parameter',
  (detail: BarrelDistortionInvalidParameterDetail) => `BarrelDistortion.${detail.field} is invalid`,
  (detail) => `BarrelDistortion.${detail.field} must be ${detail.expected}`,
  (detail) => `set BarrelDistortion.${detail.field} to a value that is ${detail.expected}`,
) {}

export interface OwnerStageFailedDetail {
  readonly owner: 'environment' | 'temporal' | 'fog' | 'renderer';
  readonly stage: 'extract' | 'prepare' | 'record' | 'finish' | 'submit';
}

export class OwnerStageFailedError extends defineRenderError(
  'owner-stage-failed',
  'the owner completes its current frame stage',
  'inspect the owner and stage, keep the last-known-good frame, and retry',
  (
    owner: OwnerStageFailedDetail['owner'],
    stage: OwnerStageFailedDetail['stage'],
  ): readonly [string, OwnerStageFailedDetail] => [
    `${owner} owner failed during ${stage}`,
    { owner, stage },
  ],
) {}

// -- RendererOperationError -------------------------------------------------

export interface RendererOperationCause {
  readonly code: string;
  readonly expected: string;
  readonly hint: string;
  readonly detail?: unknown;
}

export interface RendererOperationDetailByCode {
  readonly 'frame-submit-rejected': {
    readonly operation: 'draw';
    readonly stage: 'build' | 'execute' | 'finish' | 'submit';
    readonly accepted: false;
    readonly cause?: RendererOperationCause;
  };
  readonly 'world-lease-invalid': {
    readonly operation: 'attach' | 'draw';
    readonly cause: RendererOperationCause;
  };
  readonly 'frame-input-invalid': {
    readonly operation:
      | 'draw'
      | 'set-profile'
      | 'set-output-color-space'
      | 'set-viewport-output'
      | 'request-observation';
    readonly cause: RendererOperationCause;
  };
  readonly 'scene-projection-failed': {
    readonly operation: 'draw';
    readonly cause: RendererOperationCause;
  };
  readonly 'asset-binding-failed': {
    readonly operation: 'draw';
    readonly cause: RendererOperationCause;
  };
  readonly 'feature-plan-failed': {
    readonly operation: 'draw';
    readonly cause: RendererOperationCause;
  };
  readonly 'graph-build-failed': {
    readonly operation: 'draw' | 'set-profile';
    readonly cause: RendererOperationCause;
  };
  readonly 'device-operation-failed': {
    readonly operation: 'draw' | 'complete-frame' | 'renderer-event';
    readonly frameId?: number;
    readonly deviceGeneration?: number;
    readonly cause: RendererOperationCause;
  };
  readonly 'surface-unavailable': {
    readonly operation: 'release-surface' | 'restore-surface';
    readonly cause: RendererOperationCause;
  };
  readonly 'renderer-state-invalid': {
    readonly operation:
      | 'draw'
      | 'set-profile'
      | 'set-output-color-space'
      | 'set-viewport-output'
      | 'request-observation'
      | 'recover'
      | 'dispose';
    readonly state: string;
    readonly cause?: RendererOperationCause;
  };
  readonly 'recovery-failed': {
    readonly operation: 'recover';
    readonly phase: RecoveryPhase;
    readonly oldGeneration: number;
    readonly candidateGeneration: number;
    readonly attempt: number;
    readonly elapsedMs: number;
    readonly retryable: boolean;
    readonly guidance: 'retry' | 'repair-owner' | 'rebuild-renderer';
    readonly owner: string;
    readonly resourceKind: string;
    readonly lastOutcome: RecoveryOutcome;
    readonly rehydratedRoots: number;
    readonly staleLossEvents: number;
    readonly cleanupFailures: readonly RendererOperationCause[];
    readonly cause: RendererOperationCause;
  };
  readonly 'cleanup-failed': {
    readonly operation: 'dispose';
    readonly causes: readonly RendererOperationCause[];
  };
}

export type RendererOperationErrorCode = keyof RendererOperationDetailByCode;

const RENDERER_OPERATION_ERROR_POLICY = {
  'frame-submit-rejected': {
    expected: 'the frame reaches queue acceptance before submission facts advance',
    hint: 'the aborted frame was not accepted; retain dependent gameplay isolation and retry through the frame owner',
  },
  'world-lease-invalid': {
    expected: 'every render World is represented by a live lease owned by this Renderer',
    hint: 'attach the World to this Renderer and use the returned lease',
  },
  'frame-input-invalid': {
    expected: 'the frame input references attached leases and a valid immutable RenderProfile',
    hint: 'repair the frame input and retry draw or setProfile',
  },
  'scene-projection-failed': {
    expected: 'the attached World projects into the renderer-owned RenderScene',
    hint: 'inspect the structured cause, repair the World publication, and retry draw',
  },
  'asset-binding-failed': {
    expected: 'all frame assets resolve to valid renderer-owned bindings',
    hint: 'inspect the structured cause, rebuild or cold-cook the asset, and retry draw',
  },
  'feature-plan-failed': {
    expected: 'every installed RenderFeature produces a valid declarative plan',
    hint: 'inspect the feature cause, repair its plan, and retry draw',
  },
  'graph-build-failed': {
    expected: 'the Standard graph builds from the active profile and feature plans',
    hint: 'inspect the graph cause, repair the profile or plan, and retry',
  },
  'device-operation-failed': {
    expected: 'the active device generation completes the renderer-owned operation',
    hint: 'inspect renderer state and the structured cause, then retry or recover',
  },
  'surface-unavailable': {
    expected: 'the presentation surface accepts the requested lifecycle operation',
    hint: 'inspect renderer state, then restore the surface or create a new Renderer',
  },
  'renderer-state-invalid': {
    expected: 'the Renderer is in a state that accepts the requested operation',
    hint: 'inspect renderer state and choose retry, restoreSurface, recover, or stop',
  },
  'recovery-failed': {
    expected: 'one recovery attempt publishes a complete replacement device generation',
    hint: 'inspect the structured cause and retry recover after the host-selected delay',
  },
  'cleanup-failed': {
    expected: 'Renderer disposal completes every registered cleanup in reverse ownership order',
    hint: 'inspect the ordered cleanup causes; the Renderer remains disposed and must not be reused',
  },
} as const satisfies Readonly<
  Record<RendererOperationErrorCode, { readonly expected: string; readonly hint: string }>
>;

/** Public renderer-operation failure with a code-narrowed structured detail. */
export class RendererOperationError<Code extends RendererOperationErrorCode> extends Error {
  readonly code: Code;
  readonly expected: string;
  readonly hint: string;
  readonly detail: RendererOperationDetailByCode[Code];

  constructor(code: Code, detail: RendererOperationDetailByCode[Code], options?: ErrorOptions) {
    const policy = RENDERER_OPERATION_ERROR_POLICY[code];
    super(`${code}: ${policy.expected}`, options);
    this.name = 'RendererOperationError';
    this.code = code;
    this.expected = policy.expected;
    this.hint = policy.hint;
    this.detail = detail;
  }
}

export type RendererExpectedOperationError = {
  readonly [Code in RendererOperationErrorCode]: RendererOperationError<Code>;
}[RendererOperationErrorCode];

// -- Points/Lines admission errors ------------------------------------------

export interface PointsLinesInvalidStyleDetail {
  readonly entity: number;
  readonly component: 'Points' | 'Lines' | 'Points/Lines';
  readonly field: string;
  readonly value: number | string | undefined;
  readonly expected: string;
}

export class PointsLinesInvalidStyleError extends defineDetailError(
  'points-lines-invalid-style',
  (detail: PointsLinesInvalidStyleDetail) => `invalid ${detail.component} style at ${detail.field}`,
  (detail) => detail.expected,
  (detail) =>
    `repair entity ${detail.entity} ${detail.component}.${detail.field} and retry admission`,
) {}

export interface PointsLinesTopologyMismatchDetail {
  readonly entity: number;
  readonly submesh: number;
  readonly expected: string;
  readonly actual: string;
}

export class PointsLinesTopologyMismatchError extends defineDetailError(
  'points-lines-topology-mismatch',
  (detail: PointsLinesTopologyMismatchDetail) =>
    `Points/Lines topology mismatch at submesh ${detail.submesh}`,
  (detail) => `submesh ${detail.submesh} topology is ${detail.expected}`,
  (detail) =>
    `rebuild entity ${detail.entity} with ${detail.expected} geometry before retrying Points/Lines admission`,
) {}

export interface PointsLinesStyleUnsupportedDetail {
  readonly lane: string;
  readonly field: string;
  readonly member: string;
  readonly supported: readonly string[];
}

export class PointsLinesStyleUnsupportedError extends defineDetailError(
  'points-lines-style-unsupported',
  (detail: PointsLinesStyleUnsupportedDetail) =>
    `unsupported Points/Lines ${detail.field} member ${detail.member}`,
  (detail) => `${detail.field} is one of ${detail.supported.join(', ')}`,
  (detail) => `use a supported Points/Lines ${detail.field} member or wait for a later milestone`,
) {}

export interface PointsLinesMaterialUnsupportedDetail {
  readonly entity: number;
  readonly material: string;
  readonly pass: string;
  readonly module: string;
  readonly reason: string;
}

export class PointsLinesMaterialUnsupportedError extends defineDetailError(
  'points-lines-material-unsupported',
  (detail: PointsLinesMaterialUnsupportedDetail) =>
    `Points/Lines material is unsupported on entity ${detail.entity}`,
  'one engine-owned unlit forward MaterialAsset pass',
  (detail) => `use Materials.unlit without a shadow-caster pass for entity ${detail.entity}`,
) {}

export interface PointsLinesBudgetExceededDetail {
  readonly lane: string;
  readonly requested: number;
  readonly limit: number;
  readonly unit: 'points' | 'segments' | 'vertices' | 'indices' | 'bytes' | 'draws';
}

export class PointsLinesBudgetExceededError extends defineDetailError(
  'points-lines-budget-exceeded',
  (detail: PointsLinesBudgetExceededDetail) => `Points/Lines ${detail.unit} budget exceeded`,
  (detail) => `${detail.unit} <= ${detail.limit}`,
  (detail) =>
    `reduce Points/Lines ${detail.unit} or split the entity into bounded equivalent batches`,
) {}

export interface PointsLinesPrepareFailedDetail {
  readonly owner: string;
  readonly generation: number;
  readonly stage: 'prepare';
  readonly cause: string;
  readonly lastKnownGood: boolean;
}

export class PointsLinesPrepareFailedError extends defineDetailError(
  'points-lines-prepare-failed',
  (detail: PointsLinesPrepareFailedDetail) =>
    `Points/Lines prepare failed at generation ${detail.generation}`,
  'the complete Points/Lines candidate validates before publication',
  (detail) =>
    detail.lastKnownGood
      ? 'retain the last known good candidate, repair the producer, and retry prepare'
      : 'repair the producer and retry prepare; the failed first candidate produces zero draw',
) {}

// -- RenderTarget / Snapshot / ExternalTexture errors -----------------------

export interface RenderTargetDescriptorInvalidDetail {
  readonly field: string;
  readonly value: unknown;
  readonly expected: string;
}

export class RenderTargetDescriptorInvalidError extends defineDetailError(
  'render-target-descriptor-invalid',
  (detail: RenderTargetDescriptorInvalidDetail) =>
    `render-target-descriptor-invalid: ${detail.field} does not satisfy ${detail.expected}`,
  (detail) => detail.expected,
  (detail) =>
    `set RenderTargetDescriptor.${detail.field} to the expected value, then retry create or resize`,
) {}

export interface RenderTargetCapabilityMissingDetail {
  readonly operation: 'create' | 'resize' | 'source' | 'readback';
  readonly requested: string;
  readonly capability: string;
  readonly actual: string;
}

export class RenderTargetCapabilityMissingError extends defineDetailError(
  'render-target-capability-missing',
  (detail: RenderTargetCapabilityMissingDetail) =>
    `render-target-capability-missing: ${detail.capability} does not admit ${detail.requested}`,
  (detail) => `${detail.capability} admits ${detail.requested}`,
  (detail) =>
    `choose an admitted target descriptor or use a backend providing ${detail.capability}`,
) {}

export interface RenderTargetLayerInvalidDetail {
  readonly operation: 'write' | 'readback';
  readonly layer: unknown;
  readonly shape: import('../targets/contracts').RenderTargetShape;
  readonly layerCount: number;
}

export class RenderTargetLayerInvalidError extends defineDetailError(
  'render-target-layer-invalid',
  (detail: RenderTargetLayerInvalidDetail) =>
    `render-target-layer-invalid: ${detail.operation} layer ${String(detail.layer)} is outside a ${detail.shape} target with ${detail.layerCount} layer(s)`,
  (detail) => `an integer layer in [0, ${detail.layerCount - 1}]`,
  (detail) =>
    detail.operation === 'write'
      ? 'set Camera.targetLayer to a layer (cube face, array layer, or 3D depth slice) of its Camera.target'
      : 'request a layer (cube face, array layer, or 3D depth slice) that exists in the target',
) {}

export type RenderTargetStateInvalidReason =
  | 'foreign-renderer'
  | 'destroyed'
  | 'uninitialized'
  | 'generation-mismatch'
  | 'readback-without-intent';

export interface RenderTargetStateInvalidDetail {
  readonly operation: 'inspect' | 'resize' | 'source' | 'readback' | 'snapshot' | 'destroy';
  readonly reason: RenderTargetStateInvalidReason;
  readonly state: 'uninitialized' | 'candidate' | 'active' | 'rebuilding' | 'destroyed';
  readonly generation: number;
}

export class RenderTargetStateInvalidError extends defineDetailError(
  'render-target-state-invalid',
  (detail: RenderTargetStateInvalidDetail) =>
    `render-target-state-invalid: ${detail.operation} cannot use ${detail.reason}`,
  (detail) => `target state permits ${detail.operation}`,
  'use the Renderer that created the target, then initialize, recover, or stop using the destroyed token',
) {}

export interface RenderTargetOperationFailedDetail {
  readonly operation: 'create' | 'resize' | 'source' | 'readback' | 'destroy' | 'recover';
  readonly stage: 'allocation' | 'compile' | 'write' | 'submit' | 'copy' | 'retire';
  readonly generation: number;
  readonly cause: unknown;
  readonly recovery: 'retry' | 'recover' | 'retain-last-known-good';
}

export class RenderTargetOperationFailedError extends defineDetailError(
  'render-target-operation-failed',
  (detail: RenderTargetOperationFailedDetail) =>
    `render-target-operation-failed: ${detail.operation} failed during ${detail.stage}`,
  (detail) => `${detail.operation} completes ${detail.stage}`,
  'inspect detail.cause, then retry, recover the Renderer, or retain the last-known-good generation',
) {}

export type FramebufferSnapshotFailureReason =
  | 'request-invalid'
  | 'target-incompatible'
  | 'writer-conflict'
  | 'source-unavailable'
  | 'source-out-of-bounds'
  | 'destination-out-of-bounds'
  | 'destination-invalidated';

export interface FramebufferSnapshotFailedDetail {
  readonly reason: FramebufferSnapshotFailureReason;
  readonly expected: string;
  readonly actual: unknown;
  readonly frameId?: number;
}

const FRAMEBUFFER_SNAPSHOT_HINTS: Readonly<Record<FramebufferSnapshotFailureReason, string>> = {
  'request-invalid':
    'pass non-negative integer region/destination values with width and height >= 1',
  'target-incompatible':
    'create a 2d rgba16float RenderTarget with sampleCount 1, mipLevels 1 and sampled=true',
  'writer-conflict':
    'give the snapshot its own target; a camera, capture or other snapshot already writes it this frame',
  'source-unavailable':
    'draw a frame whose Standard scene color is rendered by the requested camera (CameraView frames need request.camera)',
  'source-out-of-bounds':
    'keep the region inside the camera scene-color extent reported in detail.actual',
  'destination-out-of-bounds': 'keep destination + region inside the current target extent',
  'destination-invalidated':
    'the target was resized, recovered or rewritten before observe; request a new snapshot',
};

export class FramebufferSnapshotFailedError extends defineDetailError(
  'framebuffer-snapshot-failed',
  (detail: FramebufferSnapshotFailedDetail) => `framebuffer-snapshot-failed: ${detail.reason}`,
  (detail) => detail.expected,
  (detail) => FRAMEBUFFER_SNAPSHOT_HINTS[detail.reason],
) {}

export interface ReflectionProbeBudgetExceededDetail {
  readonly actual: number;
  readonly budget: number;
}

export type ExternalTextureInvalidReason =
  | 'format'
  | 'dimension'
  | 'usage'
  | 'device-mismatch'
  | 'device-lost'
  | 'source-unsupported'
  | 'capability-absent';

export interface ExternalTextureInvalidDetail {
  readonly operation: 'import' | 'replace' | 'native-device';
  readonly kind: 'gpu-texture' | 'video';
  readonly reason: ExternalTextureInvalidReason;
  readonly actual: string;
}

export class ExternalTextureInvalidError extends defineRenderError(
  'external-texture-invalid',
  (detail: ExternalTextureInvalidDetail, expected: string, hint: string) => ({
    message: `external-texture-invalid: ${detail.kind} ${detail.reason} (${detail.actual})`,
    expected,
    hint,
    detail,
  }),
) {}

export type ExternalTextureStateInvalidReason =
  | 'released'
  | 'stale-generation'
  | 'source-expired'
  | 'foreign-renderer';

export interface ExternalTextureStateInvalidDetail {
  readonly operation: 'bind' | 'replace' | 'release';
  readonly reason: ExternalTextureStateInvalidReason;
  readonly generation: number;
}

export class ExternalTextureStateInvalidError extends defineDetailError(
  'external-texture-state-invalid',
  (detail: ExternalTextureStateInvalidDetail) =>
    `external-texture-state-invalid: ${detail.operation} cannot use ${detail.reason}`,
  'a live external texture imported by this renderer at its current generation',
  (detail) =>
    detail.reason === 'stale-generation'
      ? 'after recover(), create a GPUTexture on renderer.nativeDevice() and replace() or import it again'
      : detail.reason === 'released'
        ? 'import the texture again; a released handle never binds'
        : detail.reason === 'source-expired'
          ? 'replace() with a decoded source: an open VideoFrame, or a video with readyState >= HAVE_CURRENT_DATA'
          : 'bind the source only in Worlds drawn by the Renderer that imported it',
) {}

export class ReflectionProbeBudgetExceededError extends defineRenderError(
  'reflection-probe-budget-exceeded',
  (actual: number, budget: number) => ({
    message: `reflection-probe-budget-exceeded: ${actual} > ${budget}`,
    expected: `reflection probe work <= ${budget}`,
    hint: 'reduce probe updates for this frame or raise the RenderProfile probe budget',
    detail: { actual, budget } as ReflectionProbeBudgetExceededDetail,
  }),
) {}

export interface RenderIntentInvalidDetail {
  readonly component: 'CubeCamera' | 'ReflectionProbe';
  readonly field: 'updateIntent';
  readonly value: number;
  readonly allowed: readonly [0, 1, 2];
}

export class RenderIntentInvalidError extends defineRenderError(
  'render-intent-invalid',
  (component: RenderIntentInvalidDetail['component'], value: number) => ({
    message: `render-intent-invalid: ${component}.updateIntent is not an admitted value`,
    expected: `${component}.updateIntent is one of 0, 1, or 2`,
    hint: `set ${component}.updateIntent to 0, 1, or 2`,
    detail: {
      component,
      field: 'updateIntent',
      value,
      allowed: [0, 1, 2],
    } as RenderIntentInvalidDetail,
  }),
) {}

// -- Volume / Projector / CameraView / StereoCamera errors ------------------

export interface VolumeOwnerBudgetExceededDetail {
  /** Valid VolumetricFog owners in the rendered World. */
  readonly ownerCount: number;
  /** Owners one view integrates (`MAX_VOLUMETRIC_FOG_OWNERS`). */
  readonly budget: number;
  /** Input positions (World query order) of the owners skipped this frame. */
  readonly dropped: readonly number[];
}

/**
 * Warning: more local volumes than one view integrates. The most important
 * `budget` owners (largest bounds relative to their distance from the camera)
 * still draw; the rest are skipped until the count falls back within budget.
 */
export class VolumeOwnerBudgetExceededError extends defineRenderError(
  'volume-owner-budget-exceeded',
  (ownerCount: number, budget: number, dropped: readonly number[]) => ({
    // The console shows only the message, so it carries the limit and the outcome.
    message: `volume-owner-budget-exceeded: ${ownerCount} VolumetricFog owners; the ${budget} most important by screen contribution render, ${dropped.length} are skipped`,
    expected: `at most ${budget} VolumetricFog owners per rendered World`,
    hint: 'merge nearby media into one owner (a shared density texture or one uniform box), remove distant owners, or let the camera-ranked budget choose',
    detail: { ownerCount, budget, dropped } as VolumeOwnerBudgetExceededDetail,
  }),
) {}

export interface VolumeDensityShapeMismatchDetail {
  readonly guid: string;
  readonly viewDimension: string;
}

export class VolumeDensityShapeMismatchError extends defineRenderError(
  'volume-density-shape-mismatch',
  'density is a linear 3D TextureAsset, or sampling is uniform',
  "bind a verified linear texture with viewDimension 3d, or set sampling 'uniform' for a constant medium",
  (guid: string, viewDimension: string): readonly [string, VolumeDensityShapeMismatchDetail] => [
    `volume-density-shape-mismatch: ${viewDimension} density is not 3d`,
    { guid, viewDimension },
  ],
) {}

export interface VolumeInvalidBoundsDetail {
  readonly min: readonly [number, number, number];
  readonly max: readonly [number, number, number];
}

export class VolumeInvalidBoundsError extends defineDetailError<
  'volume-invalid-bounds',
  VolumeInvalidBoundsDetail
>(
  'volume-invalid-bounds',
  'volume-invalid-bounds: bounds must be finite and non-degenerate',
  'bounds are finite and max is greater than min on every axis',
  'set finite non-degenerate volume bounds',
) {}

export interface VolumeInvalidParametersDetail {
  readonly field: string;
  readonly value: unknown;
}

export class VolumeInvalidParametersError extends defineRenderError(
  'volume-invalid-parameters',
  'volume parameters remain finite and inside their closed ranges',
  'repair optics or sampling (noise, density, density-albedo, uniform); density-albedo requires linear rgba8unorm or rgba16float',
  (
    input: {
      readonly maxDistance?: number;
      readonly anisotropy?: number;
      readonly sampling?: string;
    },
    detail?: VolumeInvalidParametersDetail,
  ): readonly [string, VolumeInvalidParametersDetail] => {
    const invalidSampling =
      input.sampling !== undefined &&
      input.sampling !== 'noise' &&
      input.sampling !== 'density' &&
      input.sampling !== 'density-albedo' &&
      input.sampling !== 'uniform';
    const field = invalidSampling
      ? 'sampling'
      : input.maxDistance !== undefined && input.maxDistance <= 0
        ? 'maxDistance'
        : 'parameters';
    const value = invalidSampling
      ? input.sampling
      : field === 'maxDistance'
        ? input.maxDistance
        : input.anisotropy;
    return [
      `volume-invalid-parameters: ${detail?.field ?? field} is outside the authored range`,
      detail ?? { field, value },
    ];
  },
) {}

export type VolumeError =
  | VolumeOwnerBudgetExceededError
  | VolumeDensityShapeMismatchError
  | VolumeInvalidBoundsError
  | VolumeInvalidParametersError;

export interface ProjectorBindingDetail {
  readonly guid: string;
  readonly status: 'pending' | 'invalid' | 'bind-failed';
}

export class ProjectorBindingError extends defineRenderError(
  'projector-binding-failed',
  'authored projector is accepted and bound for both surface and volume',
  'inspect the projector Meta/Pack receipt, repair the source, and retry with the same GUID',
  (
    guid: string,
    status: ProjectorBindingDetail['status'],
  ): readonly [string, ProjectorBindingDetail] => [
    `projector binding failed for ${guid}: ${status}`,
    { guid, status },
  ],
) {}

export class CameraViewInvalidError extends defineRenderError(
  'camera-view-invalid',
  (field: string, value: unknown, expected: string) => ({
    message: `Invalid CameraView.${field}`,
    expected,
    hint: `repair CameraView.${field} before drawing again`,
    detail: { field, value } as { readonly field: string; readonly value: unknown },
  }),
) {}

export class StereoCameraInvalidError extends defineRenderError(
  'stereo-camera-invalid',
  (
    field: import('../components/stereo-camera').StereoCameraInvalidField,
    value: unknown,
    expected: string,
  ) => ({
    message: `Invalid StereoCamera.${field}`,
    expected,
    hint:
      field === 'projection' || field === 'target' || field === 'planarReflection'
        ? `remove StereoCamera or the conflicting Camera ${field} before drawing again`
        : `repair StereoCamera.${field} before drawing again`,
    detail: { field, value } as {
      readonly field: import('../components/stereo-camera').StereoCameraInvalidField;
      readonly value: unknown;
    },
  }),
) {}

// -- RenderErrorCode / RenderError closed unions ----------------------------

export type RenderErrorCode = RenderError['code'];

export type RenderError =
  | SceneSdfUnavailableError
  | CameraViewInvalidError
  | StereoCameraInvalidError
  | import('../decals/component').ProjectedDecalInvalidError
  | import('../components/planar-reflection').PlanarReflectionInvalidError
  | RenderPublicationError
  | LifecycleConstructionError
  | AutoExposureError
  | RendererExpectedOperationError
  | FrameReceiptStaleError
  | RendererContractFailureError
  | DebugOverlayFailedError
  | ObservationUnavailableError
  | SceneDataUnavailableError
  | TaaUnavailableError
  | ShadowInvalidConfigError
  | EquirectProjectionFailedError
  | StandardClusterTransportUnavailableError
  | StandardProfileInvalidError
  | PointShadowAtlasUninitializedError
  | PointShadowAtlasBoundsViolationError
  | VideoUploadUnsupportedError
  | VertexStorageBufferUnavailableError
  | VertexColorVariantConflictError
  | SkinPaletteOverflowError
  | SkinMaterialMismatchError
  | SkinDemandMissingError
  | MaterialSkinAttrMissingError
  | TransmissionCapabilityMissingError
  | MaterialDomainMismatchError
  | MaterialSampledTextureBudgetExceededError
  | RenderFeatureError
  | EnvironmentSourceConflictError
  | FogCardinalityError
  | SunCardinalityError
  | TaaCapsInsufficientError
  | EnvironmentGenerationFailedError
  | AtmosphereInvalidParameterError
  | OutlineInvalidParameterError
  | BarrelDistortionInvalidParameterError
  | LensEffectsInvalidParameterError
  | LensFlareInvalidParameterError
  | LightShaftsInvalidParameterError
  | CloudLayerError
  | DynamicResolutionInvalidParameterError
  | DynamicResolutionRequiresTaaError
  | DynamicResolutionTimingUnavailableError
  | MotionBlurValidationError
  | OwnerStageFailedError
  | PointsLinesInvalidStyleError
  | PointsLinesTopologyMismatchError
  | PointsLinesStyleUnsupportedError
  | PointsLinesMaterialUnsupportedError
  | PointsLinesBudgetExceededError
  | PointsLinesPrepareFailedError
  | LightResourceUnavailableError
  | RenderTargetDescriptorInvalidError
  | RenderTargetCapabilityMissingError
  | RenderTargetLayerInvalidError
  | RenderTargetStateInvalidError
  | RenderTargetOperationFailedError
  | FramebufferSnapshotFailedError
  | ExternalTextureInvalidError
  | ExternalTextureStateInvalidError
  | ReflectionProbeBudgetExceededError
  | RenderIntentInvalidError
  | ProjectorBindingError
  | VolumeError;
