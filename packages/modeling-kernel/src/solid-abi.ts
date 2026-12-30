import type { ModelingKernelPolyWasmExports } from './generated/modeling-kernel-abi';
import { errorCodeFromId, KernelError, type KernelErrorCode } from './result';

export type { KernelErrorCode };

/** 9 semantic direction bitmask + sharp-edge filter for `mk_solid_*` ops (Y-up, +Z front). */
export const SOLID_DIR = {
  TOP: 1 << 0,
  BOTTOM: 1 << 1,
  LEFT: 1 << 2,
  RIGHT: 1 << 3,
  FRONT: 1 << 4,
  BACK: 1 << 5,
  SIDES: 1 << 6,
  VERTICAL: 1 << 7,
  ALL: 1 << 8,
  SHARP_ONLY: 1 << 9,
} as const;

export const SOLID_FLAG_CONSUME = 1 << 0;
export const SOLID_FLAG_TRS_PIVOT = 1 << 1;

export const SOLID_EXPORT_FLAG_SPLIT_SEAMS = 1 << 0;
export const SOLID_EXPORT_FLAG_HAS_SHARP_ANGLE = 1 << 1;
export const SOLID_EXPORT_FLAG_HAS_BEVEL_BORROW = 1 << 2;

export interface SolidKernelDiagnostic {
  readonly severity: 'info' | 'warn';
  readonly message: string;
  readonly detail: Readonly<Record<string, unknown>>;
}

let siteTextDecoder: TextDecoder | undefined;

function decodeUtf8Slice(wasm: ModelingKernelPolyWasmExports, ptr: number, len: number): string {
  if (len <= 0) return '';
  siteTextDecoder ??= new TextDecoder();
  return siteTextDecoder.decode(new Uint8Array(wasm.memory.buffer, ptr, len));
}

function parseJsonObject(text: string): Readonly<Record<string, unknown>> | undefined {
  if (text.length === 0) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Readonly<Record<string, unknown>>;
    }
  } catch {
    return { rawDetail: text };
  }
  return undefined;
}

/** Read structured `KernelError` plus domain detail JSON, hint, and 4-i32 site slot. */
export function readSolidKernelError(
  wasm: ModelingKernelPolyWasmExports,
  fallback = 'unknown solid kernel error',
): KernelError {
  const code = errorCodeFromId(wasm.mk_last_error_code());
  const fieldText = decodeUtf8Slice(
    wasm,
    wasm.mk_last_error_field_ptr(),
    wasm.mk_last_error_field_len(),
  );
  const reasonText = decodeUtf8Slice(
    wasm,
    wasm.mk_last_error_reason_ptr(),
    wasm.mk_last_error_reason_len(),
  );
  const detailText = decodeUtf8Slice(
    wasm,
    wasm.mk_last_error_detail_ptr(),
    wasm.mk_last_error_detail_len(),
  );
  const hintText = decodeUtf8Slice(
    wasm,
    wasm.mk_last_error_hint_ptr(),
    wasm.mk_last_error_hint_len(),
  );
  const field = fieldText.length > 0 ? fieldText : 'solid';
  const reason = reasonText.length > 0 ? reasonText : fallback;
  const site = new Int32Array(wasm.memory.buffer, wasm.mk_last_error_site_ptr(), 4);
  const parsedDetail = parseJsonObject(detailText);
  const detail: Record<string, unknown> = {
    opId: site[0] as number,
    batchIndex: site[1] as number,
    subCode: site[2] as number,
    aux: site[3] as number,
    ...(parsedDetail === undefined ? {} : parsedDetail),
  };
  return new KernelError(code, field, reason, detail, hintText.length > 0 ? hintText : undefined);
}

/** Read structured diagnostics emitted by the last solid op (e.g. shell/bevel clamp report). */
export function readSolidOpDiagnostics(
  wasm: ModelingKernelPolyWasmExports,
): readonly SolidKernelDiagnostic[] | undefined {
  const text = decodeUtf8Slice(wasm, wasm.mk_last_op_report_ptr(), wasm.mk_last_op_report_len());
  if (text.length === 0) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    if (!Array.isArray(parsed) || parsed.length === 0) return undefined;
    const out: SolidKernelDiagnostic[] = [];
    for (const item of parsed) {
      if (typeof item !== 'object' || item === null) continue;
      const rec = item as Record<string, unknown>;
      const severity = rec.severity === 'warn' ? 'warn' : 'info';
      const message = typeof rec.message === 'string' ? rec.message : '';
      const detail =
        typeof rec.detail === 'object' && rec.detail !== null && !Array.isArray(rec.detail)
          ? (rec.detail as Readonly<Record<string, unknown>>)
          : {};
      out.push(Object.freeze({ severity, message, detail }));
    }
    return out.length > 0 ? Object.freeze(out) : undefined;
  } catch {
    return undefined;
  }
}
