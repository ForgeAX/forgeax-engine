import { err, ok, type Result } from '@forgeax/engine-types';
import {
  type RustDrawingErrorPayload,
  type RustEditMesh,
  type RustHlrLine,
  rustDrawingHlrMeshViewLines,
} from '@forgeax/modeling-kernel';
import type { DrawingRole, DrawnLine } from '../../drawing';
import { type ModelingError, type ModelingErrorCode, modelingError } from '../../errors';
import type { EditMesh } from '../../mesh';
import {
  kernelErrorToModelingError,
  type RustEditMeshStore,
  syncTsToRust,
} from '../../mesh-store-rust';
import type { Model } from '../../model';
import { isOrthoView, ORTHO_VIEWS, type OrthoView, type ViewFrame } from '../../views';

/** Work bound of one hidden-line pass: grid cells visited plus edge-triangle tests. */
export const HLR_WORK_LIMIT = 20_000_000;

/** Turning angle (degrees) from which an edge between two faces is a crease. */
export const HLR_CREASE_ANGLE = 30;

export interface ViewLinesOptions {
  /** Id of the view the items belong to; items are keyed `<id>/<kind>-<role>-<k>`. */
  readonly id: string;
  /** Turning angle in degrees between the two face normals from which an edge is a crease (default 30). */
  readonly creaseAngle?: number;
  /** Edges flagged sharp are creases whatever their angle (default true). */
  readonly sharp?: boolean;
  /** Bound on grid cells visited plus edge-triangle tests (default `HLR_WORK_LIMIT`). */
  readonly workLimit?: number;
}

const MAX_U32 = 0xffff_ffff;

function invalid(expected: string, detail: Record<string, unknown>): ModelingError {
  return modelingError('model-invalid-argument', expected, detail);
}

function checkOptions(options: ViewLinesOptions): ModelingError | undefined {
  if (typeof options.id !== 'string' || options.id.length === 0)
    return invalid('options.id is the non-empty id of the view', { id: options.id });
  const angle = options.creaseAngle;
  if (angle !== undefined && !(Number.isFinite(angle) && angle >= 0 && angle <= 180))
    return invalid('creaseAngle is a finite angle in [0, 180] degrees', { creaseAngle: angle });
  const limit = options.workLimit;
  if (limit !== undefined && !(Number.isInteger(limit) && limit > 0))
    return invalid('workLimit is a positive integer', { workLimit: limit });
  return undefined;
}

function frameOf(view: OrthoView | ViewFrame): ViewFrame | undefined {
  if (typeof view === 'string') return isOrthoView(view) ? ORTHO_VIEWS[view] : undefined;
  const ok3 = (v: unknown) =>
    Array.isArray(v) && v.length === 3 && v.every((x) => Number.isFinite(x));
  return view !== null && ok3(view.right) && ok3(view.up) && ok3(view.toward) ? view : undefined;
}

function drawingErrorToModelingError(error: RustDrawingErrorPayload): ModelingError {
  return modelingError(
    error.code as ModelingErrorCode,
    error.expected,
    error.detail,
    error.hint ?? undefined,
  );
}

function toDrawnLine(line: RustHlrLine): DrawnLine {
  return {
    id: line.id,
    view: line.view,
    role: line.role as DrawingRole,
    kind: 'curve',
    curve: { kind: 'polyline', points: line.points },
    closed: line.closed,
    basis: 'derived',
  };
}

/**
 * Contour, crease and boundary edges of the mesh in an orthographic view, split exactly into
 * visible and hidden runs and returned as `visible` / `hidden` polylines in view coordinates
 * (meters), ready to add to a drawing. Hidden-line removal: every edge is clipped against the
 * projection of every triangle that is not one of its own faces, and the part behind the triangle's
 * plane is hidden; the intervals are exact (no sampling) and the triangles are found through a
 * uniform grid. A contour is an edge between a face turned to the viewer and one turned away
 * (faces edge-on count as turned away), a crease an edge whose faces turn by at least
 * `creaseAngle` (or that is flagged sharp), a boundary an edge of one face. Edges seen end-on
 * have no length in the view and are left out. Hidden pieces that lie on a visible line are
 * dropped. `meshViewEdges` lacks this: it only drops back faces.
 */
function borrowRustMesh(
  subject: EditMesh | Model,
): Result<{ readonly mesh: RustEditMesh; readonly owned?: RustEditMeshStore }, ModelingError> {
  if ('_liveRustStore' in subject) {
    const live = subject._liveRustStore();
    if (live !== undefined) return ok({ mesh: live.rustMesh });
    const synced = syncTsToRust(subject.editMesh);
    return synced.ok ? ok({ mesh: synced.value.rustMesh, owned: synced.value }) : synced;
  }
  const synced = syncTsToRust(subject);
  return synced.ok ? ok({ mesh: synced.value.rustMesh, owned: synced.value }) : synced;
}

export function meshViewLines(
  mesh: EditMesh | Model,
  view: OrthoView | ViewFrame,
  options: ViewLinesOptions,
): Result<DrawnLine[], ModelingError> {
  const bad = checkOptions(options);
  if (bad !== undefined) return err(bad);
  const frame = frameOf(view);
  if (frame === undefined)
    return err(invalid('view is an ortho view name or a frame of three finite vectors', { view }));
  const borrowed = borrowRustMesh(mesh);
  if (!borrowed.ok) return borrowed;
  try {
    const res = rustDrawingHlrMeshViewLines(borrowed.value.mesh, frame, {
      id: options.id,
      ...(options.creaseAngle === undefined ? {} : { creaseAngle: options.creaseAngle }),
      ...(options.sharp === undefined ? {} : { sharp: options.sharp }),
      ...(options.workLimit === undefined
        ? {}
        : { workLimit: Math.min(options.workLimit, MAX_U32) }),
    });
    if (!res.ok) return err(kernelErrorToModelingError(res.error));
    if (!res.value.ok) return err(drawingErrorToModelingError(res.value.error));
    return ok(res.value.value.map(toDrawnLine));
  } finally {
    borrowed.value.owned?.dispose();
  }
}
