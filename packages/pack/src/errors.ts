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

function sourceModuleContext(detail: PackErrorDetail): string {
  if (!('code' in detail) || detail.code !== 'pack-module-not-found') return '';
  return `; import ${JSON.stringify(detail.specifier)} from ${JSON.stringify(detail.sourcePath)}`;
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
  readonly code: PackErrorCode;
  readonly expected: string;
  readonly hint: string;
  readonly detail: PackErrorDetail;
  override readonly cause?: PackAuthoringError;

  constructor(args: {
    code: PackErrorCode;
    expected: string;
    hint: string;
    detail: PackErrorDetail;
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
