import { defineDetailError, defineRenderError } from './factory';

/** Closed errors produced by the CloudLayer authoring and resource route. */

export interface CloudLayerInvalidParameterDetail {
  readonly field: string;
  readonly value: unknown;
  readonly expected: string;
}

export class CloudLayerInvalidParameterError extends defineRenderError(
  'cloud-layer-invalid-parameter',
  (field: string, value: unknown, expected: string) => ({
    message: `CloudLayer.${field} is invalid`,
    expected: `CloudLayer.${field} must be ${expected}`,
    hint: `set CloudLayer.${field} to ${expected}`,
    detail: { field, value, expected } as CloudLayerInvalidParameterDetail,
  }),
) {}

export interface CloudLayerOwnerConflictDetail {
  readonly count: number;
}

export class CloudLayerOwnerConflictError extends defineRenderError(
  'cloud-layer-owner-conflict',
  'at most one CloudLayer owns a World frame',
  'remove additional CloudLayer owners before extraction',
  (count: number): readonly [string, CloudLayerOwnerConflictDetail] => [
    `CloudLayer owner cardinality is ${count}`,
    { count },
  ],
) {}

export interface CloudLayerCacheInvalidDetail {
  readonly sourceKey: string;
  readonly reason: string;
}

export class CloudLayerCacheInvalidError extends defineRenderError(
  'cloud-layer-cache-invalid',
  'the density cache payload matches its reconstructible source',
  'discard the derived cache and rebuild it from CloudLayer source facts',
  (sourceKey: string, reason: string): readonly [string, CloudLayerCacheInvalidDetail] => [
    `CloudLayer cache is invalid: ${reason}`,
    { sourceKey, reason },
  ],
) {}

export interface CloudLayerCapabilityMissingDetail {
  readonly capability: string;
}

export class CloudLayerCapabilityMissingError extends defineRenderError(
  'cloud-layer-capability-missing',
  'the selected backend exposes the capability required by the cloud lane',
  'inspect the capability report, disable the cloud lane on this backend, or retry on a backend with the required capability',
  (capability: string): readonly [string, CloudLayerCapabilityMissingDetail] => [
    `CloudLayer capability is unavailable: ${capability}`,
    { capability },
  ],
) {}

export interface CloudLayerResourceFailureDetail {
  readonly stage: 'cache' | 'shadow' | 'view' | 'history' | 'retire';
  readonly generation: number;
  readonly cause?: unknown;
}

export class CloudLayerResourceFailureError extends defineDetailError(
  'cloud-layer-resource-failed',
  (detail: CloudLayerResourceFailureDetail) =>
    `CloudLayer ${detail.stage} resource failed at generation ${detail.generation}`,
  'cloud resources are created, submitted and retired as one generation',
  'keep the last-known-good cloud generation and retry after recovery',
) {}

export type CloudLayerError =
  | CloudLayerInvalidParameterError
  | CloudLayerOwnerConflictError
  | CloudLayerCacheInvalidError
  | CloudLayerCapabilityMissingError
  | CloudLayerResourceFailureError;

export type CloudLayerErrorCode = CloudLayerError['code'];
