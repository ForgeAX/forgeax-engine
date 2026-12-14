import { err, ok, type Result } from '@forgeax/engine-types';
import {
  createRustTriangleBvh,
  type RustPanelLineFullReport,
  type RustShellDiagnostic,
  type RustTriangleBvh,
  type RustTriBvhBatchRay,
  rustExtPanelLineFull,
  rustExtShellFull,
  rustExtUnitOffsetsFull,
} from '@forgeax/modeling-kernel/poly';
import { pushAll } from './arrays';
import { emitBevelDiagnostics, fullOpErrorToModelingError } from './bevel';
import { atan2, hypot3 } from './dmath';
import { type ModelingError, modelingError } from './errors';
import {
  cross,
  dot,
  faceCentroid,
  faceNormal,
  length,
  normalize,
  scale,
  sub,
  type Tuple3,
  triangulateLoop,
} from './geom';
import { type EditMesh, NONE } from './mesh';
import {
  kernelErrorToModelingError,
  type RustEditMeshStore,
  syncTsToRust,
} from './mesh-store-rust';
import type { CutPlane, Falloff } from './model-op-types';
import { type Attribution, type OpDiagnostic, type RoleCounts, requirePositive } from './ops';
import type { FaceSelector } from './selectors';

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

/** Cross-section of a panel line: flat floor and walls, a V, or a rounded U. */
export type PanelProfile = 'square' | 'v' | 'u';

export interface PanelLineOptions {
  /** Width of the groove at the surface (meters). */
  readonly width: number;
  /** Depth of the groove below the surface (meters). */
  readonly depth: number;
  /** Cross-section (default `square`). */
  readonly profile?: PanelProfile;
}

/** Panel line target: an interior edge path, or the selected faces crossed by a plane. */
export type PanelTarget =
  | { readonly kind: 'edges'; readonly edges: readonly number[] }
  | { readonly kind: 'plane'; readonly faces: readonly number[]; readonly plane: CutPlane };

const VALID_PROFILES = new Set<string>(['square', 'v', 'u']);

function emitPanelDiagnostics(
  report: RustPanelLineFullReport,
  depth: number,
  diagnostics: OpDiagnostic[],
): void {
  if (report.bevel !== null) {
    emitBevelDiagnostics(report.bevel, diagnostics);
  }
  if (report.offDepthFaces > 0) {
    diagnostics.push({
      severity: 'warn',
      message: `${report.offDepthFaces} groove floor face(s) sank by other than depth ${depth}: the strip turns a corner or follows a curved surface`,
      detail: { faces: report.offDepthFaces, depth },
    });
  }
  if (report.bentEndFaces > 0) {
    diagnostics.push({
      severity: 'info',
      message: `${report.bentEndFaces} face(s) beyond the groove ends were split into triangles to stay planar`,
      detail: { faces: report.bentEndFaces },
    });
  }
  if (report.volumeChangeWarn !== null) {
    diagnostics.push({
      severity: 'warn',
      message: `the closed mesh volume changed by ${report.volumeChangeWarn}; a panel line removes material`,
      detail: { volumeChange: report.volumeChangeWarn },
    });
  }
}

/** Run full-contract panelLine directly on a `RustEditMeshStore`. */
export function panelLineOnRustStore(
  store: RustEditMeshStore,
  target: PanelTarget,
  options: PanelLineOptions,
  attribution: Attribution,
  material: number | undefined,
  tolerance: number,
  diagnostics: OpDiagnostic[],
): Result<RoleCounts, ModelingError> {
  const widthOk = requirePositive('width', options.width);
  if (!widthOk.ok) return widthOk;
  const depthOk = requirePositive('depth', options.depth);
  if (!depthOk.ok) return depthOk;
  const profile = options.profile ?? 'square';
  if (!VALID_PROFILES.has(profile)) {
    return err(
      modelingError('model-invalid-argument', "profile is 'square', 'v' or 'u'", { profile }),
    );
  }
  if (attribution.label !== 0) {
    store.internRole('bevel');
    store.internRole('corner');
    store.internRole('groove');
    store.internRole('lip');
  }
  const rustTarget =
    target.kind === 'edges'
      ? { kind: 'edges' as const, edges: target.edges }
      : {
          kind: 'plane' as const,
          faces: target.faces,
          point: target.plane.point,
          normal: target.plane.normal,
        };
  const res = rustExtPanelLineFull(store.rustMesh, rustTarget, {
    width: options.width,
    depth: options.depth,
    profile,
    ...(material === undefined ? {} : { material }),
    tolerance,
    label: attribution.label,
    tag: attribution.tag,
  });
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  if (!res.value.ok) return err(fullOpErrorToModelingError(res.value.error));
  emitPanelDiagnostics(res.value.report, options.depth, diagnostics);
  return ok({ ...res.value.report.counts });
}

/** How a wrapped vertex finds its surface point. */
export type ShrinkwrapMode = 'nearest' | 'project';

export interface ShrinkwrapOptions {
  /**
   * `nearest` (default): the surface point along the normal of the closest point;
   * `project`: the nearest hit along `direction`, both ways.
   */
  readonly mode?: ShrinkwrapMode;
  /** `project` only: a world direction, or `normal` (default), each vertex's own normal. */
  readonly direction?: Tuple3 | 'normal';
  /** Signed distance from the surface along its interpolated outward normal (default 0). */
  readonly offset?: number;
  /** Vertices farther from the surface (or with no hit) stay and are reported (default unlimited). */
  readonly maxDistance?: number;
  /** Soft blend: unselected vertices within the radius move by their falloff weight. */
  readonly falloff?: Falloff;
}

/** A surface point with its interpolated outward unit normal and the face it lies on. */
export interface SurfacePoint {
  readonly point: Tuple3;
  readonly normal: Tuple3;
  readonly distance: number;
  readonly face: number;
}

/** One ray query for `SurfaceQuery.occludedBatch`. */
export interface SurfaceOcclusionQuery {
  readonly point: Tuple3;
  readonly direction: Tuple3;
  readonly face: number;
}

/**
 * Closest-point and ray queries against faces of a mesh: the faces' export
 * triangulation in a Rust SAH `TriangleBvh`, with angle-weighted vertex normals
 * interpolated barycentrically, so offsets follow a faceted surface without steps
 * at its edges. Positions are copied: later edits of the mesh do not move the query surface.
 */
export class SurfaceQuery {
  private readonly bvh: RustTriangleBvh;
  private normals:
    | { readonly vertices: Float64Array; readonly triangles: readonly Tuple3[] }
    | undefined;

  private readonly positions: Float64Array;
  private readonly indices: Int32Array;
  /** Source face of every triangle. */
  private readonly faces: Int32Array;

  private constructor(
    positions: Float64Array,
    indices: Int32Array,
    faces: Int32Array,
    bvh: RustTriangleBvh,
  ) {
    this.positions = positions;
    this.indices = indices;
    this.faces = faces;
    this.bvh = bvh;
  }

  /** Release the underlying Rust BVH handle early (also freed on GC). */
  dispose(): void {
    this.bvh.dispose();
  }

  [Symbol.dispose](): void {
    this.dispose();
  }

  private surfaceNormals() {
    if (this.normals !== undefined) return this.normals;
    const { positions, indices } = this;
    const vertices = new Float64Array(positions.length);
    const triangles: Tuple3[] = [];
    const at = (i: number): Tuple3 => [
      positions[i * 3] as number,
      positions[i * 3 + 1] as number,
      positions[i * 3 + 2] as number,
    ];
    for (let t = 0; t < indices.length; t += 3) {
      const ids = [indices[t], indices[t + 1], indices[t + 2]] as [number, number, number];
      const [a, b, c] = ids.map(at) as [Tuple3, Tuple3, Tuple3];
      const n = normalize(cross(sub(b, a), sub(c, a)));
      triangles.push(n);
      for (let k = 0; k < 3; k++) {
        const here = at(ids[k] as number);
        const next = sub(at(ids[(k + 1) % 3] as number), here);
        const prev = sub(at(ids[(k + 2) % 3] as number), here);
        const angle = atan2(length(cross(next, prev)), dot(next, prev));
        for (let c = 0; c < 3; c++) {
          vertices[(ids[k] as number) * 3 + c] =
            (vertices[(ids[k] as number) * 3 + c] as number) + (n[c] as number) * angle;
        }
      }
    }
    this.normals = { vertices, triangles };
    return this.normals;
  }

  /** The surface of `faces`; `model-precondition` when none of them triangulates. */
  static of(mesh: EditMesh, faces: readonly number[]): Result<SurfaceQuery, ModelingError> {
    const index = new Map<number, number>();
    const positions: number[] = [];
    const indices: number[] = [];
    const owners: number[] = [];
    for (const f of faces) {
      const loop = mesh.faceVertices(f);
      const triangles = triangulateLoop(loop.map((v) => mesh.position(v)));
      if (triangles === undefined) continue;
      for (const k of triangles) {
        const v = loop[k] as number;
        let i = index.get(v);
        if (i === undefined) {
          i = index.size;
          index.set(v, i);
          pushAll(positions, mesh.position(v));
        }
        indices.push(i);
      }
      for (let t = 0; t < triangles.length; t += 3) owners.push(f);
    }
    if (indices.length === 0) {
      return err(
        modelingError('model-precondition', 'the target surface has at least one valid face', {
          faces: faces.length,
        }),
      );
    }
    const posArr = Float64Array.from(positions);
    const idxArr = Int32Array.from(indices);
    const faceArr = Int32Array.from(owners);
    const created = createRustTriangleBvh(posArr, idxArr);
    if (!created.ok) return err(kernelErrorToModelingError(created.error));
    const attached = created.value.setGroups(faceArr);
    if (!attached.ok) {
      created.value.dispose();
      return err(kernelErrorToModelingError(attached.error));
    }
    return ok(new SurfaceQuery(posArr, idxArr, faceArr, created.value));
  }

  private surfacePoint(triangle: number, u: number, v: number, distance: number): SurfacePoint {
    const normals = this.surfaceNormals();
    const ids = [0, 1, 2].map((k) => this.indices[triangle * 3 + k] as number);
    const weights = [1 - u - v, u, v];
    const point: Tuple3 = [0, 0, 0];
    let normal: Tuple3 = [0, 0, 0];
    for (let k = 0; k < 3; k++) {
      const i = ids[k] as number;
      const w = weights[k] as number;
      for (let c = 0; c < 3; c++) {
        point[c] = (point[c] as number) + (this.positions[i * 3 + c] as number) * w;
        normal[c] = (normal[c] as number) + (normals.vertices[i * 3 + c] as number) * w;
      }
    }
    normal = normalize(normal);
    if (length(normal) === 0) normal = normals.triangles[triangle] as Tuple3;
    return { point, normal, distance, face: this.faces[triangle] as number };
  }

  /** True when a ray from `p` along `direction` hits a face other than `face`. */
  occluded(p: Tuple3, direction: Tuple3, face: number): boolean {
    const hit = this.bvh.raycastExclude(p, direction, Infinity, face, -1, {
      anyHit: true,
      minT: 1e-12,
    });
    if (!hit.ok) throw kernelErrorToModelingError(hit.error);
    return hit.value !== undefined;
  }

  /** Vectorized occlusion check for many rays in a single Rust FFI call. */
  occludedBatch(queries: readonly SurfaceOcclusionQuery[]): boolean[] {
    if (queries.length === 0) return [];
    const rays: RustTriBvhBatchRay[] = new Array(queries.length);
    for (let i = 0; i < queries.length; i++) {
      const q = queries[i] as SurfaceOcclusionQuery;
      rays[i] = {
        origin: q.point,
        dir: q.direction,
        maxT: Infinity,
        excludeA: q.face,
        excludeB: -1,
      };
    }
    const res = this.bvh.raycastBatch(rays, { anyHit: true, minT: 1e-12 }, this.faces);
    if (!res.ok) throw kernelErrorToModelingError(res.error);
    return res.value.map((hit) => hit !== undefined);
  }

  /** Vectorized nearest surface point query for many points in a single Rust FFI call. */
  nearestBatch(points: readonly Tuple3[] | Float64Array): (SurfacePoint | undefined)[] {
    const res = this.bvh.surfaceNearestBatch(points);
    if (!res.ok) throw kernelErrorToModelingError(res.error);
    return res.value.map((hit) =>
      hit === undefined
        ? undefined
        : {
            point: hit.point,
            normal: hit.normal,
            distance: hit.distance,
            face: hit.group,
          },
    );
  }

  nearest(p: Tuple3): SurfacePoint | undefined {
    this.surfaceNormals();
    return this.nearestBatch([p])[0];
  }

  /**
   * The surface point under `p`: along the interpolated normal of its nearest point.
   * Points in the normal cone of a convex corner share that nearest point; following
   * the normal spreads them over the corner's faces instead of collapsing them.
   */
  below(p: Tuple3): SurfacePoint | undefined {
    const closest = this.nearest(p);
    if (closest === undefined) return undefined;
    const along = this.project(p, closest.normal, Infinity);
    return along === undefined || along.distance > closest.distance * 4 + 1e-9 ? closest : along;
  }

  /** The nearest hit along `direction` only. */
  cast(p: Tuple3, direction: Tuple3): SurfacePoint | undefined {
    const hit = this.bvh.raycast(p, direction, Infinity);
    if (!hit.ok) throw kernelErrorToModelingError(hit.error);
    return hit.value === undefined
      ? undefined
      : this.surfacePoint(hit.value.triIndex, hit.value.u, hit.value.v, hit.value.t);
  }

  /** The nearest hit along `+direction` or `-direction` within `maxDistance` (forward on ties). */
  project(p: Tuple3, direction: Tuple3, maxDistance: number): SurfacePoint | undefined {
    const forward = this.bvh.raycast(p, direction, maxDistance);
    if (!forward.ok) throw kernelErrorToModelingError(forward.error);
    const backward = this.bvh.raycast(p, scale(direction, -1), maxDistance);
    if (!backward.ok) throw kernelErrorToModelingError(backward.error);
    const hit =
      forward.value === undefined ||
      (backward.value !== undefined && backward.value.t < forward.value.t)
        ? backward.value
        : forward.value;
    if (hit === undefined) return undefined;
    return this.surfacePoint(hit.triIndex, hit.u, hit.v, hit.t);
  }
}

/** Stamping within `warn` of the direction is safe, up to 90 critical, beyond an undercut. */
export type DraftClass = 'safe' | 'critical' | 'undercut';

export interface DraftFace {
  readonly face: number;
  /** Degrees between the face normal and the direction. */
  readonly angle: number;
  readonly class: DraftClass;
}

export interface DraftOptions {
  /** Pull direction (normalized here). */
  readonly direction: Tuple3;
  /** Faces to check (default all). */
  readonly faces?: FaceSelector;
  /** Degrees from the direction where the critical band starts (default 85). */
  readonly warn?: number;
}

export interface DraftReport {
  readonly faces: readonly DraftFace[];
  readonly critical: readonly number[];
  readonly undercut: readonly number[];
  /**
   * Faces the direction sees (not undercut by angle) whose ray along it hits another checked
   * face: a hidden pocket the die cannot reach (the ray rule).
   */
  readonly shadowed: readonly number[];
}

/** Degrees of rounding a face along the direction may show and still count as critical. */
const ANGLE_TOLERANCE = 1e-5;

/** @internal Classify one face normal against a unit direction. */
export function draftFace(
  face: number,
  normal: Tuple3,
  direction: Tuple3,
  warn: number,
): DraftFace {
  const [a, b] = [normal, direction];
  const c = a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const s = hypot3(a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]);
  const angle = (atan2(s, c) * 180) / Math.PI;
  // Faces exactly along the direction (sides of a box) stay critical despite rounding.
  const cls = angle <= warn ? 'safe' : angle <= 90 + ANGLE_TOLERANCE ? 'critical' : 'undercut';
  return { face, angle, class: cls };
}

/** @internal Check `warn` and normalize `direction`. */
export function draftInputs(
  direction: Tuple3,
  warn: number,
): Result<{ direction: Tuple3; warn: number }, ModelingError> {
  const n = hypot3(...direction);
  if (!(n > 0) || !Number.isFinite(n) || !(warn > 0 && warn <= 90)) {
    return err(
      modelingError('model-invalid-argument', 'a non-zero direction and warn in (0, 90] degrees', {
        direction,
        warn,
      }),
    );
  }
  return ok({ direction: direction.map((x) => x / n) as Tuple3, warn });
}

/**
 * Draft against a pull direction: each face's angle to the direction and its
 * class, and the faces a ray along the direction finds hidden behind other faces.
 */
export function draft(
  source: { readonly editMesh: EditMesh; readonly poisoned?: ModelingError | undefined },
  options: DraftOptions,
): Result<DraftReport, ModelingError> {
  if (source.poisoned !== undefined) return err(source.poisoned);
  const inputs = draftInputs(options.direction, options.warn ?? 85);
  if (!inputs.ok) return inputs;
  const { direction, warn } = inputs.value;
  const mesh = source.editMesh;
  const ids = options.faces === undefined ? [...mesh.faces()] : options.faces.evaluate(mesh);
  const query = SurfaceQuery.of(mesh, ids);
  if (!query.ok) return query;
  try {
    const faces = ids.map((f) => draftFace(f, faceNormal(mesh, f), direction, warn));
    const lift = 1e-7;
    const candidates = faces.filter((d) => d.class !== 'undercut');
    const rays = candidates.map((d) => {
      const n = faceNormal(mesh, d.face);
      const c = faceCentroid(mesh, d.face);
      const point: Tuple3 = [c[0] + n[0] * lift, c[1] + n[1] * lift, c[2] + n[2] * lift];
      return { point, direction, face: d.face };
    });
    const occluded = query.value.occludedBatch(rays);
    const shadowed = candidates.filter((_, i) => occluded[i]).map((d) => d.face);
    return ok({
      faces,
      critical: faces.filter((d) => d.class === 'critical').map((d) => d.face),
      undercut: faces.filter((d) => d.class === 'undercut').map((d) => d.face),
      shadowed,
    });
  } finally {
    query.value.dispose();
  }
}

export interface ApplyDraftOptions {
  /** Draft angle in degrees, in (0, 45). */
  readonly angle: number;
  /** Pull direction (normalized here); drafted walls lean toward it. */
  readonly direction: Tuple3;
  /** Planar faces perpendicular to `direction` whose plane keeps its size. */
  readonly neutral: FaceSelector;
  readonly label?: string;
  readonly tag?: string;
}
