import { err, ok, type Result } from '@forgeax/engine-types';
import {
  type RustShellDiagnostic,
  rustExtShellFull,
  rustExtUnitOffsetsFull,
} from '@forgeax/modeling-kernel';
import { emitBevelDiagnostics, fullOpErrorToModelingError } from './bevel';
import { type ModelingError, modelingError } from './errors';
import type { Tuple3 } from './geom';
import { type EditMesh, NONE } from './mesh';
import {
  kernelErrorToModelingError,
  type RustEditMeshStore,
  syncRustToTs,
  syncTsToRust,
} from './mesh-store-rust';
import { type OpDiagnostic, type RoleCounts, requirePositive } from './ops';

const ALIVE = 0x80000000;

/** Which side of the selected surface the wall grows to: against its normals, along them, or half each. */
export type ShellDirection = 'in' | 'out' | 'both';

export interface ShellOptions {
  /** Wall thickness in meters (> 0). */
  readonly thickness: number;
  /** Default `in` (CadQuery convention: a positive thickness shells inward). */
  readonly direction?: ShellDirection;
  /**
   * When the thickness exceeds the local feature size, shell with the largest
   * thickness that fits (reported) instead of failing with `model-precondition`. With
   * direction `in` and several parts in one call, also relieve (thin, to at most a third)
   * the walls that come near another part's: they keep a third of the thickness apart, or
   * half the gap where the parts' outer surfaces are closer than that. Without it, walls
   * of two parts that cross fail with `model-precondition` at the crossing; walls that are
   * only near are a located warning.
   */
  readonly clamp?: boolean;
  /**
   * A return flange at open boundary edges (trims, panel edges): instead of a flat rim,
   * the wall folds down and runs `reach` back under the panel, its top `depth` below the
   * skin (more than the thickness; the gap is `depth - thickness`). The flange is the
   * panel's own faces within `reach` of the edge, offset along the shell's vertex offsets,
   * so it follows the tessellation (creases and tight trim corners included) and cannot
   * cross itself in-plane. Faces get role `flange`. An array gives each flange its own
   * settings; their open edges (`at`) must not overlap.
   */
  readonly flange?: ShellFlange | readonly ShellFlange[];
  /**
   * Thin the wall to nothing at open boundary edges, as stylized cloth and hair edges do:
   * every vertex's offset scales by its distance along the surface to the open boundary over
   * `taper` meters (at most 1), so boundary vertices stay put and the outer and inner walls
   * share the boundary loop, a sharp crease with no rim faces. The panel must reach full
   * thickness somewhere (its interior is farther than `taper` from every edge). Excludes
   * `flange`.
   */
  readonly taper?: number;
}

export interface ShellFlange {
  /** How far the flange runs back under the panel, in meters (> 0; whole faces, at least one ring). */
  readonly reach: number;
  /** Depth of the flange's top below the skin, in meters (> thickness). */
  readonly depth: number;
  /**
   * Inner radius of the fold, in meters (default 0, a square fold): both bends round
   * concentrically (outer radius `radius + thickness`), the skin side as an edge round. A
   * hem is the largest radius, half the gap between the panel and the flange less a
   * straight wall of 2% of the fold's height. Needs `reach > radius + thickness`.
   */
  readonly radius?: number;
  /**
   * Edge round of the skin edge before a square fold, in meters (tangent to the skin and the
   * fold wall); past the thickness the fold's inner corner rounds by `round - thickness`.
   * Excludes `radius`.
   */
  readonly round?: number;
}

/** Roles of the faces a shell adds: its wall, never part of the panel's skin. */
export const SHELL_WALL_ROLES = ['inner', 'rim', 'flange'] as const;

function buildRustToTsMaps(store: RustEditMeshStore): {
  readonly faceMap: Map<number, number>;
  readonly vertMap: Map<number, number>;
} {
  const v = store.rustMesh.views();
  const faceMap = new Map<number, number>();
  let tf = 0;
  for (let rf = 0; rf < v.faceHighWater; rf++) {
    if (((v.fGen[rf] ?? 0) & ALIVE) !== 0 && (v.fHalf[rf] ?? NONE) !== NONE) {
      faceMap.set(rf, tf++);
    }
  }
  const vertMap = new Map<number, number>();
  let tv = 0;
  for (let rv = 0; rv < v.vertexHighWater; rv++) {
    if (((v.vGen[rv] ?? 0) & ALIVE) !== 0) {
      vertMap.set(rv, tv++);
    }
  }
  return { faceMap, vertMap };
}

function remapShellDiagnostic(
  diag: RustShellDiagnostic,
  faceMap: ReadonlyMap<number, number>,
  vertMap: ReadonlyMap<number, number>,
): OpDiagnostic {
  const detail: Record<string, unknown> = { ...diag.detail };
  if (Array.isArray(detail.faces)) {
    detail.faces = (detail.faces as number[]).map((f) => faceMap.get(f) ?? f);
  }
  if (Array.isArray(detail.vertices)) {
    detail.vertices = (detail.vertices as number[]).map((v) => vertMap.get(v) ?? v);
  }
  if (Array.isArray(detail.pairs)) {
    detail.pairs = (detail.pairs as [number, number][]).map(([a, b]) => [
      faceMap.get(a) ?? a,
      faceMap.get(b) ?? b,
    ]);
  }
  if (Array.isArray(detail.nearWalls)) {
    detail.nearWalls = (
      detail.nearWalls as {
        readonly vertex: number;
        readonly thickness: number;
        readonly distance: number;
        readonly partner: number;
      }[]
    ).map((w) => ({
      ...w,
      vertex: vertMap.get(w.vertex) ?? w.vertex,
    }));
  }
  return {
    severity: diag.severity,
    message: diag.message,
    detail,
  };
}

/**
 * Unit displacement per vertex of `faces` (angle-weighted pseudo-normal direction solved against
 * incident face planes, clamped at the miter limit).
 */
export function unitOffsets(
  mesh: EditMesh,
  faces: readonly number[],
): Result<
  { readonly unit: ReadonlyMap<number, Tuple3>; readonly mitered: readonly number[] },
  ModelingError
> {
  const faceMap = new Array<number>(mesh.faceHighWater).fill(NONE);
  const tsVerts = mesh.vertices();
  const synced = syncTsToRust(mesh, { domain: 'face', ids: faceMap });
  if (!synced.ok) return synced;
  const store = synced.value;
  try {
    const rustFaces = faces.map((f) => faceMap[f] ?? NONE).filter((f) => f !== NONE);
    const res = rustExtUnitOffsetsFull(store.rustMesh, rustFaces);
    if (!res.ok) return err(kernelErrorToModelingError(res.error));
    if (!res.value.ok) return err(fullOpErrorToModelingError(res.value.error));
    const unit = new Map<number, Tuple3>();
    for (const [rv, x, y, z] of res.value.report.unit) {
      const tv = tsVerts[rv];
      if (tv !== undefined) unit.set(tv, [x, y, z]);
    }
    const mitered = res.value.report.mitered.map((rv) => tsVerts[rv] ?? rv);
    return ok({ unit, mitered });
  } finally {
    store.dispose();
  }
}

function validateShellFlange(flange: ShellFlange, thickness: number): Result<void, ModelingError> {
  const reach = requirePositive('flange.reach', flange.reach);
  if (!reach.ok) return reach;
  if (!(Number.isFinite(flange.depth) && flange.depth > thickness)) {
    return err(
      modelingError(
        'model-invalid-argument',
        'flange.depth is finite and more than the thickness',
        { depth: flange.depth, thickness },
      ),
    );
  }
  for (const name of ['radius', 'round'] as const) {
    const value = flange[name];
    if (value !== undefined && !(Number.isFinite(value) && value >= 0)) {
      return err(
        modelingError('model-invalid-argument', `flange.${name} is a finite number >= 0`, {
          [name]: value,
        }),
      );
    }
  }
  if ((flange.radius ?? 0) > 0 && (flange.round ?? 0) > 0) {
    return err(
      modelingError(
        'model-invalid-argument',
        'a flange has a fold radius or a skin round, not both',
        { radius: flange.radius, round: flange.round },
        'a rounded fold already rounds the skin edge with radius + thickness',
      ),
    );
  }
  return ok(undefined);
}

function validateShellOptions(
  options: ShellOptions,
): Result<
  { readonly direction: ShellDirection; readonly flanges: readonly ShellFlange[] },
  ModelingError
> {
  const thickness = requirePositive('thickness', options.thickness);
  if (!thickness.ok) return thickness;
  const direction = options.direction ?? 'in';
  if (direction !== 'in' && direction !== 'out' && direction !== 'both') {
    return err(
      modelingError('model-invalid-argument', "direction is 'in', 'out' or 'both'", {
        direction,
      }),
    );
  }
  const flanges = (
    options.flange === undefined
      ? []
      : Array.isArray(options.flange)
        ? options.flange
        : [options.flange]
  ) as readonly ShellFlange[];
  for (const flange of flanges) {
    const valid = validateShellFlange(flange, options.thickness);
    if (!valid.ok) return valid;
  }
  if (options.taper !== undefined) {
    const taper = requirePositive('taper', options.taper);
    if (!taper.ok) return taper;
    if (flanges.length > 0) {
      return err(
        modelingError('model-invalid-argument', 'a shell has a taper or a flange, not both', {
          taper: options.taper,
        }),
      );
    }
  }
  return ok({ direction, flanges });
}

/** Run full-contract shell directly on a `RustEditMeshStore` without TS EditMesh sync. */
export function shellOnRustStore(
  store: RustEditMeshStore,
  faces: readonly number[],
  open: readonly number[],
  options: ShellOptions,
  label: number,
  tolerance: number,
  diagnostics: OpDiagnostic[],
  flangeAt?: readonly (readonly number[] | undefined)[],
): Result<RoleCounts, ModelingError> {
  const validated = validateShellOptions(options);
  if (!validated.ok) return validated;
  const { direction, flanges } = validated.value;
  if (label !== 0) {
    store.internRole('inner');
    store.internRole('rim');
    store.internRole('flange');
    store.internRole('bevel');
    store.internRole('corner');
  }
  const folds = flanges.map((fl, i) => {
    const at = flangeAt?.[i];
    return {
      reach: fl.reach,
      depth: fl.depth,
      radius: fl.radius ?? 0,
      round: fl.round ?? 0,
      ...(at === undefined ? {} : { at: [...at] }),
    };
  });
  const res = rustExtShellFull(store.rustMesh, faces, open, {
    thickness: options.thickness,
    direction,
    clamp: options.clamp === true,
    ...(options.taper === undefined ? {} : { taper: options.taper }),
    label,
    tolerance,
    ...(folds.length === 0 ? {} : { folds }),
  });
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  if (!res.value.ok) return err(fullOpErrorToModelingError(res.value.error));
  const { faceMap, vertMap } = buildRustToTsMaps(store);
  const report = res.value.report;
  for (const d of report.diagnostics) {
    diagnostics.push(remapShellDiagnostic(d, faceMap, vertMap));
  }
  if (report.bevel !== null) {
    const remappedBevel = {
      ...report.bevel,
      crossingPairs: report.bevel.crossingPairs.map(([a, b]): [number, number] => [
        faceMap.get(a) ?? a,
        faceMap.get(b) ?? b,
      ]),
    };
    emitBevelDiagnostics(remappedBevel, diagnostics);
  }
  return ok({ ...report.counts });
}

/**
 * Thicken a closed or open surface into a wall.
 * `faces` must be whole parts: no edge of them borders an unselected face. `open`
 * faces (a subset of `faces`) are removed first, so their outlines become openings.
 */
export function shell(
  mesh: EditMesh,
  faces: readonly number[],
  open: readonly number[],
  options: ShellOptions,
  label: number,
  tolerance: number,
  diagnostics: OpDiagnostic[],
  /** Receives the faces the shell created (layer re-tags them). */
  created?: { readonly inner: number[]; readonly rims: number[] },
  /** With `options.flange`: per flange, the faces whose open boundary edges get it (default all). */
  flangeAt?: readonly (readonly number[] | undefined)[],
): Result<RoleCounts, ModelingError> {
  const validated = validateShellOptions(options);
  if (!validated.ok) return validated;
  const { direction, flanges } = validated.value;

  const faceMap = new Array<number>(mesh.faceHighWater).fill(NONE);
  const synced = syncTsToRust(mesh, { domain: 'face', ids: faceMap });
  if (!synced.ok) return synced;
  const store = synced.value;
  try {
    if (label !== 0) {
      store.internRole('inner');
      store.internRole('rim');
      store.internRole('flange');
      store.internRole('bevel');
      store.internRole('corner');
    }
    const rustFaces = faces.map((f) => faceMap[f] ?? NONE).filter((f) => f !== NONE);
    const rustOpen = open.map((f) => faceMap[f] ?? NONE).filter((f) => f !== NONE);
    const folds = flanges.map((fl, i) => {
      const atTs = flangeAt?.[i];
      return {
        reach: fl.reach,
        depth: fl.depth,
        radius: fl.radius ?? 0,
        round: fl.round ?? 0,
        ...(atTs === undefined
          ? {}
          : { at: atTs.map((f) => faceMap[f] ?? NONE).filter((f) => f !== NONE) }),
      };
    });
    const res = rustExtShellFull(store.rustMesh, rustFaces, rustOpen, {
      thickness: options.thickness,
      direction,
      clamp: options.clamp === true,
      ...(options.taper === undefined ? {} : { taper: options.taper }),
      label,
      tolerance,
      ...(folds.length === 0 ? {} : { folds }),
    });
    if (!res.ok) return err(kernelErrorToModelingError(res.error));
    if (!res.value.ok) return err(fullOpErrorToModelingError(res.value.error));

    const { faceMap: rToTsFace, vertMap: rToTsVert } = buildRustToTsMaps(store);
    const report = res.value.report;
    if (created !== undefined) {
      for (const rf of report.inner) {
        const tf = rToTsFace.get(rf);
        if (tf !== undefined) created.inner.push(tf);
      }
      for (const rf of report.rims) {
        const tf = rToTsFace.get(rf);
        if (tf !== undefined) created.rims.push(tf);
      }
    }
    for (const d of report.diagnostics) {
      diagnostics.push(remapShellDiagnostic(d, rToTsFace, rToTsVert));
    }
    if (report.bevel !== null) {
      const remappedBevel = {
        ...report.bevel,
        crossingPairs: report.bevel.crossingPairs.map(([a, b]): [number, number] => [
          rToTsFace.get(a) ?? a,
          rToTsFace.get(b) ?? b,
        ]),
      };
      emitBevelDiagnostics(remappedBevel, diagnostics);
    }
    syncRustToTs(store, mesh);
    return ok({ ...report.counts });
  } finally {
    store.dispose();
  }
}
