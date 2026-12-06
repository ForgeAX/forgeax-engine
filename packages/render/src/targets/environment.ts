import type { RenderTargetEnvironmentSource } from '../components/render-target-environment';
import type { RenderError } from '../errors/render';
import type { RenderResult } from '../render-contract';

export interface RenderTargetEnvironmentLease {
  readonly source: RenderTargetEnvironmentSource;
  release(): RenderResult<void, RenderError>;
}
