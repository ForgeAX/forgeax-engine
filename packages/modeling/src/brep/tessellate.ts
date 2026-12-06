import { err, ok, type Result } from '@forgeax/engine-types';
import {
  type KernelResult,
  type RustBrepDomainOutcome,
  type RustBrepTessellateOptions,
  rustBrepTessellateFxem,
  rustBrepTessellateSampledFxem,
  rustBrepTessellateToMesh,
} from '@forgeax/modeling-kernel';
import { type ModelingError, type ModelingErrorCode, modelingError } from '../errors';
import { decodeSnapshot } from '../fxem';
import type { EditMesh } from '../mesh';
import {
  adoptRustMesh,
  kernelErrorToModelingError,
  type RustEditMeshStore,
} from '../mesh-store-rust';
import { structureError } from './structure';
import { brepFail, type Shape } from './types';

/** How `uv0` is laid out: one metric chart per face, packed into the material zone cells. */
export interface UvOptions {
  /** Face role -> zone cell `[i, j]` (integers); a face whose role is absent lies in `[0, 0]`. */
  readonly zones?: Readonly<Record<string, readonly [number, number]>>;
  /** Clear border around every chart, in metres (default 1% of the largest chart side). */
  readonly gutter?: number;
}

export interface TessellateOptions {
  /** Largest turn between neighbouring samples of a curve or surface direction, in radians (default pi / 16). */
  readonly angle?: number;
  /** Largest sagitta, in metres on the surface, of any circular sample (default: none). */
  readonly chord?: number;
  /** Edges whose two face normals differ by more than this, in radians, are flagged `EDGE_SHARP` (default pi / 6). */
  readonly crease?: number;
  readonly uv?: UvOptions;
}

/** The mesh vertices sampled on each B-rep edge, in edge order from `t0` to `t1`; every use of an edge shares them. */
export interface SampledMesh {
  readonly mesh: EditMesh;
  readonly samples: ReadonlyMap<number, readonly number[]>;
  /** The B-rep face that produced each mesh face, by mesh face id. */
  readonly owner: readonly number[];
}

/** Smallest share of a cell the largest chart may span: below it float32 uv0 collapses the chart to zero area. */
export const MIN_UV_SPAN = 1e-6;

/** Largest zone cell magnitude: float32 uv0 keeps a texel apart up to here (the cap of `uv.fromPatch`). */
export const MAX_UV_CELL = 1024;

/** Boundary plus interior point cap per trimmed curved face. */
export const MAX_TRIM_POINTS = 4096;

function readZoneEntry(
  role: string,
  cell: unknown,
): Result<readonly [number, number], ModelingError> {
  if (!Array.isArray(cell) || cell.length !== 2) {
    return brepFail('brep-bad-argument', 'uv.zones maps a role to a cell [i, j] of integers', {
      role,
    });
  }
  const i = cell[0];
  const j = cell[1];
  if (!Number.isInteger(i) || !Number.isInteger(j)) {
    return brepFail('brep-bad-argument', 'uv.zones maps a role to a cell [i, j] of integers', {
      role,
    });
  }
  if (Math.abs(i) > MAX_UV_CELL || Math.abs(j) > MAX_UV_CELL) {
    return brepFail(
      'brep-bad-argument',
      `uv.zones cells are within +-${MAX_UV_CELL} (float32 uv0 loses texels beyond)`,
      { role, cell: [i, j] },
    );
  }
  return ok([i, j]);
}

function readUv(uv: UvOptions): Result<UvOptions, ModelingError> {
  if (typeof uv !== 'object' || uv === null || Array.isArray(uv)) {
    return brepFail('brep-bad-argument', 'uv is an object { zones?, gutter? }', { uv });
  }
  const { gutter, zones } = uv;
  if (gutter !== undefined && !(Number.isFinite(gutter) && gutter > 0)) {
    return brepFail('brep-bad-argument', 'uv.gutter is a finite number greater than 0', { gutter });
  }
  if (zones === undefined) {
    return ok(gutter === undefined ? {} : { gutter });
  }
  if (typeof zones !== 'object' || zones === null || Array.isArray(zones)) {
    return brepFail('brep-bad-argument', 'uv.zones is an object mapping roles to cells', { zones });
  }
  const cleanZones: Record<string, readonly [number, number]> = {};
  for (const role of Object.keys(zones)) {
    const parsed = readZoneEntry(role, zones[role]);
    if (!parsed.ok) return parsed;
    cleanZones[role] = parsed.value;
  }
  return ok({ zones: cleanZones, ...(gutter === undefined ? {} : { gutter }) });
}

function snapshotOptions(
  options: TessellateOptions,
): Result<RustBrepTessellateOptions, ModelingError> {
  let angle: number | undefined;
  let crease: number | undefined;
  let chord: number | undefined;
  let rawUv: UvOptions | undefined;
  try {
    ({ angle, crease, chord, uv: rawUv } = options);
  } catch {
    return brepFail('brep-bad-argument', 'options are readable (a property access threw)');
  }
  let uv: UvOptions | undefined;
  if (rawUv !== undefined) {
    try {
      const checked = readUv(rawUv);
      if (!checked.ok) return checked;
      uv = checked.value;
    } catch {
      return brepFail('brep-bad-argument', 'uv is readable (a property access threw)');
    }
  }
  return ok({
    ...(angle === undefined ? {} : { angle }),
    ...(chord === undefined ? {} : { chord }),
    ...(crease === undefined ? {} : { crease }),
    ...(uv === undefined ? {} : { uv }),
  });
}

function unwrapBrep<T>(res: KernelResult<RustBrepDomainOutcome<T>>): Result<T, ModelingError> {
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  if (!res.value.ok) {
    const e = res.value.error;
    return err(
      modelingError(e.code as ModelingErrorCode, e.expected, e.detail, e.hint ?? undefined),
    );
  }
  return ok(res.value.value);
}

/** Tessellates an exact B-rep `Shape` directly into a live `RustEditMeshStore` (zero FXEM round-trip). */
export function tessellateToRustStore(
  shape: Shape,
  options: TessellateOptions = {},
): Result<RustEditMeshStore, ModelingError> {
  const clean = snapshotOptions(options);
  if (!clean.ok) return clean;
  const broken = structureError(shape);
  if (broken !== undefined) return err(broken);
  const raw = unwrapBrep(rustBrepTessellateToMesh(shape, clean.value));
  if (!raw.ok) return raw;
  return ok(adoptRustMesh(raw.value.mesh, raw.value.names));
}

/** Tessellates an exact B-rep `Shape` into an `EditMesh`, delegated to the Rust/WASM kernel. */
export function tessellate(
  shape: Shape,
  options: TessellateOptions = {},
): Result<EditMesh, ModelingError> {
  const clean = snapshotOptions(options);
  if (!clean.ok) return clean;
  const broken = structureError(shape);
  if (broken !== undefined) return err(broken);
  const raw = unwrapBrep(rustBrepTessellateFxem(shape, clean.value));
  if (!raw.ok) return raw;
  return decodeSnapshot(raw.value);
}

/** @internal Direct Rust-handle companion attached for bundle-isolated `Model.fromShape`. */
(
  tessellate as typeof tessellate & {
    toRustStore?: typeof tessellateToRustStore;
  }
).toRustStore = tessellateToRustStore;

/** `tessellate` plus the per-edge sample ids and face owners, delegated to the Rust/WASM kernel. */
export function tessellateSampled(
  shape: Shape,
  options: TessellateOptions = {},
): Result<SampledMesh, ModelingError> {
  const clean = snapshotOptions(options);
  if (!clean.ok) return clean;
  const broken = structureError(shape);
  if (broken !== undefined) return err(broken);
  const raw = unwrapBrep(rustBrepTessellateSampledFxem(shape, clean.value));
  if (!raw.ok) return raw;
  const mesh = decodeSnapshot(raw.value.fxem);
  if (!mesh.ok) return mesh;
  return ok({ mesh: mesh.value, samples: raw.value.samples, owner: raw.value.owner });
}
