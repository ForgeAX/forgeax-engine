// errors.ts — PackError class (feat-20260513-guid-asset-package-system w15)
//
// Structured surface: .code / .expected / .hint / .detail, plus optional typed .cause
// Structurally parallel to AssetError / RhiError / RemoteError
// (charter proposition 5 consistent abstraction).
//
// .detail is narrowed per .code via PackErrorDetail discriminated union
// (requirements §6.2 AC-07; plan-strategy §D-5).

import { err, type PackErrorCode, type PackErrorDetail } from '@forgeax/engine-types';
import type { PackAuthoringError, PackAuthoringErrorCode } from './pack-authoring.js';

export type PackScannerErrorCode =
  | PackErrorCode
  | 'pack-source-revision-conflict'
  | 'pack-source-mutation-unsupported'
  | 'pack-source-syntax-error'
  | 'pack-source-load-failed';

export type PackScannerErrorDetail =
  | PackErrorDetail
  | {
      readonly code: 'pack-source-revision-conflict';
      readonly path: string;
      readonly reason: string;
    }
  | {
      readonly code: 'pack-source-mutation-unsupported';
      readonly sourcePath: string;
      readonly reason: string;
    }
  | {
      readonly code: 'pack-source-syntax-error';
      readonly filePath: string;
      readonly sourcePath: string;
      readonly line?: number;
      readonly column?: number;
      readonly diagnostic: string;
      readonly diagnosticMessage?: string;
    }
  | {
      readonly code: 'pack-source-load-failed';
      readonly sourcePath: string;
      readonly reason?: string;
      readonly diagnostic: string;
    };

export function authoringError(
  code: PackAuthoringErrorCode,
  expected: string,
  hint: string,
  detail: Readonly<Record<string, unknown>> = {},
  actual?: string,
): PackAuthoringError {
  return {
    code,
    expected,
    hint,
    ...(actual === undefined ? {} : { actual }),
    detail,
  };
}

export function authoringFailure(
  code: PackAuthoringErrorCode,
  expected: string,
  hint: string,
  detail?: Readonly<Record<string, unknown>>,
  actual?: string,
) {
  return err(authoringError(code, expected, hint, detail, actual));
}

function sourceModuleContext(detail: PackScannerErrorDetail): string {
  if (!('code' in detail)) return '';
  if (detail.code === 'pack-module-not-found')
    return `; import ${JSON.stringify(detail.specifier)} from ${JSON.stringify(detail.sourcePath)}`;
  if (detail.code === 'pack-source-revision-conflict') return `; ${detail.reason} (${detail.path})`;
  if (detail.code === 'pack-source-mutation-unsupported')
    return `; ${detail.reason} (${detail.sourcePath})`;
  if (detail.code === 'pack-source-syntax-error') {
    const location =
      detail.line !== undefined && detail.column !== undefined
        ? `${detail.filePath}:${detail.line}:${detail.column}`
        : detail.filePath;
    return `; ${location}: ${detail.diagnostic}`;
  }
  if (detail.code === 'pack-source-load-failed')
    return `; ${detail.sourcePath}: ${detail.diagnostic}`;
  return '';
}

/**
 * Structured error for the engine-pack disk scanner fail-fast chain.
 *
 * AI users consume via exhaustive switch on .code — no default case needed:
 * ```ts
 * switch (err.code) {
 *   case 'pack-guid-collision':
 *     console.error(err.detail.paths);
 *     break;
 *   case 'pack-cyclic-reference':
 *     console.error(err.detail.cycle);
 *     break;
 *   // ...all 8 cases
 * }
 * ```
 */
export class PackError extends Error {
  readonly code: PackScannerErrorCode;
  readonly expected: string;
  readonly hint: string;
  readonly detail: PackScannerErrorDetail;
  override readonly cause?: PackAuthoringError;

  constructor(args: {
    code: PackScannerErrorCode;
    expected: string;
    hint: string;
    detail: PackScannerErrorDetail;
    cause?: PackAuthoringError;
  }) {
    super(
      `[PackError ${args.code}] expected: ${args.expected}; hint: ${args.hint}${sourceModuleContext(args.detail)}`,
    );
    this.name = 'PackError';
    this.code = args.code;
    this.expected = args.expected;
    this.hint = args.hint;
    this.detail = args.detail;
    if (args.cause !== undefined) this.cause = args.cause;
  }
}
