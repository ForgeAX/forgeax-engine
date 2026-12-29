import { enableModelingKernelAutoInit } from '@forgeax/modeling-kernel/wasm/auto';

enableModelingKernelAutoInit();

import { err, ok } from '@forgeax/engine-types';
import { type ArrayOptions, computeArrayPlacements } from '../array';
import { maxOf } from '../arrays';
import { growOutline } from '../contour';
import { type Contour, type Drawing, resolveDrawing } from '../drawing';
import { modelingError } from '../errors';
import type { Tuple3 } from '../geom';
import { type LowpolyOptions, lowpolyOnRustStore } from '../lowpoly';
import type { EditMesh } from '../mesh';
import { INTERNAL_MODEL_KERNEL, Model } from '../model';
import { composeMatrices, rotateMatrix, scaleMatrix, translateMatrix } from '../model-attributes';
import {
  contourItem,
  type ExtrudeContourOptions,
  type OpReport,
  type ThreeViewOptions,
} from '../model-helpers';
import type { PipeNetworkOptions, StrandsOptions, SupportLoopOptions } from '../model-op-types';
import { resolveRustFaces, rustArrayFaces, rustArrayPeer } from '../model-rust';
import { rustExtrudePolygon } from '../model-rust-ext';
import { decodeOperandToRustStore } from '../model-rust-jobs';
import { rustPipeNetwork, rustStrands, rustSupportLoops } from '../model-rust-ops';
import type { Attribution } from '../ops';
import { type Domain, type EdgeSelector, type FaceSelector, Selector, sel } from '../selectors';
import { type PanelLineOptions, panelLineOnRustStore } from '../shell';
import { fromView, ORTHO_VIEWS } from '../views';

export type { ArrayOptions } from '../array';
export {
  type CaptureOptions,
  captureModels,
  MAX_CHECKPOINTS,
  MAX_STEP_BYTES,
} from '../capture';
export { type NearestPoint, type RayHit, TriangleBvh } from '../compute/bvh';
export { measureUv, type UvMeasurement } from '../compute/uv-ts';
export { compareLines, growOutline, outlineDeviation } from '../contour';
export { CREASE_INFINITE, CREASE_STEPS, edgeSharpness, flagSharpness } from '../crease';
export * from '../diagnostics';
export * from '../diff';
export {
  type BaseView,
  type Contour,
  type CurveSpec,
  type DetailView,
  DRAWING_ROLES,
  type Drawing,
  type DrawingCurve3Options,
  type DrawingItem,
  type DrawingRole,
  type DrawingSource,
  type DrawingView,
  type DrawnDimension,
  type DrawnLine,
  type DrawnNote,
  type DrawnPoint,
  type DrawnTable,
  drawingBaseView,
  drawingCurve3,
  drawingViewFrame,
  type ExplodeView,
  evenOddFill,
  FILL_WORK_LIMIT,
  fromPlane,
  planeFrame,
  type ResolvedCurve,
  type ResolvedDrawing,
  resolveCurveSpec,
  resolveDrawing,
  type Segment2,
  sectionSegments,
  TABLE_CELL_LIMIT,
} from '../drawing';
export {
  type DrawingCheck,
  type DrawingCheckOptions,
  type DrawingFinding,
  type MaskIoU,
  maskIoU,
  silhouetteIoU,
} from '../drawing-check';
export { decodeSnapshot, encodeSnapshot, FXEM_VERSION } from '../fxem';
export { meshVolume } from '../geom';
export {
  checkInvariants,
  debugValidate,
  type Generations,
  generationsOf,
  type InvariantCode,
  type InvariantViolation,
} from '../invariants';
export { type LodTopology, lodTopologyReport } from '../lod-topology';
export type {
  LowpolyIssueCode,
  LowpolyLost,
  LowpolyOptions,
  LowpolySlivers,
} from '../lowpoly';
export { type MassProperties, massProperties } from '../mass';
export {
  CORNER_CHANNEL_DIMENSIONS,
  EDGE_SEAM,
  EDGE_SHARP,
  EditMesh,
  FACE_EDGE_ROUND,
  FACE_FLOAT,
  FACE_MIRRORED,
  FACE_SURFACE_TRIM,
  NONE,
  PART_ROLES,
  partRole,
} from '../mesh';
export { meshQuality } from '../mesh-quality';
export type {
  ExtrudeContourOptions,
  ThreeViewOptions,
} from '../model-helpers';
export type {
  PipeBendOptions,
  PipeNetworkOptions,
  PipeWeldOptions,
  StrandsOptions,
  SupportLoopOptions,
} from '../model-op-types';
export { validateMesh } from '../model-validation';
export { type SweepOverlap, SweptVolume, sweepOverlap } from '../motion-space';
export * from '../regen';
export type { PanelLineOptions, PanelProfile } from '../shell';
export {
  type DesignedSeamPair,
  measureShutLines,
  type SeamPair,
  type ShutLineMeasurementReport,
  type ShutLineMeasurementRow,
  type ShutLineMeasureOptions,
  type ShutLineStats,
  type ShutLineUncovered,
  type UnmeasuredSeamReason,
} from '../shut-lines';
export { type ColoredTriangles, coloredMesh } from '../surface-analysis';
export * from '../synthesize';
export { TEXT_CHARACTERS, type TextOptions, textRegion, textStrokes } from '../text';
export {
  type ThinHoleOptions,
  type ThinHolePlan,
  type ThinHoleReport,
  type ThreadGeometry,
  thinHole,
  thinHoleCheck,
  threadRadii,
  threadReach,
  threadSweep,
} from '../threads';
export { uvOverlapPairs } from '../uv-overlap';
export {
  fromView,
  isOrthoView,
  lookFrame,
  ORTHO_VIEW_NAMES,
  ORTHO_VIEWS,
  type OrthoView,
  type PerspectiveView,
  toView,
  type ViewFrame,
} from '../views';
export { composeMatrices, rotateMatrix, scaleMatrix, translateMatrix };

/** Linear, circular, or path array of selected faces, a peer Model, or an FXEM snapshot. */
export function arrayGeometry(
  m: Model,
  target: FaceSelector | Model | Uint8Array,
  options: ArrayOptions & { readonly label?: string; readonly tag?: string },
): OpReport {
  const prefix = options.label ?? 'copy';
  if (target instanceof Model || target instanceof Uint8Array) {
    return m[INTERNAL_MODEL_KERNEL](
      (host, unwrappedPeer) =>
        host.runRust('array', options, options, (s, a) => {
          const peerModel = unwrappedPeer ?? (target instanceof Model ? target : undefined);
          if (peerModel !== undefined) {
            const copies = rustArrayPeer(
              s,
              a,
              peerModel === m ||
                (peerModel === unwrappedPeer && host.peerRustOperand(peerModel).rustStore === s),
              host.peerRustOperand(peerModel),
              options,
              prefix,
              host.tolerance,
            );
            const placed = computeArrayPlacements(options, host.tolerance);
            if (copies.ok && placed.ok) {
              const flat = placed.value;
              const copyCount = flat.length / 12;
              for (let c = 0; c < copyCount; c++) {
                const b = c * 12;
                host.adoptPeerSurfaces(peerModel, (p) => [
                  (flat[b] as number) * p[0] +
                    (flat[b + 1] as number) * p[1] +
                    (flat[b + 2] as number) * p[2] +
                    (flat[b + 9] as number),
                  (flat[b + 3] as number) * p[0] +
                    (flat[b + 4] as number) * p[1] +
                    (flat[b + 5] as number) * p[2] +
                    (flat[b + 10] as number),
                  (flat[b + 6] as number) * p[0] +
                    (flat[b + 7] as number) * p[1] +
                    (flat[b + 8] as number) * p[2] +
                    (flat[b + 11] as number),
                ]);
              }
            }
            return copies;
          }
          const decoded = decodeOperandToRustStore(target as Uint8Array);
          if (!decoded.ok) return decoded;
          try {
            return rustArrayPeer(
              s,
              a,
              false,
              { rustStore: decoded.value, poisoned: undefined },
              options,
              prefix,
              host.tolerance,
            );
          } finally {
            decoded.value.dispose();
          }
        }),
      target instanceof Model ? target : undefined,
    );
  }
  return m[INTERNAL_MODEL_KERNEL](
    (host) =>
      host.runRustSelected('array', target, options, (s, ids, _diagnostics, a) =>
        rustArrayFaces(s, ids, a, options, prefix, host.tolerance),
      ),
    target,
  );
}

/** Welded pipe network from a skeleton graph (`nodes`, `edges`, `radius`). */
export function buildPipeNetwork(m: Model, options: PipeNetworkOptions): OpReport {
  return m[INTERNAL_MODEL_KERNEL]((host) =>
    host.runRust('pipeNetwork', options, {}, (store, _attribution, diagnostics) =>
      rustPipeNetwork(
        store,
        options,
        host.tolerance,
        host.faceBudget,
        host.workBudget,
        diagnostics,
      ),
    ),
  );
}

/** Cut parallel holding loops beside selected edges. */
export function addSupportLoops(
  m: Model,
  edges: EdgeSelector,
  options: SupportLoopOptions,
): OpReport {
  return m[INTERNAL_MODEL_KERNEL](
    (host) =>
      host.runRustSelected('supportLoops', edges, options, (store, ids) =>
        rustSupportLoops(store, ids, options),
      ),
    edges,
  );
}

/** Cut a groove or seam channel along selected edges or a plane intersection. */
export function cutPanelLine(
  m: Model,
  path:
    | EdgeSelector
    | { readonly faces: FaceSelector; readonly point: Tuple3; readonly normal: Tuple3 },
  options: PanelLineOptions & {
    readonly label?: string;
    readonly tag?: string;
    readonly material?: string;
  },
): OpReport {
  const material = (attribution: Attribution) =>
    options.material === undefined ? undefined : attribution.material;
  if (path instanceof Selector) {
    return m[INTERNAL_MODEL_KERNEL](
      (host) =>
        host.runRustSelected('panelLine', path, options, (store, ids, diagnostics, attribution) =>
          panelLineOnRustStore(
            store,
            { kind: 'edges', edges: ids },
            options,
            attribution,
            material(attribution),
            host.tolerance,
            diagnostics,
          ),
        ),
      path,
    );
  }
  return m[INTERNAL_MODEL_KERNEL](
    (host) =>
      host.runRustSelected(
        'panelLine',
        path.faces,
        { point: path.point, normal: path.normal, ...options },
        (store, ids, diagnostics, attribution) =>
          panelLineOnRustStore(
            store,
            {
              kind: 'plane',
              faces: ids,
              plane: { point: path.point, normal: path.normal },
            },
            options,
            attribution,
            material(attribution),
            host.tolerance,
            diagnostics,
          ),
      ),
    path.faces,
  );
}

/** Grow hair-card / strand array from a face region along an authored path. */
export function growStrands(
  m: Model,
  faces: FaceSelector,
  options: StrandsOptions & { readonly label?: string },
): OpReport {
  return m[INTERNAL_MODEL_KERNEL](
    (host) =>
      host.runRustSelected('strands', faces, options, (store, ids, diagnostics, attribution) =>
        rustStrands(store, ids, options, attribution, host.tolerance, diagnostics),
      ),
    faces,
  );
}

/** Build a low-poly shell recipe from faces (default all). */
export function buildLowpoly(
  m: Model,
  faces: FaceSelector | undefined,
  options: LowpolyOptions,
): OpReport {
  if (faces === undefined) {
    return m[INTERNAL_MODEL_KERNEL]((host) =>
      host.runRust('lowpoly', options, {}, (store, _attribution, diagnostics) => {
        const scope = resolveRustFaces(store, undefined);
        if (!scope.ok) return scope;
        return lowpolyOnRustStore(
          store,
          scope.value,
          options,
          host.tolerance,
          host.workBudget,
          diagnostics,
        );
      }),
    );
  }
  return m[INTERNAL_MODEL_KERNEL](
    (host) =>
      host.runRustSelected('lowpoly', faces, options, (store, ids, diagnostics) =>
        lowpolyOnRustStore(store, ids, options, host.tolerance, host.workBudget, diagnostics),
      ),
    faces,
  );
}

/** Attach a design drawing to the session diagnostics for view overlays and dimension checks. */
export function attachDrawing(m: Model, d: Drawing): OpReport {
  return m[INTERNAL_MODEL_KERNEL]((host) =>
    host.runMeta('drawing', { name: d?.name }, {}, () => {
      const resolved = resolveDrawing(d);
      if (!resolved.ok) return resolved;
      host.drawings.push(resolved.value);
      return ok({});
    }),
  );
}

/** Extrude a closed curve item of a drawing along its ortho view axis. */
export function extrudeDrawingContour(
  m: Model,
  d: Drawing,
  id: string,
  options: ExtrudeContourOptions & {
    readonly label?: string;
    readonly tag?: string;
    readonly material?: string;
  },
): OpReport {
  return m[INTERNAL_MODEL_KERNEL]((host) =>
    host.runRust(
      'extrudeContour',
      { drawing: d?.name, item: id, ...options },
      options,
      (store, attribution) => {
        const contour = contourItem(d, id);
        if (!contour.ok) return contour;
        const [near, far] = options.depth ?? [];
        if (
          !Number.isFinite(near) ||
          !Number.isFinite(far) ||
          (far as number) <= (near as number)
        ) {
          return err(
            modelingError('model-invalid-argument', 'depth is [near, far] with near < far', {
              depth: options.depth,
            }),
          );
        }
        const grow = options.grow ?? 0;
        if (!Number.isFinite(grow) || grow < 0) {
          return err(
            modelingError('model-invalid-argument', 'grow is a finite length >= 0', { grow }),
          );
        }
        const points = grow === 0 ? contour.value.points : growOutline(contour.value.points, grow);
        const appended = rustExtrudePolygon(
          store,
          attribution,
          { points, depth: (far as number) - (near as number) },
          (u, v, w) => fromView(contour.value.view, [u, v], (near as number) + w),
        );
        if (appended.ok) host.contours.push(contour.value);
        return appended;
      },
    ),
  );
}

/** Intersect two or three ortho-view contours of a drawing into a 3D hull blockout. */
export function intersectThreeView(
  m: Model,
  d: Drawing,
  ids: readonly string[],
  options: ThreeViewOptions = {},
): OpReport {
  const resolved: Contour[] = [];
  const axes = new Set<number>();
  for (const id of ids) {
    const contour = contourItem(d, id);
    if (!contour.ok) {
      return m[INTERNAL_MODEL_KERNEL]((host) =>
        host.runMeta('threeView', { drawing: d?.name, items: ids }, options, () => contour),
      );
    }
    axes.add(ORTHO_VIEWS[contour.value.view].toward.findIndex((c) => c !== 0));
    resolved.push(contour.value);
  }
  if (resolved.length < 2 || resolved.length > 3 || axes.size !== resolved.length) {
    return m[INTERNAL_MODEL_KERNEL]((host) =>
      host.runMeta('threeView', { views: resolved.map((c) => c.view) }, options, () =>
        err(
          modelingError(
            'model-invalid-argument',
            'two or three contours on distinct view axes (front/back, right/left, top/bottom)',
            { views: resolved.map((c) => c.view) },
          ),
        ),
      ),
    );
  }
  const lo = [Infinity, Infinity, Infinity];
  const hi = [-Infinity, -Infinity, -Infinity];
  for (const contour of resolved) {
    const frame = ORTHO_VIEWS[contour.view];
    const [u0, v0, u1, v1] = contour.bounds;
    for (const [direction, a, b] of [
      [frame.right, u0, u1],
      [frame.up, v0, v1],
    ] as const) {
      const k = direction.findIndex((c) => c !== 0);
      const sign = direction[k] as number;
      lo[k] = Math.min(lo[k] as number, Math.min(a * sign, b * sign));
      hi[k] = Math.max(hi[k] as number, Math.max(a * sign, b * sign));
    }
  }
  const margin =
    options.margin ?? 0.02 * maxOf([0, 1, 2].map((k) => (hi[k] as number) - (lo[k] as number)));
  const clearance = options.clearance ?? 0.0005;
  let report: OpReport | undefined;
  for (const [i, contour] of resolved.entries()) {
    const toward = ORTHO_VIEWS[contour.view].toward;
    const k = toward.findIndex((c) => c !== 0);
    const sign = toward[k] as number;
    const [a, b] = [(lo[k] as number) * sign, (hi[k] as number) * sign];
    const tag = `view-${contour.view}`;
    report = extrudeDrawingContour(m, d, contour.id, {
      depth: [Math.min(a, b) - margin, Math.max(a, b) + margin],
      grow: i * clearance,
      tag,
      ...(options.material === undefined ? {} : { material: options.material }),
    });
    if (report.status !== 'ok') return report;
    if (i > 0) {
      report = m.boolean('intersection', sel.tag(tag), {
        ...(options.label === undefined ? {} : { label: options.label }),
      });
      if (report.status !== 'ok') return report;
    }
  }
  return report as OpReport;
}

export { EDGE_KIND, edgeKinds, exportMesh } from '../finish';
export function isSelector(value: unknown): value is Selector<Domain> {
  return value instanceof Selector;
}

export function customSelector<D extends Domain>(
  domain: D,
  description: string,
  evaluate: (mesh: EditMesh) => number[],
): Selector<D> {
  return new Selector(domain, description, evaluate);
}

export { measureSeamVisibility } from '../seam-visibility';
