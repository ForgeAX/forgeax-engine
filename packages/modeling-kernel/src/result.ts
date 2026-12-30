import type { ModelingKernelWasmExports } from './wasm-state';

/** Closed error code vocabulary of the engine-agnostic modeling kernel. */
export type KernelErrorCode = (typeof KERNEL_ERROR_CODES)[number];

export const KERNEL_ERROR_CODES = [
  'kernel-invalid-argument',
  'kernel-invalid-handle',
  'kernel-invalid-value',
  'kernel-precondition',
  'kernel-degenerate',
  'kernel-selection-empty',
  'kernel-selection-cardinality',
  'kernel-work-budget',
  'kernel-cancelled',
  'kernel-capability-unavailable',
  'kernel-internal',
  'kernel-op-no-effect',
  'kernel-partial',
  'kernel-solver-diverged',
] as const;

export class KernelError extends Error {
  readonly code: KernelErrorCode;
  readonly field: string;
  readonly reason: string;
  readonly detail?: Readonly<Record<string, unknown>>;
  readonly hint?: string;

  constructor(
    code: KernelErrorCode,
    field: string,
    reason: string,
    detail?: Readonly<Record<string, unknown>>,
    hint?: string,
  ) {
    super(`[KernelError ${code}] ${field}: ${reason}`);
    this.name = 'KernelError';
    this.code = code;
    this.field = field;
    this.reason = reason;
    if (detail !== undefined) this.detail = detail;
    if (hint !== undefined && hint.length > 0) this.hint = hint;
  }
}

export type KernelResult<T, E = KernelError> =
  | { readonly ok: true; readonly value: T; unwrap(): T }
  | { readonly ok: false; readonly error: E; unwrap(): never };

export function ok<T>(value: T): KernelResult<T, never> {
  return {
    ok: true,
    value,
    unwrap: () => value,
  };
}

export function err<E>(error: E): KernelResult<never, E> {
  return {
    ok: false,
    error,
    unwrap: () => {
      throw error;
    },
  };
}

export function errorCodeFromId(id: number): KernelErrorCode {
  return KERNEL_ERROR_CODES[id - 1] ?? 'kernel-internal';
}

let textDecoder: TextDecoder | undefined;

export function readKernelError(
  wasm: ModelingKernelWasmExports,
  fallback = 'unknown error',
): KernelError {
  const code = errorCodeFromId(wasm.mk_last_error_code());
  const fPtr = wasm.mk_last_error_field_ptr();
  const fLen = wasm.mk_last_error_field_len();
  const rPtr = wasm.mk_last_error_reason_ptr();
  const rLen = wasm.mk_last_error_reason_len();
  const mem = new Uint8Array(wasm.memory.buffer);
  textDecoder ??= new TextDecoder();
  const field = fLen > 0 ? textDecoder.decode(mem.subarray(fPtr, fPtr + fLen)) : 'kernel';
  const reason = rLen > 0 ? textDecoder.decode(mem.subarray(rPtr, rPtr + rLen)) : fallback;
  return new KernelError(code, field, reason);
}
