import { defineDetailError, defineRenderError } from './error-factory.js';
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
  | CloudLayerCapabilityMissingError
  | CloudLayerResourceFailureError;
