import type { MaterialAsset, MeshAsset, Result } from '@forgeax/engine-types';
import type { ModelingError } from '../errors';
import type { Axis } from '../geom';

export type Vec2 = readonly [number, number];
export type Vec3 = readonly [number, number, number];

/**
 * Nine semantic direction selectors (Y-up, `+Z` front, default cone angle `15°` so 2-segment `22.5°` bevel strips stay excluded).
 * - `'top'` / `'bottom'` / `'left'` / `'right'` / `'front'` / `'back'`: face normals aligned with cardinal axis.
 * - `'sides'`: wall faces with `|n.y| <= sin(angleDeg)`.
 * - `'vertical'`: edges with `|dir.y| >= cos(angleDeg)` (for `bevel`), or vertical-normal faces on face ops.
 * - `'all'`: all faces (`bevel` filters to sharp/dihedral creases >= `25°` by default).
 */
export type FaceDir =
  | 'top'
  | 'bottom'
  | 'left'
  | 'right'
  | 'front'
  | 'back'
  | 'sides'
  | 'vertical'
  | 'all';

export type SolidNormalMode = 'weighted' | 'smooth' | 'flat';

export interface LoadModelingOptions {
  /**
   * `'core'` (default): loads lean `modeling_kernel_core.wasm` (~1.0 MB raw / ~422 KB gz) for composable `Solid` ops.
   * For legacy `model()` / NURBS / bake APIs, call `loadModelingFull()` from `@forgeax/engine/modeling/edit`.
   */
  readonly tier?: 'core';
}

/**
 * Native TRS+pivot placement options (eliminates manual 3x4 matrices).
 * Exact composition order: `T(at) · T(pivot) · Rz(rot[2]) · Ry(rot[1]) · Rx(rot[0]) · S(scale) · T(-pivot)`.
 */
export interface SolidPlacementOptions {
  /** Single world offset or batch offsets executed in one Rust `mk_solid_scatter` call. */
  readonly at?: Vec3 | readonly Vec3[];
  /** Euler XYZ rotation in degrees, applied after `scale` around `pivot`. */
  readonly rot?: Vec3;
  /** Local rotation/scale pivot (default `[0, 0, 0]`). */
  readonly pivot?: Vec3;
  readonly scale?: number | Vec3;
  readonly material?: string;
  readonly label?: string;
}

export interface SolidRadialOptions extends SolidPlacementOptions {
  readonly segments?: number;
  readonly heightSegments?: number;
  readonly openEnded?: boolean;
}

export interface SolidTorusOptions extends SolidPlacementOptions {
  readonly segments?: number;
  readonly tubeSegments?: number;
}

export interface SolidProfile2DOptions {
  readonly center?: Vec2;
  /** Corner fillet radius for `rect`. */
  readonly radius?: number;
  /** Segment count for `circle` or rounded `rect` corners. */
  readonly segments?: number;
  /** Interior hole loops for `poly`. */
  readonly holes?: readonly (readonly Vec2[])[];
}

export interface SolidPath3DOptions {
  readonly closed?: boolean;
  readonly smooth?: boolean;
  /** Samples per control span when `smooth` is true (never `samples`). */
  readonly segments?: number;
}

export interface SolidExtrudeOptions extends SolidPlacementOptions {
  readonly axis?: Axis | Vec3;
  readonly steps?: number;
  readonly bevel?: number;
  readonly bevelSegments?: number;
}

export interface SolidRevolveOptions extends SolidPlacementOptions {
  readonly axis?: Axis;
  readonly angleDeg?: number;
  readonly segments?: number;
  /** Default `false` for axis-touching `[0, y]` solid profiles; pass `true` strictly for `r > 0` ring profiles. */
  readonly closed?: boolean;
}

export interface SolidSweepOptions extends SolidPlacementOptions {
  readonly capped?: boolean;
  readonly sharpAngleDeg?: number;
  /** `[start, end]` linear profile scale along arc length (default `[1, 1]`; distinct from placement `scale`). */
  readonly profileScale?: readonly [number, number];
  /** Total section twist in degrees along arc length (default `0`; closed sweeps require a multiple of `360`). */
  readonly twistDeg?: number;
}

export interface SolidLoftOptions extends SolidPlacementOptions {
  readonly closed?: boolean;
  readonly capped?: boolean;
  /** Total span along `+Z` when lofting 2D `Profile2D` rings (ignored for explicit 3D `Vec3[]` rings). */
  readonly height?: number;
}

export interface SolidCsgOptions {
  readonly material?: string;
  readonly label?: string;
  readonly tolerance?: number;
}

export interface SolidSmoothAddOptions extends SolidCsgOptions {
  /** SDF smooth-union blend radius in meters (>= 0). */
  readonly radius: number;
  /** Explicit voxel spacing in meters (> 0). */
  readonly voxelSize: number;
  /** Narrow band half-width in voxels (default `2`). */
  readonly band?: number;
}

export type SolidArraySpec =
  | { readonly kind: 'linear'; readonly count: number; readonly step: Vec3 }
  | {
      readonly kind: 'radial';
      readonly count: number;
      readonly axis: Axis;
      readonly center?: Vec3;
      readonly angleDeg?: number;
    }
  | {
      readonly kind: 'points';
      readonly at: readonly Vec3[];
      readonly rot?: Vec3;
      readonly scale?: number | Vec3;
    };

export interface SolidBevelOptions {
  readonly width: number;
  readonly segments?: number;
  /** Semantic direction cone angle (default `15°`). */
  readonly angleDeg?: number;
  /** Sharp-edge dihedral threshold (default `25°`). */
  readonly dihedralDeg?: number;
  readonly tolerance?: number;
  readonly label?: string;
}

export interface SolidInsetOptions {
  readonly thickness: number;
  /** Optional immediate extrude depth (`+` outward, `-` recess) executed inside the same Rust call. */
  readonly depth?: number;
  readonly region?: 'merged' | 'perFace' | 'perIsland';
  readonly material?: string;
  readonly angleDeg?: number;
  readonly label?: string;
}

export interface SolidExtrudeFaceOptions {
  readonly region?: 'merged' | 'perFace' | 'perIsland';
  readonly material?: string;
  readonly angleDeg?: number;
  readonly label?: string;
}

export interface SolidShellOptions {
  readonly thickness: number;
  readonly open?: FaceDir | readonly FaceDir[];
  readonly direction?: 'in' | 'out' | 'both';
  readonly clamp?: boolean;
  readonly angleDeg?: number;
  readonly tolerance?: number;
  readonly label?: string;
}

export interface SolidRemeshOptions {
  readonly targetEdgeLength: number;
  readonly iterations?: number;
}

export interface SolidSimplifyOptions {
  readonly targetTriangles?: number;
  readonly maxError?: number;
}

export interface SolidUnwrapUvOptions {
  /** `'auto'` (default), `'lscm'`, or `'box'`. */
  readonly mode?: 'box' | 'auto' | 'lscm';
  /** Default `'sharp'` on closed solids (avoids manual seam tagging). */
  readonly seams?: 'sharp' | 'marked';
  /** Uniform positive UV scale for `'box'` mode (default `1`). */
  readonly scale?: number;
  /** Seam / chart angle threshold in degrees (default `45`). */
  readonly angleDeg?: number;
  readonly resolution?: number;
  readonly paddingPx?: number;
}

export interface SolidMeshExportOptions {
  readonly key: string;
  readonly normals?: SolidNormalMode;
  readonly sharpAngleDeg?: number;
  /** Default `'interleaved'` (single-authority vertex buffer; eliminates dual-buffer UV desync). */
  readonly storage?: 'interleaved' | 'separate';
}

export interface SolidFinishOptions extends SolidMeshExportOptions {
  readonly materials?: Readonly<Record<string, MaterialAsset | string>>;
}

/** Plain immutable 2D sketch contour value (zero Rust arena allocation). */
export interface Profile2D {
  readonly kind: 'profile2d';
  readonly points: readonly Vec2[];
  readonly holes?: readonly (readonly Vec2[])[];
  readonly error: ModelingError | undefined;
}

/** Plain immutable 3D path polyline value (zero Rust arena allocation). */
export interface Path3D {
  readonly kind: 'path3d';
  readonly points: readonly Vec3[];
  readonly closed: boolean;
  readonly error: ModelingError | undefined;
}

export interface SolidAabb {
  readonly min: Vec3;
  readonly max: Vec3;
  readonly size: Vec3;
  readonly center: Vec3;
}

export interface SolidInspection {
  readonly vertices: number;
  readonly edges: number;
  readonly faces: number;
  readonly triangles: number;
  readonly materials: readonly string[];
  readonly watertight: boolean;
  readonly manifold: boolean;
  readonly degenerateCount: number;
  readonly eulerChar: number;
  readonly volume: number;
  readonly centroid: Vec3;
  readonly bounds: SolidAabb;
}

export interface SolidWatertightCheck {
  readonly watertight: boolean;
  readonly manifold: boolean;
  readonly degenerateCount: number;
  readonly volume: number;
}

export interface SolidGroundedCheck {
  readonly grounded: boolean;
  readonly targetY: number;
  readonly minY: number;
  /** `minY - targetY` (meters): `> 0` floating, `< 0` sunk below `targetY`. */
  readonly gap: number;
}

export interface SolidClearanceCheck {
  readonly distance: number;
  readonly penetrating: boolean;
  readonly pointA: Vec3;
  readonly pointB: Vec3;
}

export interface SolidAlmostTouchCheck {
  readonly almostTouching: boolean;
  readonly distance: number;
  readonly range: readonly [number, number];
}

/**
 * Immutable value-semantic handle to a mesh resident in Rust linear memory.
 * Operations never throw mid-chain: the first failure poisons the derived `Solid`
 * while leaving prior handles intact, and surfaces as `Result` at export or query calls.
 */
export interface Solid {
  readonly error: ModelingError | undefined;
  readonly disposed: boolean;

  add(other: Solid | readonly Solid[], opts?: SolidCsgOptions): Solid;
  cut(other: Solid | readonly Solid[], opts?: SolidCsgOptions): Solid;
  intersect(other: Solid | readonly Solid[], opts?: SolidCsgOptions): Solid;
  smoothAdd(other: Solid | readonly Solid[], opts: SolidSmoothAddOptions): Solid;

  translate(offset: Vec3): Solid;
  rotate(eulerDeg: Vec3, pivot?: Vec3): Solid;
  scale(factor: number | Vec3, pivot?: Vec3): Solid;
  mirror(axis: Axis, opts?: { readonly weldDistance?: number }): Solid;
  array(spec: SolidArraySpec): Solid;

  material(slot: string, where?: FaceDir, angleDeg?: number): Solid;
  bevel(where: FaceDir, opts: SolidBevelOptions): Solid;
  inset(where: FaceDir, opts: SolidInsetOptions): Solid;
  extrude(where: FaceDir, distance: number, opts?: SolidExtrudeFaceOptions): Solid;
  shell(opts: SolidShellOptions): Solid;
  remesh(opts: SolidRemeshOptions): Solid;
  simplify(opts: SolidSimplifyOptions): Solid;
  unwrapUvs(opts?: SolidUnwrapUvOptions): Solid;

  toMeshAsset(opts: SolidMeshExportOptions): Result<MeshAsset, ModelingError>;
  finish(
    opts: SolidFinishOptions,
  ): Result<Readonly<Record<string, MeshAsset | MaterialAsset>>, ModelingError>;

  dispose(): void;
}

/** Stateless composable modeling context provided by `modelingScope((m) => ...)`. */
export interface Modeling {
  // 2D sketch & path constructors -> 3D builders
  rect(width: number, height: number, opts?: Omit<SolidProfile2DOptions, 'holes'>): Profile2D;
  circle(radius: number, opts?: Pick<SolidProfile2DOptions, 'center' | 'segments'>): Profile2D;
  poly(points: readonly Vec2[], opts?: Pick<SolidProfile2DOptions, 'holes'>): Profile2D;
  path(points: readonly Vec3[], opts?: SolidPath3DOptions): Path3D;
  extrude(profile: Profile2D, depth: number, opts?: SolidExtrudeOptions): Solid;
  revolve(profile: Profile2D, opts?: SolidRevolveOptions): Solid;
  sweep(profile: Profile2D, along: Path3D, opts?: SolidSweepOptions): Solid;
  loft(profiles: readonly (Profile2D | readonly Vec3[])[], opts?: SolidLoftOptions): Solid;

  // 3D primitives (`at: Vec3[]` executes one Rust `mk_solid_scatter` batch call)
  box(size: number | Vec3, opts?: SolidPlacementOptions): Solid;
  cylinder(
    radius: number | readonly [number, number],
    height: number,
    opts?: SolidRadialOptions,
  ): Solid;
  sphere(radius: number, opts?: SolidRadialOptions): Solid;
  cone(radius: number, height: number, opts?: SolidRadialOptions): Solid;
  torus(majorRadius: number, minorRadius: number, opts?: SolidTorusOptions): Solid;
  capsule(radius: number, height: number, opts?: SolidRadialOptions): Solid;

  // Fast zero-boolean multi-part assembly (preserves material slots)
  join(parts: readonly Solid[]): Solid;

  // Spatial self-checks (Rust BVH/topology, deterministic tolerances)
  inspect(solid: Solid): Result<SolidInspection, ModelingError>;
  bounds(solid: Solid): Result<SolidAabb, ModelingError>;
  watertight(solid: Solid): Result<SolidWatertightCheck, ModelingError>;
  grounded(solid: Solid, targetY?: number, tol?: number): Result<SolidGroundedCheck, ModelingError>;
  clearance(a: Solid, b: Solid): Result<SolidClearanceCheck, ModelingError>;
  almostTouch(
    a: Solid,
    b: Solid,
    gapRange?: readonly [number, number],
  ): Result<SolidAlmostTouchCheck, ModelingError>;

  dispose(): void;
}
