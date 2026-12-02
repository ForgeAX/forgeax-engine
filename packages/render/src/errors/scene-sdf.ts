import { defineDetailError } from './factory';

export type SceneSdfUnavailableReason =
  | 'invalid-range'
  | 'missing-source'
  | 'missing-field'
  | 'invalid-field'
  | 'unsupported-geometry'
  | 'budget'
  | 'capability'
  | 'preparing';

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
