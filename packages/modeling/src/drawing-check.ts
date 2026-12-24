import { err, ok, type Result } from '@forgeax/engine-types';
import {
  type RustDrawingErrorPayload,
  type RustEditMesh,
  rustDrawingMaskIoU,
  rustDrawingPerspectiveIoU,
  rustDrawingSilhouetteIoU,
  rustExtPlaneCutReport,
} from '@forgeax/modeling-kernel/poly';
import { maxOf, minOf } from './arrays';
import { compareLines, outlineDeviation, spanDeviation } from './contour';
import { atan2, hypot2 } from './dmath';
import {
  type BaseView,
  chain,
  type DrawingView,
  type DrawnDimension,
  type DrawnLine,
  type DrawnNote,
  drawingBaseView,
  drawingViewFrame,
  type PlaneFrame,
  type ResolvedDrawing,
  type Segment2,
} from './drawing';

import {
  invalidArgument,
  type ModelingError,
  type ModelingErrorCode,
  modelingError,
} from './errors';
import { dot, sub, type Tuple3 } from './geom';
import { type EditMesh, NONE } from './mesh';
import {
  decodeFxemToRustStore,
  kernelErrorToModelingError,
  type RustEditMeshStore,
  syncTsToRust,
} from './mesh-store-rust';
import type { Model } from './model';
import { curvePoint } from './nurbs';
import type { Point2 } from './primitives';
import { SurfaceQuery } from './shell';
import type { FeatureLine } from './surface-analysis';
import {
  fromView,
  ORTHO_VIEWS,
  type OrthoView,
  type PerspectiveView,
  perspectiveFrame,
  toView,
  type ViewFrame,
} from './views';

/**
 * 3D against the session's design drawings (`validate({ drawing })`): drawn sections against
 * the state cut at their station, closed silhouettes against the state's projection (IoU),
 * feature curves against the session feature line their `link` names, and dimensions against
 * the span their refs draw. Spatial tolerances live on each item (`item.tolerance`); silhouette
 * IoU and feature coverage thresholds are checked only when explicitly requested via options.
 */

export type DrawingCheck = 'section' | 'silhouette' | 'feature' | 'dimension' | 'material';

export interface DrawingCheckOptions {
  /** How far (m) a cut or projected point may lie from a drawn piece and still count against it (default 0.05). */
  readonly reach?: number;
  /** Explicit minimum share in [0, 1] of a drawn feature curve (inside its insets) the session line must cover; omitted skips coverage gating. */
  readonly coverage?: number;
  /** Explicit minimum silhouette IoU in [0, 1] for closed silhouette curves; omitted skips silhouette IoU gating. */
  readonly minIoU?: number;
}

/** One failed drawing check, in the `detail` of a `drawing` validation warning. */
export interface DrawingFinding {
  readonly check: DrawingCheck;
  readonly drawing: string;
  readonly item: string;
  readonly view: string;
  /** Item's declared spatial tolerance (m, or rad for angle dimensions), when specified. */
  readonly tolerance?: number;
  /** section: largest drawn-to-3D distance (m); feature: the same over the span both share. */
  readonly max?: number;
  /** section, feature: largest 3D-to-drawn distance (m), inside the piece's span. */
  readonly back?: number;
  /** section: share of drawn samples beyond the tolerance. */
  readonly outside?: number;
  /** feature: share of the drawn curve (inside its insets) the session line covers. */
  readonly coverage?: number;
  /** silhouette: intersection over union of the drawn outline and the projection. */
  readonly iou?: number;
  /** dimension: the span measured from the refs (m or radians). */
  readonly measured?: number;
  readonly value?: number;
  /** material: the slot the callout names. */
  readonly expected?: string;
  /** material: the slot of the face under the point; absent when the point could not be measured. */
  readonly found?: string;
}

/** Validate caller-supplied `DrawingCheckOptions`, returning an error on non-finite or out-of-range values. */
export function validateDrawingCheckOptions(
  options: DrawingCheckOptions,
): ModelingError | undefined {
  if (
    options.reach !== undefined &&
    (typeof options.reach !== 'number' || !Number.isFinite(options.reach) || !(options.reach > 0))
  ) {
    return invalidArgument('drawing.reach is a finite positive number', {
      reach: options.reach,
    }).error;
  }
  if (
    options.coverage !== undefined &&
    (typeof options.coverage !== 'number' ||
      !Number.isFinite(options.coverage) ||
      options.coverage < 0 ||
      options.coverage > 1)
  ) {
    return invalidArgument('drawing.coverage is a finite number in [0, 1]', {
      coverage: options.coverage,
    }).error;
  }
  if (
    options.minIoU !== undefined &&
    (typeof options.minIoU !== 'number' ||
      !Number.isFinite(options.minIoU) ||
      options.minIoU < 0 ||
      options.minIoU > 1)
  ) {
    return invalidArgument('drawing.minIoU is a finite number in [0, 1]', {
      minIoU: options.minIoU,
    }).error;
  }
  return undefined;
}

/** Overlap of two equal-size boolean masks (nonzero = inside): IoU and the cells only one holds. */
export interface MaskIoU {
  readonly iou: number;
  readonly onlyA: number;
  readonly onlyB: number;
}

function drawingErrorToModelingError(error: RustDrawingErrorPayload): ModelingError {
  return modelingError(
    error.code as ModelingErrorCode,
    error.expected,
    error.detail,
    error.hint ?? undefined,
  );
}

/** Intersection over union of two boolean masks of equal size; two empty masks score 1. */
export function maskIoU(a: Uint8Array, b: Uint8Array): Result<MaskIoU, ModelingError> {
  const res = rustDrawingMaskIoU(a, b);
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  if (!res.value.ok) return err(drawingErrorToModelingError(res.value.error));
  return ok(res.value.value);
}

interface BorrowedRustMesh {
  readonly mesh: RustEditMesh;
  readonly owned?: RustEditMeshStore;
}

/** Borrow a live Rust mesh from a session, or decode/sync one that the caller disposes. */
function borrowRustMesh(subject: Model | Uint8Array): Result<BorrowedRustMesh, ModelingError> {
  if (subject instanceof Uint8Array) {
    const decoded = decodeFxemToRustStore(subject);
    return decoded.ok ? ok({ mesh: decoded.value.rustMesh, owned: decoded.value }) : decoded;
  }
  const live = subject._liveRustStore();
  if (live !== undefined) return ok({ mesh: live.rustMesh });
  const synced = syncTsToRust(subject.editMesh);
  return synced.ok ? ok({ mesh: synced.value.rustMesh, owned: synced.value }) : synced;
}

function resolveViewFrame(view: OrthoView | ViewFrame): ViewFrame {
  return typeof view === 'string' ? ORTHO_VIEWS[view] : view;
}

function rustSilhouetteIoU(
  mesh: RustEditMesh,
  view: OrthoView | ViewFrame,
  outlines: readonly (readonly Point2[])[],
  cell: number,
  otherMesh?: RustEditMesh,
): Result<MaskIoU, ModelingError> {
  if (!(cell > 0) || !Number.isFinite(cell)) return invalidArgument('cell > 0', { cell });
  const res = rustDrawingSilhouetteIoU(mesh, resolveViewFrame(view), outlines, cell, otherMesh);
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  if (!res.value.ok) return err(drawingErrorToModelingError(res.value.error));
  return ok(res.value.value);
}

/**
 * Silhouette overlap of a session (or FXEM snapshot) with a reference: an outline drawn in
 * an ortho view, or another session or snapshot (the high a low is checked against).
 * Ortho views rasterise on one grid of `cell` meters (default 5 mm) over the joint bounds;
 * a perspective view rasterises both meshes into its own `pixels` square image (`cell`
 * unused), and needs a mesh reference and every vertex in front of the eye.
 */
export function silhouetteIoU(
  subject: Model | Uint8Array,
  view: OrthoView | PerspectiveView,
  reference: readonly Point2[] | Model | Uint8Array,
  cell = 0.005,
): Result<MaskIoU, ModelingError> {
  const a = borrowRustMesh(subject);
  if (!a.ok) return a;
  try {
    if (typeof view !== 'string') {
      if (Array.isArray(reference)) {
        return invalidArgument(
          'a perspective silhouette compares against a session or snapshot',
          {},
          'pass the reference model; drawn outlines belong to ortho views',
        );
      }
      const b = borrowRustMesh(reference as Model | Uint8Array);
      if (!b.ok) return b;
      try {
        return perspectiveIoU(a.value.mesh, b.value.mesh, view);
      } finally {
        b.value.owned?.dispose();
      }
    }
    if (Array.isArray(reference)) {
      return rustSilhouetteIoU(a.value.mesh, view, [reference as readonly Point2[]], cell);
    }
    const b = borrowRustMesh(reference as Model | Uint8Array);
    if (!b.ok) return b;
    try {
      return rustSilhouetteIoU(a.value.mesh, view, [], cell, b.value.mesh);
    } finally {
      b.value.owned?.dispose();
    }
  } finally {
    a.value.owned?.dispose();
  }
}

/** Both meshes' faces filled into one perspective image. */
function perspectiveIoU(
  a: RustEditMesh,
  b: RustEditMesh,
  view: PerspectiveView,
): Result<MaskIoU, ModelingError> {
  if (perspectiveFrame(view) === undefined) {
    return invalidArgument(
      'a perspective view has eye != target, an up not along the view, fovY in (0, 170) and integer pixels in [8, 4096]',
      { view },
    );
  }
  const res = rustDrawingPerspectiveIoU(a, b, view);
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  if (!res.value.ok) return err(drawingErrorToModelingError(res.value.error));
  return ok(res.value.value);
}

/** Boundary edges of a cut `RustEditMesh` on `frame`'s plane, read directly from WASM SoA views. */
function rustSectionSegments(
  rustMesh: RustEditMesh,
  frame: PlaneFrame,
  tolerance: number,
): Segment2[] {
  const v = rustMesh.views();
  const out: Segment2[] = [];
  const edgeHW = v.halfHighWater >> 1;
  for (let e = 0; e < edgeHW; e++) {
    const h0 = e * 2;
    const va = v.hVert[h0] ?? NONE;
    const vb = v.hVert[h0 + 1] ?? NONE;
    if (va === NONE || vb === NONE) continue;
    const fa = v.hFace[h0] ?? NONE;
    const fb = v.hFace[h0 + 1] ?? NONE;
    if ((fa === NONE) === (fb === NONE)) continue;
    const a: Tuple3 = [
      v.pos[va * 3] as number,
      v.pos[va * 3 + 1] as number,
      v.pos[va * 3 + 2] as number,
    ];
    const b: Tuple3 = [
      v.pos[vb * 3] as number,
      v.pos[vb * 3 + 1] as number,
      v.pos[vb * 3 + 2] as number,
    ];
    const da = sub(a, frame.origin);
    if (Math.abs(dot(da, frame.normal)) > tolerance) continue;
    const db = sub(b, frame.origin);
    if (Math.abs(dot(db, frame.normal)) > tolerance) continue;
    out.push([
      [dot(da, frame.u), dot(da, frame.v)],
      [dot(db, frame.u), dot(db, frame.v)],
    ]);
  }
  return out;
}

/** Cut a cloned Rust mesh on the section plane and chain the boundary segments in plane coordinates. */
function rustCutSection(baseMesh: RustEditMesh, frame: PlaneFrame, tolerance: number): Point2[][] {
  const cloned = baseMesh.clone();
  if (!cloned.ok) return [];
  const copy = cloned.value;
  try {
    const normal: Tuple3 = [-frame.normal[0], -frame.normal[1], -frame.normal[2]];
    const cut = rustExtPlaneCutReport(copy, frame.origin, normal, {
      positiveOnly: true,
      fillHolesCap: false,
      tolerance,
      label: 0,
      material: -1,
      tag: -1,
    });
    if (!cut.ok) return [];
    return chain(rustSectionSegments(copy, frame, tolerance * 10), tolerance * 10);
  } finally {
    copy.dispose();
  }
}

/** The plane frame of a section view in its own view coordinates (u, v as the drawing reads them). */
function sectionFrame(view: BaseView) {
  const { frame, depth } = drawingViewFrame(view);
  return {
    origin: [frame.toward[0] * depth, frame.toward[1] * depth, frame.toward[2] * depth] as Tuple3,
    u: frame.right,
    v: frame.up,
    normal: frame.toward,
  };
}

/** The material slot of the first face the callout's point sees along its view; undefined when unmeasurable. */
function materialUnder(
  note: DrawnNote,
  d: ResolvedDrawing,
  view: BaseView,
  mesh: EditMesh,
  query: SurfaceQuery | undefined,
): string | undefined {
  const point = d.items.find((x) => x.kind === 'point' && x.id === note.refs?.[0]);
  if (point === undefined || point.kind !== 'point' || point.depth === undefined) return undefined;
  if (query === undefined) return undefined;
  const { frame } = drawingViewFrame(view);
  const origin = fromView(frame, point.at, point.depth);
  const hit = query.cast(origin, [-frame.toward[0], -frame.toward[1], -frame.toward[2]]);
  if (hit === undefined) return undefined;
  return mesh.materialNames[mesh.fMaterial[hit.face] as number];
}

/** Two-sided deviation of a drawn open piece against measured polylines in its view. */
function compare(
  drawn: readonly Point2[],
  measured: readonly (readonly Point2[])[],
  reach: number,
  tolerance: number,
): { max: number; back: number; outside: number } | undefined {
  if (measured.length === 0) return undefined;
  const near = drawn.map((p) => minOf(measured.map((m) => outlineDeviation([p], m, false))));
  const back = spanDeviation(measured.flat(), drawn, reach);
  return {
    max: Math.max(0, maxOf(near)),
    back,
    outside: near.filter((d) => d > tolerance).length / Math.max(1, near.length),
  };
}

/** The unsigned angle (radians) at the vertex of a 3-point angle dimension. */
function angleAt(item: DrawnDimension, d: ResolvedDrawing): number | undefined {
  if (item.refs.length !== 3) return undefined;
  const at = item.refs.map((r) => {
    const p = d.items.find((i) => i.id === r);
    return p?.kind === 'point' ? p.at : undefined;
  });
  const [a, v, b] = at;
  if (a === undefined || v === undefined || b === undefined) return undefined;
  const [ux, uy, wx, wy] = [a[0] - v[0], a[1] - v[1], b[0] - v[0], b[1] - v[1]];
  return Math.abs(atan2(ux * wy - uy * wx, ux * wx + uy * wy));
}

function dimensionSpan(
  d: DrawnDimension,
  span: { readonly from?: Point2; readonly to?: Point2 },
): number | undefined {
  if (span.from === undefined || span.to === undefined) return undefined;
  const dx = span.to[0] - span.from[0];
  const dy = span.to[1] - span.from[1];
  switch (d.measure) {
    case 'distance':
    case 'radius':
      return hypot2(dx, dy);
    case 'dx':
      return Math.abs(dx);
    case 'dy':
      return Math.abs(dy);
    case 'angle':
      return undefined;
  }
}

interface FindingBase {
  readonly drawing: string;
  readonly item: string;
  readonly view: string;
  readonly tolerance?: number;
}

function checkFeatureItem(
  item: DrawnLine,
  points: readonly Point2[],
  view: BaseView,
  base: FindingBase,
  featureLines: readonly FeatureLine[],
  reach: number,
  minCoverage: number | undefined,
): DrawingFinding | undefined {
  const line = featureLines.find((f) => f.name === item.link);
  if (line === undefined) return { check: 'feature', ...base };
  if (base.tolerance === undefined && minCoverage === undefined) return undefined;
  const frame: ViewFrame = drawingViewFrame(view).frame;
  const k = line.curve.knots;
  const t0 = k[line.curve.degree] as number;
  const t1 = k[k.length - line.curve.degree - 1] as number;
  const projected = Array.from({ length: 257 }, (_, i): Point2 => {
    const q = toView(frame, curvePoint(line.curve, t0 + ((t1 - t0) * i) / 256));
    return [q[0], q[1]];
  });
  // Compared over the span both share; `coverage` guards against a line that stops short
  // when explicitly requested, and `inset` declares a designed shortfall at each end.
  const r = compareLines(points, projected, { reach, inset: item.inset ?? 0 });
  const exceedsTol =
    base.tolerance !== undefined && (r.max > base.tolerance || r.back > base.tolerance);
  const missesCoverage = minCoverage !== undefined && r.coverage < minCoverage;
  if (exceedsTol || missesCoverage) {
    return { check: 'feature', ...base, ...r };
  }
  return undefined;
}

function checkSection(
  points: readonly Point2[],
  cut: Point2[][],
  base: FindingBase,
  reach: number,
): DrawingFinding | undefined {
  if (cut.length === 0) return { check: 'section', ...base };
  if (base.tolerance === undefined) return undefined;
  const r = compare(points, cut, reach, base.tolerance);
  if (r === undefined) return { check: 'section', ...base };
  if (r.max > base.tolerance || r.back > base.tolerance) return { check: 'section', ...base, ...r };
  return undefined;
}

function checkCurveItem(
  item: DrawnLine,
  resolved: ResolvedDrawing['curves'][number] | undefined,
  view: BaseView,
  base: FindingBase,
  cutAt: (view: BaseView) => Point2[][],
  rustMeshOf: () => RustEditMesh | undefined,
  featureLines: readonly FeatureLine[],
  reach: number,
  minCoverage: number | undefined,
  minIoU: number | undefined,
): DrawingFinding | undefined {
  const open = resolved?.points ?? [];
  // A closed piece is compared along its closing segment too.
  const points = resolved?.closed === true && open.length > 0 ? [...open, open[0] as Point2] : open;
  if (item.role === 'section' && 'section' in view) {
    return checkSection(points, cutAt(view), base, reach);
  }
  if (item.role === 'silhouette' && item.closed === true && ('ortho' in view || 'toward' in view)) {
    if (minIoU === undefined) return undefined;
    const cell = Math.min(0.01, Math.max(0.001, base.tolerance ?? 0.005));
    const rustMesh = rustMeshOf();
    if (rustMesh === undefined) return undefined;
    const targetView = 'ortho' in view ? view.ortho : drawingViewFrame(view).frame;
    const iou = rustSilhouetteIoU(rustMesh, targetView, [open], cell);
    if (iou.ok && iou.value.iou < minIoU) {
      return { check: 'silhouette', ...base, iou: iou.value.iou };
    }
    return undefined;
  }
  if (item.role === 'feature' && item.link !== undefined) {
    return checkFeatureItem(item, points, view, base, featureLines, reach, minCoverage);
  }
  return undefined;
}

/**
 * Check a session state against its resolved drawings. Every failed check is one finding;
 * a check whose subject is absent (a feature item linking no session feature line, a section
 * station the state does not cross) is a finding with no measures.
 * @internal
 */
export function checkDrawings(
  mesh: EditMesh,
  tolerance: number,
  drawings: readonly ResolvedDrawing[],
  featureLines: readonly FeatureLine[],
  options: DrawingCheckOptions = {},
): DrawingFinding[] {
  const reach = options.reach ?? 0.05;
  const minCoverage = options.coverage;
  const minIoU = options.minIoU;
  const out: DrawingFinding[] = [];
  let syncedStore: RustEditMeshStore | undefined;
  let syncFailed = false;
  const rustMeshOf = (): RustEditMesh | undefined => {
    if (syncedStore !== undefined) return syncedStore.rustMesh;
    if (syncFailed) return undefined;
    const synced = syncTsToRust(mesh);
    if (!synced.ok) {
      syncFailed = true;
      return undefined;
    }
    syncedStore = synced.value;
    return syncedStore.rustMesh;
  };
  try {
    for (const d of drawings) {
      const views = new Map(d.views.map((v) => [v.id, v]));
      const curves = new Map(d.curves.map((c) => [c.id, c]));
      const cuts = new Map<string, Point2[][]>();
      const cutAt = (view: BaseView): Point2[][] => {
        const cached = cuts.get(view.id);
        if (cached !== undefined) return cached;
        const base = rustMeshOf();
        const lines = base === undefined ? [] : rustCutSection(base, sectionFrame(view), tolerance);
        cuts.set(view.id, lines);
        return lines;
      };
      let query: SurfaceQuery | undefined;
      const surface = (): SurfaceQuery | undefined => {
        if (query === undefined) {
          const made = SurfaceQuery.of(mesh, mesh.faces());
          if (made.ok) query = made.value;
        }
        return query;
      };
      for (const item of d.items) {
        if ('explode' in (views.get(item.view) as DrawingView)) continue;
        const view = drawingBaseView(views.get(item.view) as DrawingView, d.views);
        const tol = item.tolerance;
        const base: FindingBase = {
          drawing: d.name,
          item: item.id,
          view: item.view,
          ...(tol === undefined ? {} : { tolerance: tol }),
        };
        if (item.kind === 'curve') {
          const finding = checkCurveItem(
            item,
            curves.get(item.id),
            view,
            base,
            cutAt,
            rustMeshOf,
            featureLines,
            reach,
            minCoverage,
            minIoU,
          );
          if (finding !== undefined) out.push(finding);
        } else if (item.kind === 'note' && item.role === 'material') {
          const found = materialUnder(item, d, view, mesh, surface());
          if (found === undefined || found !== item.text) {
            out.push({
              check: 'material',
              ...base,
              expected: item.text,
              ...(found === undefined ? {} : { found }),
            });
          }
        } else if (item.kind === 'dimension') {
          if (tol !== undefined) {
            const span = d.dimensions.find((x) => x.id === item.id) ?? {};
            const measured =
              item.measure === 'angle' ? angleAt(item, d) : dimensionSpan(item, span);
            if (measured !== undefined && Math.abs(measured - item.value) > tol) {
              out.push({ check: 'dimension', ...base, measured, value: item.value });
            }
          }
        }
      }
    }
  } finally {
    syncedStore?.dispose();
  }
  return out;
}
