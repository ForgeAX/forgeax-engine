import { type RustBrepErrorPayload, rustBrepStructureError } from '@forgeax/modeling-kernel';
import type { ModelingError } from '../errors';
import { kernelErrorToModelingError } from '../mesh-store-rust';
import { brepKernelError } from './ops';
import { type BrepDetailCode, brepError, type Shape } from './types';

export interface BrepIssue {
  readonly code: BrepDetailCode;
  readonly message: string;
  readonly ids: Readonly<Record<string, number>>;
}

const SURFACE_KINDS: ReadonlySet<string> = new Set([
  'plane',
  'cylinder',
  'sphere',
  'cone',
  'torus',
  'nurbs',
]);
const CURVE_KINDS: ReadonlySet<string> = new Set(['line', 'circle', 'ellipse', 'nurbs']);
const PCURVE_KINDS: ReadonlySet<string> = new Set(['line', 'circle', 'nurbs']);
const LIST_FIELDS = [
  'vertices',
  'curves',
  'surfaces',
  'edges',
  'coedges',
  'loops',
  'faces',
  'shells',
] as const;

function isP3Shape(v: unknown): boolean {
  return Array.isArray(v) && v.length === 3 && v.every((x) => typeof x === 'number');
}

function isFrameShape(f: unknown): boolean {
  if (typeof f !== 'object' || f === null) return false;
  const r = f as Record<string, unknown>;
  return isP3Shape(r.o) && isP3Shape(r.x) && isP3Shape(r.y) && isP3Shape(r.z);
}

function isNurbsCurveShape(nc: unknown): boolean {
  if (typeof nc !== 'object' || nc === null) return false;
  const c = nc as Record<string, unknown>;
  return (
    typeof c.degree === 'number' &&
    Array.isArray(c.points) &&
    Array.isArray(c.knots) &&
    (c.weights === undefined || Array.isArray(c.weights))
  );
}

function isNurbsSurfaceShape(ns: unknown): boolean {
  if (typeof ns !== 'object' || ns === null) return false;
  const s = ns as Record<string, unknown>;
  return (
    typeof s.degreeU === 'number' &&
    typeof s.degreeV === 'number' &&
    Array.isArray(s.points) &&
    Array.isArray(s.knotsU) &&
    Array.isArray(s.knotsV) &&
    (s.weights === undefined || Array.isArray(s.weights))
  );
}

function precheckTables(shape: Record<string, unknown>): BrepIssue | undefined {
  for (const name of LIST_FIELDS) {
    if (!Array.isArray(shape[name])) {
      return { code: 'brep-bad-argument', message: `${name} is an array`, ids: {} };
    }
  }
  return undefined;
}

function precheckGeometry(shape: Shape): BrepIssue | undefined {
  for (let i = 0; i < shape.vertices.length; i++) {
    const v = shape.vertices[i] as unknown as Record<string, unknown> | undefined;
    if (typeof v?.tol !== 'number' || !(v.tol >= 0) || !isP3Shape(v.p)) {
      return { code: 'brep-bad-argument', message: 'vertex p and tol', ids: { vertex: i } };
    }
  }
  for (let i = 0; i < shape.edges.length; i++) {
    const e = shape.edges[i] as unknown as Record<string, unknown> | undefined;
    if (typeof e?.tol !== 'number' || !(e.tol >= 0)) {
      return { code: 'brep-bad-argument', message: 'edge tol', ids: { edge: i } };
    }
  }
  return precheckKinds(shape);
}

function precheckKinds(shape: Shape): BrepIssue | undefined {
  for (let i = 0; i < shape.surfaces.length; i++) {
    const s = shape.surfaces[i] as unknown as Record<string, unknown> | undefined;
    if (typeof s?.kind !== 'string' || !SURFACE_KINDS.has(s.kind)) {
      return { code: 'brep-bad-argument', message: 'a known surface kind', ids: { surface: i } };
    }
    if (s.kind === 'nurbs' ? !isNurbsSurfaceShape(s.surface) : !isFrameShape(s.frame)) {
      return { code: 'brep-bad-argument', message: 'a valid surface', ids: { surface: i } };
    }
  }
  for (let i = 0; i < shape.curves.length; i++) {
    const c = shape.curves[i] as unknown as Record<string, unknown> | undefined;
    if (typeof c?.kind !== 'string' || !CURVE_KINDS.has(c.kind)) {
      return { code: 'brep-bad-argument', message: 'a known curve kind', ids: { curve: i } };
    }
    if (c.kind === 'nurbs' && !isNurbsCurveShape(c.curve)) {
      return { code: 'brep-bad-argument', message: 'a valid NURBS curve', ids: { curve: i } };
    }
  }
  return precheckCoedgesAndFaces(shape);
}

function isInt(v: unknown): boolean {
  return typeof v === 'number' && Number.isInteger(v);
}

function isIntArray(v: unknown): boolean {
  return Array.isArray(v) && v.every((x) => isInt(x));
}

function precheckCoedgesAndFaces(shape: Shape): BrepIssue | undefined {
  for (let i = 0; i < shape.edges.length; i++) {
    const e = shape.edges[i] as unknown as Record<string, unknown> | undefined;
    if (!isInt(e?.curve) || !isInt(e?.v0) || !isInt(e?.v1)) {
      return { code: 'brep-bad-argument', message: 'integer edge indices', ids: { edge: i } };
    }
  }
  for (let i = 0; i < shape.coedges.length; i++) {
    const ce = shape.coedges[i] as unknown as Record<string, unknown> | undefined;
    const pc = ce?.pcurve as Record<string, unknown> | undefined;
    if (!isInt(ce?.edge)) {
      return { code: 'brep-bad-argument', message: 'integer coedge edge', ids: { coedge: i } };
    }
    if (typeof pc?.kind !== 'string' || !PCURVE_KINDS.has(pc.kind)) {
      return { code: 'brep-bad-argument', message: 'a known pcurve kind', ids: { coedge: i } };
    }
    if (pc.kind === 'nurbs' && !isNurbsCurveShape(pc.curve)) {
      return { code: 'brep-bad-argument', message: 'a valid NURBS pcurve', ids: { coedge: i } };
    }
  }
  return precheckLoopsFacesShells(shape);
}

function precheckLoopsFacesShells(shape: Shape): BrepIssue | undefined {
  for (let i = 0; i < shape.loops.length; i++) {
    const l = shape.loops[i] as unknown as Record<string, unknown> | undefined;
    if (!isIntArray(l?.coedges)) {
      return { code: 'brep-bad-argument', message: 'integer loop coedges', ids: { loop: i } };
    }
  }
  for (let i = 0; i < shape.faces.length; i++) {
    const f = shape.faces[i] as unknown as Record<string, unknown> | undefined;
    if (!isInt(f?.surface) || !isIntArray(f?.loops)) {
      return { code: 'brep-bad-argument', message: 'integer face indices', ids: { face: i } };
    }
    if (typeof f?.label !== 'string' || typeof f?.role !== 'string') {
      return { code: 'brep-bad-argument', message: 'string label and role', ids: { face: i } };
    }
  }
  for (let i = 0; i < shape.shells.length; i++) {
    const s = shape.shells[i] as unknown as Record<string, unknown> | undefined;
    if (!isIntArray(s?.faces)) {
      return { code: 'brep-bad-argument', message: 'integer shell faces', ids: { shell: i } };
    }
  }
  return undefined;
}

/** Fast JS-side guard ensuring `shape` is safely encodable to FXBR before crossing into Rust. */
export function precheckJsShape(shape: unknown): BrepIssue | undefined {
  if (typeof shape !== 'object' || shape === null) {
    return { code: 'brep-bad-argument', message: 'a well-formed Shape value', ids: {} };
  }
  try {
    const tableIssue = precheckTables(shape as Record<string, unknown>);
    if (tableIssue !== undefined) return tableIssue;
    return precheckGeometry(shape as Shape);
  } catch {
    return { code: 'brep-bad-argument', message: 'a well-formed Shape value', ids: {} };
  }
}

const validStructure = new WeakSet<Shape>();

function isImmutableShape(shape: Shape): boolean {
  return (
    Object.isFrozen(shape) &&
    Object.isFrozen(shape.vertices) &&
    Object.isFrozen(shape.curves) &&
    Object.isFrozen(shape.surfaces) &&
    Object.isFrozen(shape.edges) &&
    Object.isFrozen(shape.coedges) &&
    Object.isFrozen(shape.loops) &&
    Object.isFrozen(shape.faces) &&
    Object.isFrozen(shape.shells)
  );
}

/** Record an immutable Shape already validated by Rust so later `structureError` checks skip re-scanning. */
export function markValidStructure(shape: Shape): void {
  if (isImmutableShape(shape)) validStructure.add(shape);
}

function payloadToIssue(payload: RustBrepErrorPayload): BrepIssue {
  const detail = payload.detail ?? {};
  const code = (
    typeof detail.brep === 'string' ? detail.brep : 'brep-bad-argument'
  ) as BrepDetailCode;
  const ids: Record<string, number> = {};
  for (const [k, v] of Object.entries(detail)) {
    if (k !== 'brep' && typeof v === 'number') ids[k] = v;
  }
  return { code, message: payload.expected, ids };
}

/** Fields, indices and ownership: what every consumer indexes into without guarding; never throws. */
export function structureIssues(shape: Shape): BrepIssue[] {
  const guard = precheckJsShape(shape);
  if (guard !== undefined) return [guard];
  const res = rustBrepStructureError(shape);
  if (!res.ok) return [{ code: 'brep-bad-argument', message: res.error.reason, ids: {} }];
  return res.value.ok ? [] : [payloadToIssue(res.value.error)];
}

/** The first structural issue as a ModelingError, or `undefined` when the Shape is safe to index. */
export function structureError(shape: Shape): ModelingError | undefined {
  if (typeof shape === 'object' && shape !== null && validStructure.has(shape)) return undefined;
  const guard = precheckJsShape(shape);
  if (guard !== undefined) return brepError(guard.code, guard.message, guard.ids);
  const res = rustBrepStructureError(shape);
  if (!res.ok) return kernelErrorToModelingError(res.error);
  if (!res.value.ok) return brepKernelError(res.value.error);
  markValidStructure(shape);
  return undefined;
}
