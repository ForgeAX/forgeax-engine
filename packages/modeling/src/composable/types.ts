import type { PackageId } from '@forgeax/engine-pack/guid';
import type { MaterialAsset, MeshAsset, Result } from '@forgeax/engine-types';
import type { CatmullRomParametrization } from '../curve';
import type { ModelingError } from '../errors';
import type { Axis } from '../geom';
import type { UvScaleUnit } from '../uv';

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

export type SolidNormalMode = 'weighted' | 'smooth' | 'flat' | 'autoSmooth';

export interface LoadModelingOptions {
  /**
   * `'full'` (default): loads the unified `modeling_kernel.wasm` carrier shared across
   * composable `Solid` ops, legacy `model()`, NURBS, quad, and bake.
   */
  readonly tier?: 'full';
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

export interface SolidBoxOptions extends SolidPlacementOptions {
  /** Uniform segment count or per-axis `[sx, sy, sz]` counts (each integer >= 1). */
  readonly segments?: number | Vec3;
}

export interface SolidRadialOptions extends SolidPlacementOptions {
  readonly segments?: number;
  readonly heightSegments?: number;
  readonly openEnded?: boolean;
}

export interface SolidPlaneOptions extends SolidPlacementOptions {
  readonly widthSegments?: number;
  readonly heightSegments?: number;
}

export interface SolidTorusOptions extends SolidPlacementOptions {
  /** Segments around the major ring path (preferred canonical name, default `24`). */
  readonly ringSegments?: number;
  /** Segments around the minor tube cross-section (preferred canonical name, default `16`). */
  readonly sectionSegments?: number;
  /** Legacy alias for `sectionSegments` (minor tube cross-section; conflicts with `sectionSegments`). */
  readonly segments?: number;
  /** Legacy alias for `ringSegments` (major ring path; conflicts with `ringSegments`). */
  readonly tubeSegments?: number;
  /** Swept major ring angle in degrees within `(0, 360]` (default `360`). */
  readonly angleDeg?: number;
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

export interface SolidPolyOptions extends Pick<SolidProfile2DOptions, 'holes'> {
  /**
   * Default `true` (closed cross-section requiring >= 3 points, non-zero area, no self-intersection).
   * Set `false` strictly for open 2D generator polylines (>= 2 points) passed to `revolve()`.
   */
  readonly closed?: boolean;
}
export interface SolidPath3DOptions {
  readonly closed?: boolean;
  readonly smooth?: boolean;
  /** Samples per control span when `smooth` is true (never `samples`). */
  readonly segments?: number;
  /** Explicit Catmull-Rom knot parametrization (default `'centripetal'`). */
  readonly parametrization?: CatmullRomParametrization;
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
  /** Optional end profile for two-section morphing along the path. */
  readonly endProfile?: Profile2D;
  /** Optional multi-profile sequence morphed along arc length (overrides `endProfile`). */
  readonly profiles?: readonly Profile2D[];
  /** Optional guide rail steering local `+X` at each station. */
  readonly rail?: Path3D;
  /** Frame transport strategy (`'rmf'` default or `'up'`). */
  readonly frameMode?: 'rmf' | 'up';
  /** Reference up vector when `frameMode === 'up'` (default `[0, 1, 0]`). */
  readonly up?: Vec3;
  /** Normalize `u`/`v` coordinates to `[0, 1]` before scaling. */
  readonly normalizedUv?: boolean;
  /** Run exact triangle overlap check during sweep. */
  readonly checkOverlap?: boolean;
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
  /** Optional target material slot for generated bevel faces (required when incident faces use mixed slots). */
  readonly material?: string;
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

export type SolidPanelLineTarget =
  | FaceDir
  | { readonly point: Vec3; readonly normal: Vec3; readonly where?: FaceDir };

export interface SolidPanelLineOptions {
  readonly width: number;
  readonly depth: number;
  /** Groove cross-section (default `'square'`). */
  readonly profile?: 'square' | 'v' | 'u';
  /** Reject unsafe groove depths instead of clamping (default `false`, reports clamp diagnostics). */
  readonly strict?: boolean;
  readonly material?: string;
  readonly angleDeg?: number;
  readonly tolerance?: number;
  readonly label?: string;
}

export interface SolidPlaneCutOptions {
  /** Retained side of the slicing plane (default `'both'`). */
  readonly keep?: 'both' | 'positive' | 'negative';
  readonly cap?: boolean;
  readonly material?: string;
  readonly tolerance?: number;
  readonly label?: string;
}

export interface SolidBendOptions {
  readonly axis: Axis;
  readonly toward: 'x' | 'y' | 'z' | '+x' | '-x' | '+y' | '-y' | '+z' | '-z';
  readonly angleDeg: number;
  readonly range?: readonly [number, number];
  readonly origin?: Vec3;
  readonly tolerance?: number;
}

export interface SolidTwistOptions {
  readonly axis: Axis;
  readonly angleDeg: number;
  readonly range?: readonly [number, number];
  readonly origin?: Vec3;
  readonly tolerance?: number;
}

export interface SolidTaperOptions {
  readonly axis: Axis;
  readonly factor: number;
  readonly axes?: readonly ('x' | 'y' | 'z')[];
  readonly range?: readonly [number, number];
  readonly origin?: Vec3;
  readonly tolerance?: number;
}

export interface SolidSpherizeOptions {
  readonly factor: number;
  readonly center?: Vec3;
  readonly radii?: Vec3;
  readonly tolerance?: number;
}

export interface SolidSmoothOptions {
  /** `'taubin'` (default, volume-preserving) or `'implicit'` (fairing solver). */
  readonly mode?: 'taubin' | 'implicit';
  readonly iterations?: number;
  readonly lambda?: number;
  readonly mu?: number;
  readonly pinBoundary?: boolean;
  readonly pinSharp?: boolean;
  readonly preserveVolume?: boolean;
  readonly solverTol?: number;
  readonly solverMaxIter?: number;
  readonly tolerance?: number;
}

export interface SolidSubdivideOptions {
  readonly levels?: number;
  readonly scheme?: 'catmullClark' | 'simple';
  readonly boundary?: 'edgeOnly' | 'edgeAndCorner';
  readonly creaseSharpness?: number;
  readonly tolerance?: number;
}

export interface SolidSnapToLimitOptions {
  readonly boundary?: 'edgeOnly' | 'edgeAndCorner';
  readonly creaseSharpness?: number;
}

export interface SolidBoxUvOptions {
  /** Tile scale (scalar or `[u, v]`). Unit defaults to canonical `'metersPerUv'`. */
  readonly scale?: number | readonly [number, number];
  readonly unit?: UvScaleUnit;
  readonly offset?: readonly [number, number];
  readonly alignAxis?: 'none' | 'longest' | 'x' | 'y' | 'z';
  readonly origin?: 'origin' | 'aabbMin' | Vec3;
  readonly channel?: number;
}

export interface SolidPackUvOptions {
  readonly channel?: number;
  readonly resolution?: number;
  readonly padding?: number;
  readonly method?: 'skyline' | 'raster';
  readonly stack?: 'none' | 'congruent' | 'mirrored';
  readonly orient?: 'minimal' | 'straight' | 'worldUp';
  readonly rotate?: boolean;
  readonly normalize?: boolean;
  readonly snap?: boolean;
}

export interface SolidLightmapUvOptions {
  readonly resolution?: number;
  readonly padding?: number | { readonly mips: number };
  readonly method?: 'skyline' | 'raster';
  readonly allowRotate?: boolean;
  readonly snap?: boolean;
}

export interface SolidStraightenUvOptions {
  readonly channel?: number;
  readonly maxAngleDeg?: number;
  readonly maxStretch?: number;
}

export interface SolidUnwrapUvOptions {
  /** `'auto'` (default), `'lscm'`, or `'box'`. */
  readonly mode?: 'box' | 'auto' | 'lscm';
  /** Explicit Rust pipeline strategy (zero silent fallback to `auto_uv`). */
  readonly strategy?: 'planarFast' | 'conformal' | 'autoChart';
  readonly method?: 'lscm' | 'expmap' | 'rectify';
  readonly pins?: 'boundary' | 'extent';
  /** Default `'sharp'` on closed solids; `'marked'` requires `markSeams()` + explicit `strategy`. */
  readonly seams?: 'sharp' | 'marked';
  /**
   * Uniform positive box UV scale in canonical meters-per-UV (default `1`), matching
   * `boxUvs({ scale, unit: 'metersPerUv' })` and `m.uv.project({ mode: 'box', scale })`.
   */
  readonly scale?: number;
  /** Seam / chart angle threshold in degrees (default `45`). */
  readonly angleDeg?: number;
  readonly resolution?: number;
  readonly paddingPx?: number;
  readonly channel?: number;
  readonly maxCharts?: number;
  readonly maxDistortion?: number;
  readonly respectSharp?: boolean;
  readonly allowRotate?: boolean;
  readonly refineSlim?: boolean;
  readonly requireSlimAccept?: boolean;
  readonly tolerance?: number;
  readonly maxIterations?: number;
}

export interface SolidMeshExportOptions {
  readonly key: string;
  readonly normals?: SolidNormalMode;
  /**
   * Optional explicit dihedral sharp-angle threshold in degrees `[0, 180]`.
   * Required for `'autoSmooth'`; optional explicit cutoff for `'smooth'` or `'weighted'`.
   * When omitted, `'smooth'` and `'weighted'` apply no implicit dihedral cutoff.
   */
  readonly sharpAngleDeg?: number;
  /**
   * Optional bevel-borrow threshold in degrees `[0, 180]` for `'weighted'` normals
   * (uses `BEVEL_AREA_RATIO = 0.2` in the authoritative exporter).
   */
  readonly bevelBorrowDeg?: number;
  /**
   * `'seams'`: keep interior edges smooth across continuous `uv0` even when hardened by
   * shading or sharp flags (invalid with `'flat'`).
   */
  readonly split?: 'seams';
  /** Default `'interleaved'` (single-authority vertex buffer; eliminates dual-buffer UV desync). */
  readonly storage?: 'interleaved' | 'separate';
}

export type SolidFinishOptions =
  | (SolidMeshExportOptions & {
      readonly packageId?: PackageId;
      readonly materials?: undefined;
    })
  | (SolidMeshExportOptions & {
      readonly packageId: PackageId;
      readonly materials: Readonly<Record<string, MaterialAsset | string>>;
    });

/** Plain immutable 2D sketch contour value (zero Rust arena allocation). */
export interface Profile2D {
  readonly kind: 'profile2d';
  readonly points: readonly Vec2[];
  readonly holes?: readonly (readonly Vec2[])[];
  /** `false` for open 2D meridian generators accepted only by `revolve()`. */
  readonly closed?: boolean;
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

export type SolidVolumeUnavailableReason =
  | 'open-shell'
  | 'non-manifold'
  | 'degenerate-faces'
  | 'non-positive-volume'
  | 'non-finite-volume';

export type SolidSpatialRelation = 'disjoint' | 'touching' | 'penetrating' | 'contained';

export interface SolidInspection {
  readonly vertices: number;
  readonly edges: number;
  readonly faces: number;
  readonly triangles: number;
  readonly materials: readonly string[];
  /** Closed topological shell (zero boundary edges, zero non-manifold edges, >= 1 face). */
  readonly watertight: boolean;
  /** Zero non-manifold edges, zero non-manifold pinch vertices, and zero degenerate faces. */
  readonly manifold: boolean;
  /** True iff `watertight && manifold && degenerateCount === 0` and signed volume is finite and > 0. */
  readonly validSolid: boolean;
  readonly degenerateCount: number;
  readonly eulerChar: number;
  /** Positive signed volume when available, otherwise `NaN` (check `volumeUnavailableReason`). */
  readonly volume: number;
  readonly volumeUnavailableReason?: SolidVolumeUnavailableReason;
  /** Area-weighted surface face-vertex average (NOT volumetric center of mass). */
  readonly areaCentroid: Vec3;
  readonly bounds: SolidAabb;
}

export interface SolidWatertightCheck {
  readonly watertight: boolean;
  readonly manifold: boolean;
  readonly validSolid: boolean;
  readonly degenerateCount: number;
  readonly volume: number;
  readonly volumeUnavailableReason?: SolidVolumeUnavailableReason;
}

export interface SolidGroundedCheck {
  readonly grounded: boolean;
  readonly targetY: number;
  readonly minY: number;
  /** `minY - targetY` (meters): `> 0` floating, `< 0` sunk below `targetY`. */
  readonly gap: number;
}

export interface SolidClearanceCheck {
  readonly relation: SolidSpatialRelation;
  /** Exact surface-to-surface distance (`0` for `touching` / `penetrating`, `>= 0` for `contained`). */
  readonly distance: number;
  /** True strictly for surface-crossing penetration (`relation === 'penetrating'`). */
  readonly penetrating: boolean;
  readonly pointA: Vec3;
  readonly pointB: Vec3;
}

export interface SolidAlmostTouchCheck {
  readonly almostTouching: boolean;
  readonly distance: number;
  readonly range: readonly [number, number];
}

export interface SolidDiagnostic {
  readonly severity: 'info' | 'warn';
  readonly message: string;
  readonly detail: Readonly<Record<string, unknown>>;
}

/**
 * Immutable value-semantic handle to a mesh resident in Rust linear memory.
 * Operations never throw mid-chain: the first failure poisons the derived `Solid`
 * while leaving prior handles intact, and surfaces as `Result` at export or query calls.
 */
export interface Solid {
  readonly error: ModelingError | undefined;
  readonly disposed: boolean;
  readonly diagnostics?: readonly SolidDiagnostic[] | undefined;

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
  panelLine(target: SolidPanelLineTarget, opts: SolidPanelLineOptions): Solid;
  planeCut(point: Vec3, normal: Vec3, opts?: SolidPlaneCutOptions): Solid;
  bend(opts: SolidBendOptions): Solid;
  twist(opts: SolidTwistOptions): Solid;
  taper(opts: SolidTaperOptions): Solid;
  spherize(opts: SolidSpherizeOptions): Solid;
  smooth(opts?: SolidSmoothOptions): Solid;
  subdivide(opts?: SolidSubdivideOptions): Solid;
  snapToLimit(opts?: SolidSnapToLimitOptions): Solid;
  remesh(opts: SolidRemeshOptions): Solid;
  simplify(opts: SolidSimplifyOptions): Solid;
  markSeams(edges: readonly number[], marked?: boolean): Solid;
  boxUvs(opts?: SolidBoxUvOptions): Solid;
  unwrapUvs(opts?: SolidUnwrapUvOptions): Solid;
  packUvs(opts?: SolidPackUvOptions): Solid;
  lightmapUvs(opts?: SolidLightmapUvOptions): Solid;
  straightenUvs(opts?: SolidStraightenUvOptions): Solid;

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
  poly(points: readonly Vec2[], opts?: SolidPolyOptions): Profile2D;
  path(points: readonly Vec3[], opts?: SolidPath3DOptions): Path3D;
  extrude(profile: Profile2D, depth: number, opts?: SolidExtrudeOptions): Solid;
  revolve(profile: Profile2D, opts?: SolidRevolveOptions): Solid;
  sweep(profile: Profile2D, along: Path3D, opts?: SolidSweepOptions): Solid;
  loft(profiles: readonly (Profile2D | readonly Vec3[])[], opts?: SolidLoftOptions): Solid;

  // 3D primitives (`at: Vec3[]` executes one Rust `mk_solid_scatter` batch call)
  box(size: number | Vec3, opts?: SolidBoxOptions): Solid;
  plane(width: number, height: number, opts?: SolidPlaneOptions): Solid;
  cylinder(
    radius: number | readonly [number, number],
    height: number,
    opts?: SolidRadialOptions,
  ): Solid;
  sphere(radius: number, opts?: Omit<SolidRadialOptions, 'openEnded'>): Solid;
  cone(radius: number, height: number, opts?: SolidRadialOptions): Solid;
  torus(majorRadius: number, minorRadius: number, opts?: SolidTorusOptions): Solid;
  capsule(radius: number, height: number, opts?: Omit<SolidRadialOptions, 'openEnded'>): Solid;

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
