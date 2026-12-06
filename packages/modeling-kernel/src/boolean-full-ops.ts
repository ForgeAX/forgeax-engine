import type { ModelingKernelWasmExports } from '@forgeax/modeling-kernel-wasm';
import { RustEditMesh } from './edit-mesh';
import { align8, readLastBlobJson, stageBytes, textEncoder } from './ffi-codec';
import type { RustFullOpError } from './ops-ext-jobs';
import { err, KernelError, type KernelResult, ok, readKernelError } from './result';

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
  readonly reason: 'open-edge' | 'non-manifold-edge' | 'unmapped-face' | 'volume';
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

function stageU32Array(wasm: ModelingKernelWasmExports, values: ArrayLike<number>): number {
  const byteLen = values.length * 4;
  const base = align8(wasm.mk_scratch_ensure(align8(Math.max(8, byteLen)) + 16));
  if (values.length > 0) {
    const dst = new Uint32Array(wasm.memory.buffer, base, values.length);
    for (let i = 0; i < values.length; i++) {
      dst[i] = (values[i] ?? 0) >>> 0;
    }
  }
  return base;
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
  const wasm = target.wasm;
  if (typeof wasm.mk_mesh_boolean_op_full !== 'function') {
    return err(
      new KernelError(
        'kernel-capability-unavailable',
        'boolean_full',
        'WASM export mk_mesh_boolean_op_full is not available',
      ),
    );
  }
  const encoded = serializeOptionsJson(options);
  const optsPtr = stageBytes(wasm, encoded);
  const operandHandle = operand !== undefined ? operand.rawHandle : 0n;
  const rc = wasm.mk_mesh_boolean_op_full(
    target.rawHandle,
    operandHandle,
    optsPtr,
    encoded.byteLength,
    0,
    0,
  );
  if (rc < 0) return err(readKernelError(wasm));
  if (rc === 1) {
    return ok({ ok: false, error: readLastBlobJson<RustFullOpError>(wasm) });
  }
  target.syncAfterExternalWrite();
  return ok({ ok: true, value: readLastBlobJson<RustBooleanFullReport>(wasm) });
}

/**
 * Extract selected faces (with attributes, corner channels, edge flags, and name tables)
 * from `source` into a newly allocated `RustEditMesh` handle.
 */
export function rustMeshExtractFaces(
  source: RustEditMesh,
  faces: ArrayLike<number>,
): KernelResult<RustExtractFacesResult> {
  const wasm = source.wasm;
  if (typeof wasm.mk_mesh_extract_faces !== 'function') {
    return err(
      new KernelError(
        'kernel-capability-unavailable',
        'boolean_full',
        'WASM export mk_mesh_extract_faces is not available',
      ),
    );
  }
  const ptr = stageU32Array(wasm, faces);
  const handle = wasm.mk_mesh_extract_faces(source.rawHandle, ptr, faces.length);
  if (handle === 0n) return err(readKernelError(wasm));
  const names = readLastBlobJson<RustBooleanFullNames>(wasm);
  return ok({ mesh: new RustEditMesh(wasm, handle), names });
}
