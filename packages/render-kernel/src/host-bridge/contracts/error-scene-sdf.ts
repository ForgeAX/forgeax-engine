import { defineDetailError } from './error-factory.js';

type SceneSdfUnavailableReasonU0 = 'invalid-range' | 'missing-source' | 'missing-field';
type SceneSdfUnavailableReasonU1 = 'invalid-field' | 'unsupported-geometry' | 'budget';
type SceneSdfUnavailableReasonU2 = 'capability' | 'preparing';
export type SceneSdfUnavailableReason =
  | SceneSdfUnavailableReasonU0
  | SceneSdfUnavailableReasonU1
  | SceneSdfUnavailableReasonU2;
export interface SceneSdfUnavailableDetail {
  readonly reason: SceneSdfUnavailableReason;
  readonly entity?: number;
  readonly cause?: unknown;
}
export class SceneSdfUnavailableError extends defineDetailError(
  'scene-sdf-unavailable',
  (detail: SceneSdfUnavailableDetail) => `Scene SDF unavailable: ${detail.reason}`,
  'a current geometric field for the current source and requested range',
  'inspect detail, cook the same Mesh GUID with a geometric distance-field policy, or recover the named producer',
) {}
