import type { AssetError } from '@forgeax/engine-types';

import type { RhiError } from '@forgeax/engine-types/internal/rhi';
import type { CloudLayerError } from './cloud-errors.js';
import type { RenderPublicationError } from './color-space.js';
import type { StructuredRenderDetailError } from './error-factory.js';
import { defineDetailError, defineRenderError } from './error-factory.js';
import type { RecoveryOutcome } from './error-recover.js';
import type { SceneSdfUnavailableError } from './error-scene-sdf.js';
import type {
  MotionBlurValidationError,
  PreparedKind,
  RenderFeatureCapabilityKey,
  RenderFeatureRecovery,
  RenderFeatureStage,
} from './feature-plan-types.js';
import type {
  SceneDataLane,
  SceneDataSchemaId,
  StandardSceneDataMissingContributor,
} from './scene-data-catalog.js';
import type { AutoExposureError } from './standard-profile.js';
import type { RecoveryPhase } from './viewport-hit-proxy.js';
export type LightResourceFailureReason = 'asset' | 'format' | 'capability' | 'capacity';
export type LightResourceUnavailableDetail = Readonly<Record<'entity' | 'generation', number>> & {
  readonly feature: 'ies' | 'cookie';
  readonly sourceKey: string;
  readonly reason: LightResourceFailureReason;
};
export class LightResourceUnavailableError extends defineRenderError(
  'light-resource-unavailable',
  (detail: LightResourceUnavailableDetail, _expected: string, _actual: string, _hint: string) => ({
    message: 'light-resource-unavailable',
    expected: 'light-resource-unavailable',
    hint: 'light-resource-unavailable',
    detail: detail,
  }),
) {}
export function createLightResourceUnavailable(
  input: Readonly<Record<'entity' | 'generation', number>> &
    Readonly<Record<'sourceKey' | 'expected' | 'actual' | 'hint', string>> & {
      readonly feature: LightResourceUnavailableDetail['feature'];
      readonly reason: LightResourceFailureReason;
    },
): LightResourceUnavailableError {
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
export type ShadowInvalidConfigBound =
  | { readonly kind: 'range'; readonly min: number; readonly max: number }
  | { readonly kind: 'lower-bound'; readonly operator: '>' | '>='; readonly value: number }
  | { readonly kind: 'allowed-values'; readonly values: readonly number[] };
export type ShadowInvalidConfigDetail = Readonly<Record<'field' | 'reason', string>> & {
  readonly actual: number;
  readonly bound: ShadowInvalidConfigBound;
};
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
export type EquirectProjectionFailureCause = Readonly<Record<'expected' | 'hint', string>> & {
  readonly code: AssetError['code'] | RhiError['code'];
};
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
export interface RenderFeaturePassOrderConflictDetail {
  readonly featureIdentity: string;
  readonly order: number;
  readonly passIdentity: string;
  readonly dependencyIdentity: string;
}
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
export type RenderFeatureErrorCode = RenderFeatureError['code'];
export type RenderFeatureRegistrationConflictDetail = Readonly<
  Record<'order' | 'conflictingOrder', number>
> & { readonly featureIdentity: string };
export type RenderFeatureCleanupFailure = Readonly<Record<'featureIdentity' | 'code', string>> & {
  readonly order: number;
};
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
export type RenderFeaturePreparationFailedDetail = Readonly<
  Record<'featureIdentity' | 'operation' | 'resourceName' | 'reason', string>
> & {
  readonly recovery: RenderFeatureRecovery;
  readonly resourceKind: PreparedKind | 'texture-view' | 'sampler' | 'uniform-data';
  readonly stage: 'prepare';
  readonly order: number;
};
export type RenderFeaturePreparedStateMismatchDetail = (Readonly<
  Record<'featureIdentity' | 'operation', string>
> & {
  readonly order: number;
  readonly stage: 'contribute';
  readonly resourceKind: PreparedKind;
  readonly recovery: RenderFeatureRecovery;
}) &
  (
    | { readonly reason: 'missing-prepared-state'; readonly missingResource: string }
    | (Readonly<Record<'expectedFeatureIdentity' | 'actualFeatureIdentity', string>> & {
        readonly reason: 'foreign-feature';
      })
    | (Readonly<Record<'expectedViewIdentity' | 'actualViewIdentity', string>> & {
        readonly reason: 'foreign-view';
      })
    | (Readonly<Record<'expectedKind' | 'actualKind', PreparedKind>> & {
        readonly reason: 'foreign-kind';
      })
    | (Readonly<Record<'expectedGeneration' | 'actualGeneration', number>> & {
        readonly reason: 'generation-mismatch';
      })
    | (Readonly<Record<'expectedGeneration' | 'actualGeneration', number>> & {
        readonly reason: 'device-generation-mismatch';
      })
    | (Readonly<Record<'expectedLayout' | 'actualLayout', string>> & {
        readonly reason: 'layout-mismatch';
      })
    | (Readonly<Record<'expectedFormat' | 'actualFormat', string>> & {
        readonly reason: 'format-mismatch';
      })
  );
export type RenderFeatureErrorDetailByCode = {
  [Failure in RenderFeatureError as Failure['code']]: Failure['detail'];
};
export type RenderFeatureErrorDescriptor = {
  [Code in RenderFeatureErrorCode]: Readonly<Record<'expected' | 'hint', string>> & {
    readonly code: Code;
    readonly detail: RenderFeatureErrorDetailByCode[Code];
  };
}[RenderFeatureErrorCode];
export class RenderFeatureRegistrationConflictError extends defineRenderError(
  'render-feature-registration-conflict',
  (featureIdentity: string, order: number, conflictingOrder: number) => ({
    message: 'render-feature-registration-conflict',
    expected: 'render-feature-registration-conflict',
    hint: 'render-feature-registration-conflict',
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
    message: 'render-feature-stage-failed',
    expected: 'render-feature-stage-failed',
    hint: 'render-feature-stage-failed',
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
    message: 'render-feature-capability-missing',
    expected: 'render-feature-capability-missing',
    hint: 'render-feature-capability-missing',
    detail: { featureIdentity, order, capability } as RenderFeatureCapabilityMissingDetail,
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
    message: 'render-feature-preparation-failed',
    expected: 'render-feature-preparation-failed',
    hint: 'render-feature-preparation-failed',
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
export class RenderFeaturePreparedStateMismatchError extends defineDetailError<
  'render-feature-prepared-state-mismatch',
  RenderFeaturePreparedStateMismatchDetail
>('render-feature-prepared-state-mismatch', 'render-feature-prepared-state-mismatch') {}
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
export type SceneDataUnavailableReason = 'missing' | 'invalid' | 'stale' | 'unavailable' | string;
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
export class SceneDataUnavailableError extends defineDetailError<
  'scene-data-unavailable',
  SceneDataUnavailableDetail
>('scene-data-unavailable', 'scene-data-unavailable') {}
export interface RendererContractFailureDetail {
  readonly operation: 'construct' | 'attach' | 'draw' | 'request-observation' | 'observe';
  readonly cause: string;
}
export class RendererContractFailureError extends defineRenderError(
  'renderer-contract-failed',
  'renderer-contract-failed',
  'renderer-contract-failed',
  (
    operation: RendererContractFailureDetail['operation'],
    cause: string,
  ): readonly [string, RendererContractFailureDetail] => [
    `renderer ${operation} contract failed: ${cause}`,
    { operation, cause },
  ],
) {}
export interface DynamicResolutionInvalidParameterDetail {
  readonly field: 'targetGpuMs' | 'minScale' | 'maxScale';
  readonly value: number;
  readonly expected: string;
}
export class DynamicResolutionInvalidParameterError extends defineDetailError<
  'dynamic-resolution-invalid-parameter',
  DynamicResolutionInvalidParameterDetail
>(
  'dynamic-resolution-invalid-parameter',
  (d) => d.expected,
  (d) => `${d.field}: ${d.expected}`,
  (d) => d.field,
) {}
export class LensFlareInvalidParameterError extends defineRenderError(
  'lens-flare-invalid-parameter',
  (
    field: 'intensity' | 'threshold' | 'bokehSize' | 'tint' | 'ghostTints' | 'ghostScales',
    value: number,
    minimum: number,
    maximum: number,
  ) => ({
    message: 'lens-flare-invalid-parameter',
    expected: 'lens-flare-invalid-parameter',
    hint: 'lens-flare-invalid-parameter',
    detail: { field, value, minimum, maximum } as Readonly<
      Record<'value' | 'minimum' | 'maximum', number>
    > & {
      readonly field:
        | 'intensity'
        | 'threshold'
        | 'bokehSize'
        | 'tint'
        | 'ghostTints'
        | 'ghostScales';
    },
  }),
) {}
export class LightShaftsInvalidParameterError extends defineRenderError(
  'light-shafts-invalid-parameter',
  (
    field:
      | 'occlusionMaskDarkness'
      | 'occlusionDepthRange'
      | 'bloomScale'
      | 'bloomThreshold'
      | 'bloomMaxBrightness'
      | 'bloomTint'
      | 'lightShaftOverrideDirection',
    value: number,
    minimum: number,
    maximum: number,
  ) => ({
    message: `Invalid light shaft parameter ${field}`,
    expected:
      field === 'occlusionDepthRange'
        ? 'finite depth in (0, 10000000] metres'
        : `finite number in [${minimum}, ${maximum}]`,
    hint: `repair ${field} on the directional light and retry`,
    detail: { field, value, minimum, maximum },
  }),
) {}
export class LensEffectsInvalidParameterError extends defineRenderError(
  'lens-effects-invalid-parameter',
  (
    field:
      | 'vignetteIntensity'
      | 'vignetteRadius'
      | 'vignetteSoftness'
      | 'vignetteColor'
      | 'chromaticAberration'
      | 'chromaticAberrationStartOffset'
      | 'grainIntensity'
      | 'grainSize',
    value: number,
    minimum: number,
    maximum: number,
  ) => ({
    message: 'lens-effects-invalid-parameter',
    expected: 'lens-effects-invalid-parameter',
    hint: 'lens-effects-invalid-parameter',
    detail: { field, value, minimum, maximum } as Readonly<
      Record<'value' | 'minimum' | 'maximum', number>
    > & {
      readonly field:
        | 'vignetteIntensity'
        | 'vignetteRadius'
        | 'vignetteSoftness'
        | 'vignetteColor'
        | 'chromaticAberration'
        | 'chromaticAberrationStartOffset'
        | 'grainIntensity'
        | 'grainSize';
    },
  }),
) {}
export type RendererOperationCause = Readonly<Record<'code' | 'expected' | 'hint', string>> & {
  readonly detail?: unknown;
};
export type RendererOperationDetailByCode = Readonly<
  Record<
    'scene-projection-failed' | 'asset-binding-failed' | 'feature-plan-failed',
    { readonly operation: 'draw'; readonly cause: RendererOperationCause }
  >
> & {
  readonly 'cleanup-failed': {
    readonly operation: 'dispose';
    readonly causes: readonly RendererOperationCause[];
  };
  readonly 'recovery-failed': Readonly<
    Record<'oldGeneration' | 'candidateGeneration' | 'attempt', number>
  > &
    Readonly<Record<'elapsedMs' | 'rehydratedRoots' | 'staleLossEvents', number>> &
    Readonly<Record<'owner' | 'resourceKind', string>> & {
      readonly operation: 'recover';
      readonly phase: RecoveryPhase;
      readonly retryable: boolean;
      readonly guidance: 'retry' | 'repair-owner' | 'rebuild-renderer';
      readonly lastOutcome: RecoveryOutcome;
      readonly cleanupFailures: readonly RendererOperationCause[];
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
  readonly 'surface-unavailable': {
    readonly operation: 'release-surface' | 'restore-surface';
    readonly cause: RendererOperationCause;
  };
  readonly 'device-operation-failed': {
    readonly [K in 'frameId' | 'deviceGeneration']?: number;
  } & {
    readonly operation: 'draw' | 'complete-frame' | 'renderer-event';
    readonly cause: RendererOperationCause;
  };
  readonly 'graph-build-failed': {
    readonly operation: 'draw' | 'set-profile';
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
  readonly 'world-lease-invalid': {
    readonly operation: 'attach' | 'draw';
    readonly cause: RendererOperationCause;
  };
  readonly 'frame-submit-rejected': {
    readonly operation: 'draw';
    readonly stage: 'build' | 'execute' | 'finish' | 'submit';
    readonly accepted: false;
    readonly cause?: RendererOperationCause;
  };
};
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
export type PointsLinesInvalidStyleDetail = Readonly<Record<'field' | 'expected', string>> & {
  readonly entity: number;
  readonly component: 'Points' | 'Lines' | 'Points/Lines';
  readonly value: number | string | undefined;
};
export class PointsLinesInvalidStyleError extends defineDetailError<
  'points-lines-invalid-style',
  PointsLinesInvalidStyleDetail
>('points-lines-invalid-style', 'points-lines-invalid-style') {}
export type PointsLinesTopologyMismatchDetail = Readonly<Record<'entity' | 'submesh', number>> &
  Readonly<Record<'expected' | 'actual', string>>;
export class PointsLinesTopologyMismatchError extends defineDetailError<
  'points-lines-topology-mismatch',
  PointsLinesTopologyMismatchDetail
>('points-lines-topology-mismatch', 'points-lines-topology-mismatch') {}
export type PointsLinesStyleUnsupportedDetail = Readonly<
  Record<'lane' | 'field' | 'member', string>
> & {
  readonly supported: readonly string[];
};
export class PointsLinesStyleUnsupportedError extends defineDetailError<
  'points-lines-style-unsupported',
  PointsLinesStyleUnsupportedDetail
>('points-lines-style-unsupported', 'points-lines-style-unsupported') {}
export type PointsLinesMaterialUnsupportedDetail = Readonly<
  Record<'material' | 'pass' | 'module' | 'reason', string>
> & {
  readonly entity: number;
};
export class PointsLinesMaterialUnsupportedError extends defineDetailError<
  'points-lines-material-unsupported',
  PointsLinesMaterialUnsupportedDetail
>('points-lines-material-unsupported', 'points-lines-material-unsupported') {}
export type PointsLinesBudgetExceededDetail = Readonly<Record<'requested' | 'limit', number>> & {
  readonly unit: 'points' | 'segments' | 'vertices' | 'indices' | 'bytes' | 'draws';
  readonly lane: string;
};
export class PointsLinesBudgetExceededError extends defineDetailError<
  'points-lines-budget-exceeded',
  PointsLinesBudgetExceededDetail
>('points-lines-budget-exceeded', 'points-lines-budget-exceeded') {}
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
export type RenderTargetDescriptorInvalidDetail = Readonly<Record<'field' | 'expected', string>> & {
  readonly value: unknown;
};
export class RenderTargetDescriptorInvalidError extends defineDetailError<
  'render-target-descriptor-invalid',
  RenderTargetDescriptorInvalidDetail
>('render-target-descriptor-invalid', 'render-target-descriptor-invalid') {}
export type RenderTargetCapabilityMissingDetail = Readonly<
  Record<'requested' | 'capability' | 'actual', string>
> & {
  readonly operation: 'create' | 'resize' | 'source' | 'readback';
};
export class RenderTargetCapabilityMissingError extends defineDetailError<
  'render-target-capability-missing',
  RenderTargetCapabilityMissingDetail
>('render-target-capability-missing', 'render-target-capability-missing') {}
export type RenderTargetStateInvalidReason =
  | 'destroyed'
  | 'disposed'
  | 'in-use'
  | 'uninitialized'
  | string
  | 'readback-without-intent';
export interface RenderTargetStateInvalidDetail {
  readonly operation: 'inspect' | 'resize' | 'source' | 'readback' | 'snapshot' | 'destroy';
  readonly reason: RenderTargetStateInvalidReason;
  readonly state: 'uninitialized' | 'candidate' | 'active' | 'rebuilding' | 'destroyed';
  readonly generation: number;
}
export class RenderTargetStateInvalidError extends defineDetailError<
  'render-target-state-invalid',
  RenderTargetStateInvalidDetail
>('render-target-state-invalid', 'render-target-state-invalid') {}
export interface RenderTargetOperationFailedDetail {
  readonly operation: 'create' | 'resize' | 'source' | 'readback' | 'destroy' | 'recover';
  readonly stage: 'allocation' | 'compile' | 'write' | 'submit' | 'copy' | 'retire';
  readonly generation: number;
  readonly cause: unknown;
  readonly recovery: 'retry' | 'recover' | 'retain-last-known-good';
}
export class RenderTargetOperationFailedError extends defineDetailError<
  'render-target-operation-failed',
  RenderTargetOperationFailedDetail
>('render-target-operation-failed', 'render-target-operation-failed') {}
type FramebufferSnapshotFailureReasonU0 = 'request-invalid' | 'target-incompatible';
type FramebufferSnapshotFailureReasonU1 = 'writer-conflict' | 'source-unavailable';
export type FramebufferSnapshotFailureReason =
  | FramebufferSnapshotFailureReasonU0
  | FramebufferSnapshotFailureReasonU1
  | 'source-out-of-bounds'
  | 'destination-out-of-bounds'
  | 'destination-invalidated';
export interface FramebufferSnapshotFailedDetail {
  readonly reason: FramebufferSnapshotFailureReason;
  readonly expected: string;
  readonly actual: unknown;
  readonly frameId?: number;
}
export type FramebufferSnapshotFailedError = StructuredRenderDetailError<
  'framebuffer-snapshot-failed',
  FramebufferSnapshotFailedDetail
>;
type ExternalTextureInvalidReasonU0 = 'format' | 'dimension' | 'usage';
type ExternalTextureInvalidReasonU1 = 'device-mismatch' | 'device-lost';
type ExternalTextureInvalidReasonU2 = 'source-unsupported' | 'capability-absent';
export type ExternalTextureInvalidReason =
  | ExternalTextureInvalidReasonU0
  | ExternalTextureInvalidReasonU1
  | ExternalTextureInvalidReasonU2;
export interface ExternalTextureInvalidDetail {
  readonly operation: 'import' | 'replace' | 'native-device';
  readonly kind: 'gpu-texture' | 'video';
  readonly reason: ExternalTextureInvalidReason;
  readonly actual: string;
}
export class ExternalTextureInvalidError extends defineRenderError(
  'external-texture-invalid',
  (detail: ExternalTextureInvalidDetail, _expected: string, _hint: string) => ({
    message: 'external-texture-invalid',
    expected: 'external-texture-invalid',
    hint: 'external-texture-invalid',
    detail: detail,
  }),
) {}
type ExternalTextureStateInvalidReasonU0 = 'released' | 'stale-generation';
type ExternalTextureStateInvalidReasonU1 = 'source-expired' | 'foreign-renderer';
export type ExternalTextureStateInvalidReason =
  | ExternalTextureStateInvalidReasonU0
  | ExternalTextureStateInvalidReasonU1;
export interface ExternalTextureStateInvalidDetail {
  readonly operation: 'bind' | 'replace' | 'release';
  readonly reason: ExternalTextureStateInvalidReason;
  readonly generation: number;
}
export class ExternalTextureStateInvalidError extends defineDetailError<
  'external-texture-state-invalid',
  ExternalTextureStateInvalidDetail
>('external-texture-state-invalid', 'external-texture-state-invalid') {}
export type VolumeOwnerBudgetExceededDetail = Readonly<Record<'ownerCount' | 'budget', number>> & {
  readonly dropped: readonly number[];
};
export class VolumeOwnerBudgetExceededError extends defineRenderError(
  'volume-owner-budget-exceeded',
  (ownerCount: number, budget: number, dropped: readonly number[]) => ({
    message: 'volume-owner-budget-exceeded',
    expected: 'volume-owner-budget-exceeded',
    hint: 'volume-owner-budget-exceeded',
    detail: { ownerCount, budget, dropped } as VolumeOwnerBudgetExceededDetail,
  }),
) {}
export type VolumeDensityShapeMismatchDetail = Readonly<Record<'guid' | 'viewDimension', string>>;
export class VolumeDensityShapeMismatchError extends defineRenderError(
  'volume-density-shape-mismatch',
  'volume-density-shape-mismatch',
  'volume-density-shape-mismatch',
  (guid: string, viewDimension: string): readonly [string, VolumeDensityShapeMismatchDetail] => [
    `volume-density-shape-mismatch: ${viewDimension} density is not 3d`,
    { guid, viewDimension },
  ],
) {}
export type VolumeInvalidBoundsDetail = Readonly<
  Record<'min' | 'max', readonly [number, number, number]>
>;
export class VolumeInvalidBoundsError extends defineDetailError<
  'volume-invalid-bounds',
  VolumeInvalidBoundsDetail
>('volume-invalid-bounds', 'volume-invalid-bounds') {}
export interface VolumeInvalidParametersDetail {
  readonly field: string;
  readonly value: unknown;
}
export class VolumeInvalidParametersError extends defineRenderError(
  'volume-invalid-parameters',
  'volume-invalid-parameters',
  'volume-invalid-parameters',
  (
    input: { readonly [K in 'maxDistance' | 'anisotropy']?: number } & {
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
export class CameraViewInvalidError extends defineRenderError(
  'camera-view-invalid',
  (field: string, value: unknown, _expected: string) => ({
    message: 'camera-view-invalid',
    expected: 'camera-view-invalid',
    hint: 'camera-view-invalid',
    detail: { field, value } as { readonly field: string; readonly value: unknown },
  }),
) {}
type LiveRenderError =
  | SceneSdfUnavailableError
  | CameraViewInvalidError
  | StructuredRenderDetailError<
      'projected-decal-invalid',
      { readonly field: string; readonly value?: unknown }
    >
  | StructuredRenderDetailError<
      'planar-reflection-invalid',
      { readonly field: string; readonly value?: unknown }
    >
  | RenderPublicationError
  | AutoExposureError
  | RendererExpectedOperationError
  | RendererContractFailureError
  | SceneDataUnavailableError
  | ShadowInvalidConfigError
  | EquirectProjectionFailedError
  | SkinMaterialMismatchError
  | VertexColorVariantConflictError
  | RenderFeatureError
  | LensEffectsInvalidParameterError
  | LensFlareInvalidParameterError
  | LightShaftsInvalidParameterError
  | CloudLayerError
  | DynamicResolutionInvalidParameterError
  | MotionBlurValidationError
  | PointsLinesInvalidStyleError
  | PointsLinesTopologyMismatchError
  | PointsLinesStyleUnsupportedError
  | PointsLinesMaterialUnsupportedError
  | PointsLinesBudgetExceededError
  | PointsLinesPrepareFailedError
  | LightResourceUnavailableError
  | RenderTargetDescriptorInvalidError
  | RenderTargetCapabilityMissingError
  | RenderTargetStateInvalidError
  | RenderTargetOperationFailedError
  | FramebufferSnapshotFailedError
  | ExternalTextureInvalidError
  | ExternalTextureStateInvalidError
  | MaterialDomainMismatchError
  | VolumeError;
interface RetiredRenderErrorDetailByCode {
  readonly 'asset-binding-failed': Readonly<Record<'cause' | 'operation', unknown>>;
  readonly 'atmosphere-invalid-parameter': Readonly<Record<'field' | 'value', unknown>>;
  readonly 'auto-exposure-capability-unavailable': Readonly<
    Record<'capability' | 'generation', unknown>
  >;
  readonly 'auto-exposure-invalid-parameter': Readonly<Record<'field' | 'value', unknown>>;
  readonly 'auto-exposure-stage-failed': Readonly<Record<'operation' | 'stage', unknown>>;
  readonly 'auto-exposure-stale-generation': Readonly<
    Record<'actualGeneration' | 'expectedGeneration', unknown>
  >;
  readonly 'camera-view-invalid': Readonly<Record<'field' | 'value', unknown>>;
  readonly 'cleanup-failed': Readonly<Record<'causes' | 'operation', unknown>>;
  readonly 'cloud-layer-cache-invalid': Readonly<Record<'reason' | 'sourceKey', unknown>>;
  readonly 'cloud-layer-capability-missing': Readonly<Record<'capability', unknown>>;
  readonly 'cloud-layer-invalid-parameter': Readonly<
    Record<'expected' | 'field' | 'value', unknown>
  >;
  readonly 'cloud-layer-owner-conflict': Readonly<Record<'count', unknown>>;
  readonly 'cloud-layer-resource-failed': Readonly<
    Record<'cause' | 'generation' | 'stage', unknown>
  >;
  readonly 'debug-overlay-failed': Readonly<Record<'cause' | 'reason', unknown>>;
  readonly 'device-operation-failed': Readonly<
    Record<'cause' | 'deviceGeneration' | 'frameId' | 'operation', unknown>
  >;
  readonly 'dynamic-resolution-invalid-parameter': Readonly<
    Record<'expected' | 'field' | 'value', unknown>
  >;
  readonly 'dynamic-resolution-requires-taa': Readonly<Record<'antialias', unknown>>;
  readonly 'dynamic-resolution-timing-unavailable': Readonly<
    Record<'generation' | 'operation', unknown>
  >;
  readonly 'environment-generation-failed': Readonly<Record<'sourceKey' | 'stage', unknown>>;
  readonly 'environment-source-conflict': Readonly<Record<'owners', unknown>>;
  readonly 'equirect-projection-failed': Readonly<Record<'handle', unknown>>;
  readonly 'external-texture-invalid': Readonly<Record<'operation' | 'reason', unknown>>;
  readonly 'external-texture-state-invalid': Readonly<Record<'generation' | 'reason', unknown>>;
  readonly 'feature-plan-failed': Readonly<Record<'cause' | 'operation', unknown>>;
  readonly 'fog-cardinality': Readonly<Record<'count', unknown>>;
  readonly 'frame-input-invalid': Readonly<Record<'cause' | 'operation', unknown>>;
  readonly 'frame-receipt-stale': Readonly<
    Record<'currentGeneration' | 'frameId' | 'receiptGeneration', unknown>
  >;
  readonly 'frame-submit-rejected': Readonly<Record<'accepted' | 'operation' | 'stage', unknown>>;
  readonly 'framebuffer-snapshot-failed': Readonly<
    Record<'actual' | 'expected' | 'frameId' | 'reason', unknown>
  >;
  readonly 'graph-build-failed': Readonly<Record<'cause' | 'operation', unknown>>;
  readonly 'lens-effects-invalid-parameter': Readonly<
    Record<'field' | 'maximum' | 'minimum' | 'value', unknown>
  >;
  readonly 'lens-flare-invalid-parameter': Readonly<
    Record<'field' | 'maximum' | 'minimum' | 'value', unknown>
  >;
  readonly 'lifecycle-construction-failed': Readonly<
    Record<'generation' | 'owner' | 'receipt', unknown>
  >;
  readonly 'light-resource-unavailable': Readonly<
    Record<'entity' | 'feature' | 'generation' | 'reason' | 'sourceKey', unknown>
  >;
  readonly 'light-shafts-invalid-parameter': Readonly<
    Record<'field' | 'maximum' | 'minimum' | 'value', unknown>
  >;
  readonly 'material-sampled-texture-budget-exceeded': Readonly<
    Record<'conflicts' | 'limit' | 'materialHandle' | 'required', unknown>
  >;
  readonly 'material-skin-attr-missing': Readonly<Record<'entity' | 'missing', unknown>>;
  readonly 'motion-blur-invalid-params': Readonly<
    Record<'field' | 'integer' | 'max' | 'min' | 'value', unknown>
  >;
  readonly 'observation-unavailable': Readonly<Record<'reason' | 'recovery', unknown>>;
  readonly 'owner-stage-failed': Readonly<Record<'owner' | 'stage', unknown>>;
  readonly 'planar-reflection-invalid': Readonly<Record<'field', unknown>>;
  readonly 'point-shadow-atlas-bounds-violation': Readonly<
    Record<'axis' | 'max' | 'value', unknown>
  >;
  readonly 'point-shadow-atlas-uninitialized': Readonly<Record<string, never>>;
  readonly 'points-lines-budget-exceeded': Readonly<Record<'limit' | 'requested', unknown>>;
  readonly 'points-lines-invalid-style': Readonly<Record<'component' | 'field', unknown>>;
  readonly 'points-lines-material-unsupported': Readonly<Record<'material' | 'pass', unknown>>;
  readonly 'points-lines-prepare-failed': Readonly<Record<'generation' | 'owner', unknown>>;
  readonly 'points-lines-style-unsupported': Readonly<Record<'member' | 'supported', unknown>>;
  readonly 'points-lines-topology-mismatch': Readonly<Record<'actual' | 'submesh', unknown>>;
  readonly 'projected-decal-invalid': Readonly<Record<'field', unknown>>;
  readonly 'projector-binding-failed': Readonly<Record<'guid' | 'status', unknown>>;
  readonly 'recovery-failed': Readonly<
    Record<'candidateGeneration' | 'cause' | 'oldGeneration' | 'operation', unknown>
  >;
  readonly 'reflection-probe-budget-exceeded': Readonly<Record<'actual' | 'budget', unknown>>;
  readonly 'render-feature-batch-incomplete': Readonly<Record<'missing', unknown>>;
  readonly 'render-feature-capability-missing': Readonly<
    Record<'capability' | 'featureIdentity', unknown>
  >;
  readonly 'render-feature-draw-recording-failed': Readonly<
    Record<'backendReason' | 'featureIdentity' | 'operation', unknown>
  >;
  readonly 'render-feature-input-unavailable': Readonly<Record<'reason' | 'view', unknown>>;
  readonly 'render-feature-pass-order-conflict': Readonly<
    Record<'featureIdentity' | 'passIdentity', unknown>
  >;
  readonly 'render-feature-preparation-failed': Readonly<
    Record<'featureIdentity' | 'operation' | 'resourceName', unknown>
  >;
  readonly 'render-feature-prepared-state-mismatch': Readonly<
    Record<'featureIdentity' | 'operation' | 'reason', unknown>
  >;
  readonly 'render-feature-registration-conflict': Readonly<
    Record<'conflictingOrder' | 'featureIdentity', unknown>
  >;
  readonly 'render-feature-stage-failed': Readonly<Record<'featureIdentity' | 'stage', unknown>>;
  readonly 'render-intent-invalid': Readonly<
    Record<'allowed' | 'component' | 'field' | 'value', unknown>
  >;
  readonly 'render-publication-invalid': Readonly<Record<'reason' | 'subject', unknown>>;
  readonly 'render-target-capability-missing': Readonly<
    Record<'actual' | 'capability' | 'operation' | 'requested', unknown>
  >;
  readonly 'render-target-descriptor-invalid': Readonly<
    Record<'expected' | 'field' | 'value', unknown>
  >;
  readonly 'render-target-layer-invalid': Readonly<
    Record<'layer' | 'layerCount' | 'operation' | 'shape', unknown>
  >;
  readonly 'render-target-operation-failed': Readonly<
    Record<'cause' | 'generation' | 'operation' | 'recovery' | 'stage', unknown>
  >;
  readonly 'render-target-state-invalid': Readonly<
    Record<'generation' | 'operation' | 'reason' | 'state', unknown>
  >;
  readonly 'renderer-contract-failed': Readonly<Record<'cause' | 'operation', unknown>>;
  readonly 'renderer-state-invalid': Readonly<Record<'cause' | 'operation' | 'state', unknown>>;
  readonly 'scene-data-unavailable': Readonly<
    Record<
      | 'featureIdentity'
      | 'lane'
      | 'missingContributorIds'
      | 'omittedMissingContributorCount'
      | 'reason'
      | 'recovery'
      | 'schema',
      unknown
    >
  >;
  readonly 'scene-projection-failed': Readonly<Record<'cause' | 'operation', unknown>>;
  readonly 'scene-sdf-unavailable': Readonly<
    Record<'cause' | 'entity' | 'reason' | 'world', unknown>
  >;
  readonly 'shadow-invalid-config': Readonly<
    Record<'actual' | 'bound' | 'field' | 'reason', unknown>
  >;
  readonly 'skin-demand-missing': Readonly<Record<'entityKey' | 'pass', unknown>>;
  readonly 'skin-material-mismatch': Readonly<Record<'actualShader' | 'entity', unknown>>;
  readonly 'skin-palette-overflow': Readonly<Record<'limit' | 'requestedBytes', unknown>>;
  readonly 'standard-cluster-transport-unavailable': Readonly<
    Record<'admitted' | 'requested', unknown>
  >;
  readonly 'standard-profile-invalid': Readonly<Record<'actual' | 'field', unknown>>;
  readonly 'sun-cardinality': Readonly<Record<'field' | 'value', unknown>>;
  readonly 'surface-unavailable': Readonly<Record<'cause' | 'operation', unknown>>;
  readonly 'taa-caps-insufficient': Readonly<Record<'available' | 'required', unknown>>;
  readonly 'taa-unavailable': Readonly<Record<'reason', unknown>>;
  readonly 'transmission-capability-missing': Readonly<
    Record<'capability' | 'material' | 'stage', unknown>
  >;
  readonly 'vertex-color-variant-conflict': Readonly<
    Record<'authored' | 'authoredValue' | 'projected', unknown>
  >;
  readonly 'vertex-storage-buffer-unavailable': Readonly<Record<string, never>>;
  readonly 'video-upload-unsupported': Readonly<Record<string, never>>;
  readonly 'volume-density-shape-mismatch': Readonly<Record<'guid' | 'viewDimension', unknown>>;
  readonly 'volume-invalid-bounds': Readonly<Record<'max' | 'min', unknown>>;
  readonly 'volume-invalid-parameters': Readonly<Record<'field' | 'value', unknown>>;
  readonly 'volume-owner-budget-exceeded': Readonly<
    Record<'budget' | 'dropped' | 'ownerCount', unknown>
  >;
  readonly 'world-lease-invalid': Readonly<Record<'cause' | 'operation', unknown>>;
}
type RetiredRenderErrorCode = Exclude<
  keyof RetiredRenderErrorDetailByCode,
  LiveRenderError['code']
>;
type RetiredRenderError = {
  [K in RetiredRenderErrorCode]: StructuredRenderDetailError<K, RetiredRenderErrorDetailByCode[K]>;
}[RetiredRenderErrorCode];
export type RenderError = LiveRenderError | RetiredRenderError;
export type RenderErrorCode = RenderError['code'];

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
