import type { Result } from '@forgeax/engine-types';
import { RhiError } from '@forgeax/engine-types/internal/rhi';

export interface SourceViewPreparation extends Generator<Promise<void> | undefined> {
  /** Completed native demand, independent of its group's current execution gate. */
  isCurrent(): boolean;
  /** The original captured view/selection demand changed while this Source stayed valid. */
  isObsolete(): boolean;
  /** Stop this exact attempt and wait for original parents to confirm every partial retirement. */
  retire(): Promise<Result<void, RhiError>>;
}

/** Only an obsolete View can retry its native admission after an ordinary frame changes demand. */
export function isObsoleteSourceViewFailure(view: SourceViewPreparation, cause: unknown): boolean {
  const isGraphPrepInvalid =
    typeof cause === 'object' &&
    cause !== null &&
    'code' in cause &&
    (cause as { readonly code?: unknown }).code === 'graph-preparation-invalid';
  return (
    ((cause instanceof RhiError && cause.code === 'rhi-descriptor-invalid') ||
      isGraphPrepInvalid) &&
    view.isObsolete()
  );
}
