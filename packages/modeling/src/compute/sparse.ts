import { err, ok, type Result } from '@forgeax/engine-types';
import { rustLeastSquaresCholesky, rustSolveSparseFull } from '@forgeax/modeling-kernel';
import { fullOpErrorToModelingError } from '../bevel';
import { type ModelingError, modelingError } from '../errors';
import { kernelErrorToModelingError } from '../mesh-store-rust';
import type { BackendOutput, SolveSparseParams, WorkMeter } from './job';

/** Compressed sparse rows: columns ascend within each row and duplicates are summed. */
export interface CsrMatrix {
  readonly rows: number;
  readonly cols: number;
  readonly rowPtr: Int32Array;
  readonly colIdx: Int32Array;
  readonly values: Float64Array;
}

/** Coordinate triplets collected by an assembler before compression. */
export class TripletList {
  readonly rowsOf: number[] = [];
  readonly colsOf: number[] = [];
  readonly valuesOf: number[] = [];
  readonly rows: number;
  readonly cols: number;

  constructor(rows: number, cols: number) {
    this.rows = rows;
    this.cols = cols;
  }

  add(row: number, col: number, value: number): void {
    if (value === 0) return;
    this.rowsOf.push(row);
    this.colsOf.push(col);
    this.valuesOf.push(value);
  }

  /** Compress to CSR; duplicates are summed in `add` order, so equal call sequences give equal bits. */
  toCsr(): CsrMatrix {
    const n = this.valuesOf.length;
    const counts = new Int32Array(this.rows + 1);
    for (let k = 0; k < n; k++) {
      const r = (this.rowsOf[k] as number) + 1;
      counts[r] = (counts[r] as number) + 1;
    }
    const start = new Int32Array(this.rows + 1);
    for (let i = 0; i < this.rows; i++) {
      start[i + 1] = (start[i] as number) + (counts[i + 1] as number);
    }
    const order = new Int32Array(n);
    const fill = start.slice(0, this.rows);
    for (let k = 0; k < n; k++) {
      const r = this.rowsOf[k] as number;
      order[fill[r] as number] = k;
      fill[r] = (fill[r] as number) + 1;
    }
    const rowPtr = new Int32Array(this.rows + 1);
    const colIdx: number[] = [];
    const values: number[] = [];
    for (let i = 0; i < this.rows; i++) {
      const slice = Array.from(order.subarray(start[i] as number, start[i + 1] as number));
      slice.sort((a, b) => (this.colsOf[a] as number) - (this.colsOf[b] as number) || a - b);
      for (const k of slice) {
        const c = this.colsOf[k] as number;
        const v = this.valuesOf[k] as number;
        if (colIdx.length > (rowPtr[i] as number) && colIdx[colIdx.length - 1] === c) {
          values[values.length - 1] = (values[values.length - 1] as number) + v;
        } else {
          colIdx.push(c);
          values.push(v);
        }
      }
      rowPtr[i + 1] = colIdx.length;
    }
    return {
      rows: this.rows,
      cols: this.cols,
      rowPtr,
      colIdx: Int32Array.from(colIdx),
      values: Float64Array.from(values),
    };
  }
}

/** y = A x */
export function multiply(a: CsrMatrix, x: Float64Array, y: Float64Array): void {
  for (let i = 0; i < a.rows; i++) {
    let sum = 0;
    for (let k = a.rowPtr[i] as number; k < (a.rowPtr[i + 1] as number); k++) {
      sum += (a.values[k] as number) * (x[a.colIdx[k] as number] as number);
    }
    y[i] = sum;
  }
}

/** y = A^T x */
export function multiplyTransposed(a: CsrMatrix, x: Float64Array, y: Float64Array): void {
  y.fill(0);
  for (let i = 0; i < a.rows; i++) {
    const xi = x[i] as number;
    if (xi === 0) continue;
    for (let k = a.rowPtr[i] as number; k < (a.rowPtr[i + 1] as number); k++) {
      const c = a.colIdx[k] as number;
      y[c] = (y[c] as number) + (a.values[k] as number) * xi;
    }
  }
}

const CSR_MAGIC = 0x53435846; // "FXCS" little-endian
const CSR_HEADER = 16;

/**
 * Canonical CSR bytes of a solve.sparse input: header (magic, rows, cols, nnz as
 * little-endian int32), rowPtr and colIdx (int32), values (float64), all little-endian.
 */
export function encodeCsr(a: CsrMatrix): Uint8Array {
  const nnz = a.values.length;
  const bytes = new Uint8Array(CSR_HEADER + (a.rows + 1 + nnz) * 4 + nnz * 8);
  const view = new DataView(bytes.buffer);
  view.setInt32(0, CSR_MAGIC, true);
  view.setInt32(4, a.rows, true);
  view.setInt32(8, a.cols, true);
  view.setInt32(12, nnz, true);
  let o = CSR_HEADER;
  for (const v of a.rowPtr) {
    view.setInt32(o, v, true);
    o += 4;
  }
  for (const v of a.colIdx) {
    view.setInt32(o, v, true);
    o += 4;
  }
  for (const v of a.values) {
    view.setFloat64(o, v, true);
    o += 8;
  }
  return bytes;
}

export function encodeVector(v: Float64Array): Uint8Array {
  const bytes = new Uint8Array(v.length * 8);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < v.length; i++) view.setFloat64(i * 8, v[i] as number, true);
  return bytes;
}

export function decodeVector(bytes: Uint8Array): Float64Array {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out = new Float64Array(bytes.byteLength >> 3);
  for (let i = 0; i < out.length; i++) out[i] = view.getFloat64(i * 8, true);
  return out;
}

function invalid(expected: string, detail: Record<string, unknown>): ModelingError {
  return modelingError('model-invalid-argument', expected, detail);
}

export function decodeCsr(bytes: Uint8Array): Result<CsrMatrix, ModelingError> {
  if (bytes.byteLength < CSR_HEADER) return err(invalid('a CSR input of at least 16 bytes', {}));
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const [magic, rows, cols, nnz] = [0, 4, 8, 12].map((o) => view.getInt32(o, true)) as [
    number,
    number,
    number,
    number,
  ];
  if (magic !== CSR_MAGIC || rows < 0 || cols < 0 || nnz < 0) {
    return err(invalid('the input starts with the FXCS header', { rows, cols, nnz }));
  }
  if (bytes.byteLength !== CSR_HEADER + (rows + 1 + nnz) * 4 + nnz * 8) {
    return err(invalid('the CSR byte length matches its header', { rows, cols, nnz }));
  }
  const rowPtr = new Int32Array(rows + 1);
  const colIdx = new Int32Array(nnz);
  const values = new Float64Array(nnz);
  let o = CSR_HEADER;
  for (let i = 0; i <= rows; i++, o += 4) rowPtr[i] = view.getInt32(o, true);
  for (let i = 0; i < nnz; i++, o += 4) colIdx[i] = view.getInt32(o, true);
  for (let i = 0; i < nnz; i++, o += 8) values[i] = view.getFloat64(o, true);
  if (rowPtr[0] !== 0 || rowPtr[rows] !== nnz) {
    return err(invalid('rowPtr runs from 0 to nnz', { rows, nnz }));
  }
  for (let i = 0; i < rows; i++) {
    if ((rowPtr[i + 1] as number) < (rowPtr[i] as number)) {
      return err(invalid('rowPtr does not decrease', { row: i }));
    }
  }
  for (let k = 0; k < nnz; k++) {
    const c = colIdx[k] as number;
    if (c < 0 || c >= cols || !Number.isFinite(values[k] as number)) {
      return err(invalid('column indices are in range and values are finite', { entry: k }));
    }
  }
  return ok({ rows, cols, rowPtr, colIdx, values });
}

export interface SolveOutcome {
  readonly x: Float64Array;
  readonly iterations: number;
  /** Relative residual: ||b - Ax|| / ||b|| (CG), ||A^T(b - Ax)|| / ||A^T b|| (CGLS). */
  readonly residual: number;
}

export const DEFAULT_SOLVE_TOLERANCE = 1e-10;

function checkNonFinite(a: CsrMatrix, b: Float64Array, initial?: Float64Array): string | undefined {
  for (let i = 0; i < a.values.length; i++) if (!Number.isFinite(a.values[i])) return 'the matrix';
  for (let i = 0; i < b.length; i++) if (!Number.isFinite(b[i])) return 'the right-hand side';
  if (initial !== undefined) {
    for (let i = 0; i < initial.length; i++)
      if (!Number.isFinite(initial[i])) return 'the initial guess';
  }
  return undefined;
}

/**
 * Solve A x = b (SPD A) by conjugate gradients / Jacobi-PCG, or min ||A x - b|| by CGLS,
 * executed in the Rust WASM kernel with exact work-budget metering.
 */
export function solveSparse(
  a: CsrMatrix,
  b: Float64Array,
  params: SolveSparseParams,
  work: WorkMeter,
  initial?: Float64Array,
): Result<SolveOutcome, ModelingError> {
  if (!work.spend(0)) return err(work.failure as ModelingError);
  const tolerance = params.tolerance ?? DEFAULT_SOLVE_TOLERANCE;
  if (!(tolerance > 0 && tolerance < 1)) {
    return err(invalid('tolerance is in (0, 1)', { tolerance }));
  }
  if (b.length !== a.rows) {
    return err(
      invalid('the right-hand side has one value per row', { rows: a.rows, rhs: b.length }),
    );
  }
  const square = params.method !== 'cgls';
  if (square && a.rows !== a.cols) {
    return err(invalid(`${params.method} takes a square matrix`, { rows: a.rows, cols: a.cols }));
  }
  if (initial !== undefined && initial.length !== a.cols) {
    return err(invalid('the initial guess has one value per column', { cols: a.cols }));
  }
  const bad = checkNonFinite(a, b, initial);
  if (bad !== undefined) return err(invalid(`${bad} holds only finite values`, { input: bad }));
  const maxIterations = params.maxIterations ?? Math.max(100, 4 * a.cols);
  if (!(Number.isInteger(maxIterations) && maxIterations >= 1)) {
    return err(invalid('maxIterations is an integer >= 1', { maxIterations }));
  }
  const res = rustSolveSparseFull(encodeCsr(a), encodeVector(b), {
    method: params.method,
    tolerance,
    maxIterations,
    ...(params.precondition === undefined ? {} : { precondition: params.precondition }),
    ...(initial === undefined ? {} : { initialBytes: encodeVector(initial) }),
    budget: Math.max(0, work.budget - work.units),
  });
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  if (!res.value.ok) return err(fullOpErrorToModelingError(res.value.error));
  if (!work.spend(res.value.value.workSpent)) return err(work.failure as ModelingError);
  return ok({
    x: res.value.value.solution,
    iterations: res.value.value.iterations,
    residual: res.value.value.residual,
  });
}

/** Job entry: inputs [CSR, rhs, initial?]; output [solution]. */
export function runSolveJob(
  inputs: readonly Uint8Array[],
  params: SolveSparseParams,
  work: WorkMeter,
): Result<BackendOutput<'solve.sparse'>, ModelingError> {
  if (!work.spend(0)) return err(work.failure as ModelingError);
  if (inputs.length < 2 || inputs.length > 3) {
    return err(
      invalid('solve.sparse takes [CSR, rhs] or [CSR, rhs, initial]', { inputs: inputs.length }),
    );
  }
  const a = decodeCsr(inputs[0] as Uint8Array);
  if (!a.ok) return a;
  const solved = solveSparse(
    a.value,
    decodeVector(inputs[1] as Uint8Array),
    params,
    work,
    inputs[2] === undefined ? undefined : decodeVector(inputs[2]),
  );
  if (!solved.ok) return solved;
  return ok({
    status: 'ok',
    outputs: [encodeVector(solved.value.x)],
    provenance: null,
    metrics: {
      rows: a.value.rows,
      cols: a.value.cols,
      nnz: a.value.values.length,
      iterations: solved.value.iterations,
      residual: solved.value.residual,
    },
    locations: [],
  });
}

/**
 * Direct least squares: Cholesky of A^T A in envelope storage under RCM column order,
 * executed in the Rust WASM kernel. Returns undefined when envelope exceeds limit or a pivot
 * falls below floor (caller falls back to CGLS).
 */
export function leastSquaresCholesky(
  a: CsrMatrix,
  b: Float64Array,
  work: WorkMeter,
): Result<SolveOutcome, ModelingError> | undefined {
  if (!work.spend(0)) return err(work.failure as ModelingError);
  if (a.cols === 0) return undefined;
  const res = rustLeastSquaresCholesky(
    encodeCsr(a),
    encodeVector(b),
    Math.max(0, work.budget - work.units),
  );
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  if (!res.value.ok) return err(fullOpErrorToModelingError(res.value.error));
  if ('fallback' in res.value.value) {
    if (!work.spend(res.value.value.workSpent)) return err(work.failure as ModelingError);
    return undefined;
  }
  if (!work.spend(res.value.value.workSpent)) return err(work.failure as ModelingError);
  return ok({
    x: res.value.value.x,
    iterations: res.value.value.iterations,
    residual: res.value.value.residual,
  });
}
