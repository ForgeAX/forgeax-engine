import { err, ok, type Result } from '@forgeax/engine-types';
import { type ModelingError, modelingError } from './errors';
import type { Axis, Tuple3 } from './geom';
import { type EditMesh, NONE } from './mesh';

/** Non-fatal fact an operation reports alongside its result. */
export interface OpDiagnostic {
  readonly severity: 'info' | 'warn';
  readonly message: string;
  readonly detail?: Readonly<Record<string, unknown>>;
}

/** Number of faces an operation produced or moved, per role. */
export type RoleCounts = Record<string, number>;

/** One repair event: where it happened and how far the result departs from the input, in meters. */
export interface RepairSite {
  readonly at: Tuple3;
  readonly deviation: number;
}

interface RepairBase {
  /** One count per event. */
  readonly changed: number;
  /** One per event, by deviation descending then position; at most MAX_REPAIR_SITES. */
  readonly sites: readonly RepairSite[];
}

/** What a repair operation changed; `sites[0]` is its largest departure from the input. */
export type RepairReport =
  | (RepairBase & { readonly op: 'weld'; readonly collapsedFaces: number })
  | (RepairBase & { readonly op: 'resolveTJunctions' })
  | (RepairBase & { readonly op: 'weldEdgeSequence'; readonly inserted: number })
  | (RepairBase & {
      readonly op: 'fillHoles';
      readonly largestLoop: number;
      readonly nonplanar: number;
    })
  | (RepairBase & {
      readonly op: 'cleanup.slivers';
      readonly found: number;
      readonly kept: readonly Tuple3[];
      readonly keptCount: number;
    });

/** Receives the report of a repair operation that succeeded. */
export type RepairSink = (report: RepairReport) => void;

export interface Attribution {
  readonly label: number;
  readonly material: number;
  readonly tag: number;
}

export function requireFinite(name: string, value: number): Result<number, ModelingError> {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return err(
      modelingError('model-invalid-argument', `${name} is a finite number`, { [name]: value }),
    );
  }
  return ok(value);
}

export function requirePositive(name: string, value: number): Result<number, ModelingError> {
  const finite = requireFinite(name, value);
  if (!finite.ok) return finite;
  if (value <= 0) {
    return err(
      modelingError('model-invalid-argument', `${name} is greater than 0`, { [name]: value }),
    );
  }
  return ok(value);
}

export function requireSegments(
  name: string,
  value: number,
  minimum: number,
): Result<number, ModelingError> {
  if (!Number.isInteger(value) || value < minimum) {
    return err(
      modelingError('model-invalid-argument', `${name} is an integer >= ${minimum}`, {
        [name]: value,
      }),
    );
  }
  if (value > 0xffff_ffff) {
    return err(
      modelingError('model-invalid-argument', `${name} fits in an unsigned 32-bit count`, {
        [name]: value,
      }),
    );
  }
  return ok(value);
}

export function edgeFlagsBetween(mesh: EditMesh, a: number, b: number): number {
  const h = mesh.findHalf(a, b);
  return h === NONE ? 0 : (mesh.eFlags[h >> 1] as number);
}

export function setEdgeFlags(mesh: EditMesh, a: number, b: number, flags: number): void {
  const h = mesh.findHalf(a, b);
  if (h !== NONE) mesh.eFlags[h >> 1] = flags;
}

/** How selected faces group: one region, one per face, or one per edge-connected island. */
export const REGION_MODES = ['merged', 'perFace', 'perIsland'] as const;
export type RegionMode = (typeof REGION_MODES)[number];

/** Reject a region mode outside {@link REGION_MODES} (untyped callers reach here with any string). */
export function requireRegionMode(value: RegionMode): Result<RegionMode, ModelingError> {
  if (!(REGION_MODES as readonly unknown[]).includes(value)) {
    return err(
      modelingError(
        'model-invalid-argument',
        `region is one of ${REGION_MODES.map((m) => `'${m}'`).join(', ')}`,
        { region: value, allowed: REGION_MODES },
        `set region to ${REGION_MODES.join(', ')}: one group, one per face, or one per edge-connected island`,
      ),
    );
  }
  return ok(value);
}

/** Split selected faces into the groups a region operation treats independently. */
export function regionGroups(
  mesh: EditMesh,
  faces: readonly number[],
  mode: RegionMode,
): number[][] {
  if (mode === 'merged') return [[...faces]];
  if (mode === 'perFace') return faces.map((f) => [f]);
  const selected = new Set(faces);
  const seen = new Set<number>();
  const groups: number[][] = [];
  for (const seed of faces) {
    if (seen.has(seed)) continue;
    const group: number[] = [];
    const stack = [seed];
    seen.add(seed);
    while (stack.length > 0) {
      const f = stack.pop() as number;
      group.push(f);
      for (const h of mesh.faceHalves(f)) {
        const g = mesh.hFace[h ^ 1] as number;
        if (g !== NONE && selected.has(g) && !seen.has(g)) {
          seen.add(g);
          stack.push(g);
        }
      }
    }
    groups.push(group.sort((a, b) => a - b));
  }
  return groups;
}

/** Every edge has a face on both sides (and the mesh has faces). */
export function isClosed(mesh: EditMesh): boolean {
  const edges = mesh.edges();
  return edges.length > 0 && edges.every((e) => !mesh.isBoundaryEdge(e));
}

// ---- whole-mesh and attribute operations ------------------------------------------------

export function deleteFaces(
  mesh: EditMesh,
  faces: readonly number[],
): Result<RoleCounts, ModelingError> {
  const touched = new Set<number>();
  for (const f of faces) for (const v of mesh.faceVertices(f)) touched.add(v);
  for (const f of faces) mesh.removeFace(f);
  const used = new Set<number>();
  for (const f of mesh.faces()) for (const v of mesh.faceVertices(f)) used.add(v);
  for (const v of touched) if (!used.has(v)) mesh.removeVertex(v);
  return ok({ deleted: faces.length });
}

export type ProjectionMode = 'box' | 'planar' | 'cylinder';

export interface ProjectOptions {
  readonly mode: ProjectionMode;
  /** Plane normal for planar projection; cylinder axis (through the origin) for cylinder. */
  readonly axis?: Axis;
  /** World meters per UV unit. */
  readonly scale: number;
  readonly channel?: 'uv0' | 'uv1';
}

export function uvProjectionReport(
  count: number,
  flat: number,
  diagnostics: OpDiagnostic[],
): Result<RoleCounts, ModelingError> {
  if (flat > 0) {
    diagnostics.push({
      severity: 'warn',
      message: `${flat} face(s) received zero-area UVs; choose a projection axis that does not run along them`,
      detail: { faces: flat },
    });
  }
  return ok({ projected: count });
}
