import type { DdcBrowserError, DdcCommitResult } from '@forgeax/engine-pack/ddc';
import {
  type ErrorFields,
  hasErrorGuidance,
  IMPORT_ERROR_HINTS,
  type ImportError,
} from '@forgeax/engine-types';
import { errorMessage, isRecord } from './pack-value.js';

const SOURCE_PACKAGE_ERROR_POLICY = {
  'source-package-meta-invalid': {
    expected: 'a valid source Meta declaration with complete GUID topology',
    hint: 'repair the Meta declaration, then rebuild or cold-cook the source package',
  },
  'source-package-importer-missing': {
    expected: 'a registered importer for the source Meta importer key',
    hint: 'register the named importer, then rebuild or cold-cook the source package',
  },
  'source-package-conversion-failed': {
    expected: 'the configured importer to convert the source successfully',
    hint: 'repair the source or importer, then rebuild or cold-cook the source package',
  },
  'source-package-ddc-failed': {
    expected: 'a validated persistent DDC entry committed by the active publication owner',
    hint: 'inspect the DDC failure and active publication, then retry through the producer',
  },
  'source-package-publication-invalid': {
    expected: 'a complete Pack body, refs, artifacts, and route integrity',
    hint: 'repair the missing product bytes, then rebuild or cold-cook the source package',
  },
  'source-package-guid-closure-mismatch': {
    expected: 'exactly one produced asset for every declared GUID',
    hint: 'repair the Meta topology or importer output, then rebuild the whole source package',
  },
} as const;

export type SourcePackageErrorCode = keyof typeof SOURCE_PACKAGE_ERROR_POLICY;

export type SourcePackageErrorStage =
  | 'meta'
  | 'importer'
  | 'conversion'
  | 'closure'
  | 'ddc'
  | 'route-integrity';

export interface SourcePackageErrorContext {
  readonly sourceMeta: string;
  readonly anchorGuid: string;
  readonly affectedGuids: readonly string[];
  readonly producer: string;
  readonly importer: string;
}

export interface SourcePackageErrorDetail extends SourcePackageErrorContext {
  readonly stage: SourcePackageErrorStage;
  readonly reason?: string;
  readonly missing?: readonly string[];
  readonly unexpected?: readonly string[];
  readonly registeredImporters?: readonly string[];
  readonly ddcError?: DdcBrowserError;
  readonly ddcCommitResult?: Exclude<DdcCommitResult['result'], 'current'>;
}

export interface SourcePackageError
  extends ErrorFields<SourcePackageErrorCode, SourcePackageErrorDetail> {}

export function sourcePackageError(
  code: SourcePackageErrorCode,
  context: SourcePackageErrorContext,
  detail: Omit<SourcePackageErrorDetail, keyof SourcePackageErrorContext>,
): SourcePackageError {
  const policy = SOURCE_PACKAGE_ERROR_POLICY[code];
  return {
    code,
    expected: policy?.expected as string,
    hint:
      (code === 'source-package-ddc-failed' ? detail.ddcError?.hint : undefined) ??
      (policy?.hint as string),
    detail: { ...context, ...detail },
  };
}

function unknownReason(error: unknown): string {
  if (isRecord(error) && typeof error.code === 'string') {
    const detail = isRecord(error.detail) ? error.detail : undefined;
    const msg =
      typeof detail?.diagnostic === 'string'
        ? detail.diagnostic
        : typeof detail?.reason === 'string'
          ? detail.reason
          : String(error.expected ?? 'producer failure');
    return `${error.code}: ${msg}`;
  }
  return errorMessage(error);
}

const CLOSURE_IMPORT_CODES = new Set([
  'import-produced-no-assets',
  'guid-mismatch',
  'source-validation-failed',
]);

function findPackageCause(error: unknown, includeScriptable: boolean, seen: Set<unknown>): unknown {
  while (error !== null && typeof error === 'object' && !seen.has(error)) {
    seen.add(error);
    if (
      isSourcePackageError(error) ||
      (includeScriptable && isScriptablePackFailure(error)) ||
      isImportError(error)
    )
      return error;
    error = (error as { readonly cause?: unknown }).cause;
  }
  return undefined;
}

/** Return whether an error chain contains a source-package/import contract error. */
export function containsSourcePackageError(error: unknown, seen = new Set<unknown>()): boolean {
  return findPackageCause(error, false, seen) !== undefined;
}

export function normalizeSourcePackageError(
  cause: unknown,
  context: SourcePackageErrorContext,
): SourcePackageError {
  const error = findPackageCause(cause, true, new Set()) ?? cause;
  if (isSourcePackageError(error)) return error;
  if (isImportError(error)) {
    const code: SourcePackageErrorCode =
      error.code === 'importer-not-registered'
        ? 'source-package-importer-missing'
        : CLOSURE_IMPORT_CODES.has(error.code)
          ? 'source-package-guid-closure-mismatch'
          : 'source-package-conversion-failed';
    return sourcePackageError(code, context, {
      stage: code === 'source-package-importer-missing' ? 'importer' : 'conversion',
      reason: unknownReason(error),
      ...(code === 'source-package-importer-missing' && 'registeredImporters' in error.detail
        ? { registeredImporters: error.detail.registeredImporters }
        : {}),
    });
  }
  return sourcePackageError(
    !isScriptablePackFailure(error) && error instanceof SyntaxError
      ? 'source-package-meta-invalid'
      : 'source-package-conversion-failed',
    context,
    { stage: 'conversion', reason: unknownReason(error) },
  );
}

const isSourcePackageError = (error: unknown): error is SourcePackageError =>
  hasErrorGuidance(error) &&
  Object.hasOwn(SOURCE_PACKAGE_ERROR_POLICY, error.code) &&
  'detail' in error &&
  isRecord(error.detail);

const isImportError = (error: unknown): error is ImportError =>
  hasErrorGuidance(error) && Object.hasOwn(IMPORT_ERROR_HINTS, error.code) && 'detail' in error;

const isScriptablePackFailure = (error: unknown): error is ErrorFields<string, unknown> =>
  hasErrorGuidance(error) && error.code.startsWith('pack-source-') && 'detail' in error;
