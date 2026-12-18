import type { DynamicInputPageSnapshot, DynamicInputRangeSnapshot } from './dynamic-input';
export interface PublishedSurfaceDynamicInput {
  readonly page: DynamicInputPageSnapshot;
  readonly ranges?: readonly DynamicInputRangeSnapshot[];
  readonly projectionRevision: number;
  readonly frameTime: number;
}
