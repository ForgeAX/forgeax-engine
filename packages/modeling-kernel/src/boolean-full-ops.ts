import { RustEditMesh } from './edit-mesh';
import { reviveNumber, textDecoder, textEncoder } from './ffi-codec';
import type { RustFullOpError } from './ops-ext-jobs';
import { invokeModelingRpc, invokeModelingRpcRaw, WireEncoder } from './protocol';
import { type KernelResult, ok } from './result';

export type RustBooleanFullOperation = 'union' | 'difference' | 'intersection' | 'split';
export type RustBooleanFullDetailsMode = 'weld' | 'float' | 'omit';
export type RustBooleanFullOnPartial = 'error' | 'accept';

export interface RustBooleanFullOptions {
  readonly operation: RustBooleanFullOperation;
  readonly tolerance?: number;
  readonly workBudget?: number;
  readonly translate?: readonly [number, number, number];
  readonly material?: string;
  readonly labelId?: number;
  readonly label?: string;
  readonly tagId?: number;
  readonly tag?: string;
  readonly onPartial?: RustBooleanFullOnPartial;
  readonly slivers?: number;
  readonly details?: RustBooleanFullDetailsMode | string;
  readonly operandFaces?: readonly number[];
}

export interface RustBooleanFullLocation {
  readonly reason:
    | 'open-edge'
    | 'non-manifold-edge'
    | 'unmapped-face'
    | 'volume'
    | 'degenerate-face';
  readonly position: readonly [number, number, number];
  readonly detail?: Readonly<Record<string, unknown>>;
}

export interface RustBooleanFullDiagnostic {
  readonly severity: 'info' | 'warn';
  readonly message: string;
  readonly detail: Readonly<Record<string, unknown>>;
}

export interface RustBooleanFullNames {
  readonly tags: readonly string[];
  readonly labels: readonly string[];
  readonly roles: readonly string[];
  readonly materials: readonly string[];
  readonly tagWords: number;
}

export interface RustBooleanFullReport {
  readonly operation: RustBooleanFullOperation;
  readonly status: 'ok' | 'partial';
  readonly roles: Readonly<Record<string, number>>;
  readonly workSpent: number;
  readonly metrics: Readonly<Record<string, number>>;
  readonly locations: readonly RustBooleanFullLocation[];
  readonly diagnostics: readonly RustBooleanFullDiagnostic[];
  readonly unsetChannels: readonly string[];
  readonly createdFaces: number;
  readonly removedFaces: number;
  readonly boundaryEdges: number;
  readonly seamEdges: number;
  readonly names: RustBooleanFullNames;
}

export type RustBooleanFullOutcome =
  | { readonly ok: true; readonly value: RustBooleanFullReport }
  | { readonly ok: false; readonly error: RustFullOpError };

export interface RustExtractFacesResult {
  readonly mesh: RustEditMesh;
  readonly names: RustBooleanFullNames;
}

function encodeNumberToken(v: number): number | string {
  if (Number.isFinite(v)) return v;
  if (Number.isNaN(v)) return 'NaN';
  return v > 0 ? 'Infinity' : '-Infinity';
}

function serializeOptionsJson(options: RustBooleanFullOptions): Uint8Array {
  const payload: Record<string, unknown> = { operation: options.operation };
  if (options.tolerance !== undefined) payload.tolerance = encodeNumberToken(options.tolerance);
  if (options.workBudget !== undefined) payload.workBudget = encodeNumberToken(options.workBudget);
  if (options.translate !== undefined) {
    payload.translate = [
      encodeNumberToken(options.translate[0]),
      encodeNumberToken(options.translate[1]),
      encodeNumberToken(options.translate[2]),
    ];
  }
  if (options.material !== undefined) payload.material = options.material;
  if (options.labelId !== undefined) payload.labelId = options.labelId;
  if (options.label !== undefined) payload.label = options.label;
  if (options.tagId !== undefined) payload.tagId = options.tagId;
  if (options.tag !== undefined) payload.tag = options.tag;
  if (options.onPartial !== undefined) payload.onPartial = options.onPartial;
  if (options.slivers !== undefined) payload.slivers = encodeNumberToken(options.slivers);
  if (options.details !== undefined) payload.details = options.details;
  if (options.operandFaces !== undefined) payload.operandFaces = [...options.operandFaces];
  return textEncoder.encode(JSON.stringify(payload));
}

/**
 * Execute the full-contract CSG boolean operator directly on live `RustEditMesh` handles with
 * zero FXEM roundtrip. Mutates `target` in place on success and leaves `target` untouched on
 * failure. Pass `operand = undefined` with `options.operandFaces` for `FaceSelector` subsets.
 */
export function rustMeshBooleanOpFull(
  target: RustEditMesh,
  operand: RustEditMesh | undefined,
  options: RustBooleanFullOptions,
): KernelResult<RustBooleanFullOutcome> {
  const encoded = serializeOptionsJson(options);
  const operandHandle = operand !== undefined ? operand.rawHandle : 0n;
  const req = new WireEncoder(16 + encoded.byteLength)
    .u64(target.rawHandle)
    .u64(operandHandle)
    .bytes(encoded)
    .finish();
  const res = invokeModelingRpc('rpc.bool_full.boolean_op', req, target.wasm);
  if (!res.ok) return res;
  const parsed = JSON.parse(textDecoder.decode(res.value.bytes), reviveNumber);
  if (res.value.status === 1) {
    return ok({ ok: false, error: parsed as RustFullOpError });
  }
  target.syncAfterExternalWrite();
  return ok({ ok: true, value: parsed as RustBooleanFullReport });
}

/**
 * Extract selected faces (with attributes, corner channels, edge flags, and name tables)
 * from `source` into a newly allocated `RustEditMesh` handle.
 */
export function rustMeshExtractFaces(
  source: RustEditMesh,
  faces: ArrayLike<number>,
): KernelResult<RustExtractFacesResult> {
  const enc = new WireEncoder(12 + faces.length * 4).u64(source.rawHandle).u32(faces.length);
  for (let i = 0; i < faces.length; i++) {
    enc.u32((faces[i] ?? 0) >>> 0);
  }
  const res = invokeModelingRpcRaw('rpc.bool_full.extract_faces', enc.finish(), source.wasm);
  if (!res.ok) return res;
  const raw = res.value;
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const handle = dv.getBigUint64(0, true);
  const names = JSON.parse(
    textDecoder.decode(raw.subarray(8)),
    reviveNumber,
  ) as RustBooleanFullNames;
  return ok({ mesh: new RustEditMesh(source.wasm, handle), names });
}
