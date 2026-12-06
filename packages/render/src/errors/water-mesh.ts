import { defineDetailError } from './factory';

export class WaterMeshSourceUnavailableError extends defineDetailError(
  'water-mesh-source-unavailable',
  (detail: {
    readonly reason:
      | 'water-mesh-publication-missing'
      | 'material-resource-missing'
      | 'material-resolution-failed';
    readonly expected: string;
    readonly actual?: string;
    readonly cause?: unknown;
  }) => `WaterMesh source unavailable: ${detail.reason}`,
  (detail) => detail.expected,
  () => 'inspect the WaterMesh source or material and retry publication',
) {}
