import { err, ok, type Result } from '@forgeax/engine-types';
import {
  type KernelResult,
  type RustFfDomainOutcome,
  type RustFfErrorPayload,
  rustFfBuildLayout,
  rustFfCheckLayout,
  rustFfLayoutPatches,
  rustFfResolveLayout,
} from '@forgeax/modeling-kernel';
import type { SurfaceBlend, SurfaceCorner } from './blend';
import { type ModelingError, type ModelingErrorCode, modelingError } from './errors';
import type { Tuple3 } from './geom';
import { kernelErrorToModelingError } from './mesh-store-rust';
import type { NurbsSurface } from './nurbs';
import type { FitSurfaceOptions } from './nurbs-fit';
import type { MatchLevel } from './nurbs-match';
import type { PatchSide } from './nurbs-surface';
import type { Issue } from './report';
import type { SurfacePatch } from './surface';
import type { FeatureLine } from './surface-quality';

/**
 * Patch layout: the plan of a surface before it is built, as
 * data. Each patch has a role, a planned degree and net, and a declaration per side:
 * shared with another patch at a required continuity, on a feature line, on a mirror
 * plane, or free (open, trimmed or hidden). `m.surface({ layout })` builds the patches
 * in role order and matches each shared side to the patch built before it;
 * `validate({ layout })` checks the plan and measures every declared side.
 */
export type PatchRole = 'primary' | 'secondary' | 'transition' | 'corner' | 'glass';

/** `'P02:u0'`: side `u0` of patch `P02`. */
export type SideRef = `${string}:${PatchSide}`;

export type LayoutSide =
  /**
   * A shared edge, declared once on either patch; a list shares one side with several
   * patches. `feature` names the feature line it lies on (a G0 crease, later blended).
   */
  | {
      readonly to: SideRef | readonly SideRef[];
      readonly continuity: MatchLevel;
      readonly feature?: string;
    }
  /** On a feature line of the layout (a crease, later blended, or a smooth crossing). */
  | { readonly feature: string }
  /** On the mirror plane `axis` = 0 (the centerline); default continuity G2. */
  | { readonly mirror: 'x' | 'y' | 'z'; readonly continuity?: MatchLevel }
  /** Nothing to match: an open, trimmed or hidden edge. */
  | { readonly free: true };

export interface LayoutPatch extends Omit<SurfacePatch, 'surface' | 'name'> {
  readonly id: string;
  readonly role: PatchRole;
  /** Planned degrees and control net (u, v); checked against the built surface. */
  readonly degree?: readonly [number, number];
  readonly net?: readonly [number, number];
  /** The panel (outer part) the patch belongs to. */
  readonly panel?: string;
  /** The patch geometry, or points to fit with the planned degree and net. */
  readonly surface?: NurbsSurface;
  readonly fit?: { readonly points: readonly (readonly Tuple3[])[] } & Omit<
    FitSurfaceOptions,
    'degree' | 'net'
  >;
  readonly sides?: Partial<Readonly<Record<PatchSide, LayoutSide>>>;
}

export interface PatchLayoutSpec {
  /** Layout name (default 'layout'), unique in the session. */
  readonly name?: string;
  readonly patches: readonly LayoutPatch[];
  /** Feature lines (`m.featureLine` names) that must lie on a patch boundary. */
  readonly featureLines?: readonly string[];
  /** Fillets between patches, applied after matching (`m.surface` blends). */
  readonly blends?: readonly SurfaceBlend[];
  /** Setback corners of those blends (`m.surface` corners); their spokes are checked at G1. */
  readonly corners?: readonly SurfaceCorner[];
}

export interface LayoutEdge {
  readonly a: string;
  readonly sideA: PatchSide;
  readonly b: string;
  readonly sideB: PatchSide;
  readonly continuity: MatchLevel;
  /** `a`'s side is shared with several patches; `b` covers part of it. */
  readonly partial: boolean;
}

/** How a fitted layout patch matches its points. */
export interface LayoutFit {
  readonly rms: number;
  readonly max: number;
  readonly converged: boolean;
  readonly maxError?: number;
}

/** What a built layout holds for its checks. */
export interface LayoutState {
  /** The matched patches (before blends), by id. */
  readonly built?: ReadonlyMap<string, NurbsSurface>;
  /** Residuals of the patches fit to points. */
  readonly fits?: ReadonlyMap<string, LayoutFit>;
  /** Quads of the setback corners by corner name, in fill order (spoke k joins quads k and k + 1). */
  readonly corners?: ReadonlyMap<string, readonly NurbsSurface[]>;
}

export interface ResolvedLayout {
  readonly name: string;
  readonly spec: PatchLayoutSpec;
  readonly edges: readonly LayoutEdge[];
}

export type LayoutCode =
  | 'layout-unbuilt'
  | 'layout-fit'
  | 'layout-rows'
  | 'layout-net'
  | 'layout-degree'
  | 'layout-feature-unplaced'
  | 'layout-continuity'
  | 'layout-highlight'
  | 'layout-degenerate-corner';

export interface LayoutCheckOptions {
  /** surface-quality limits of shared edges: gap (m), kink (degrees), curvature and rate ratios. */
  readonly position?: number;
  readonly angle?: number;
  readonly curvature?: number;
  /** Curvature ratio for edges of a transition patch (default 0.05). */
  readonly transitionCurvature?: number;
  readonly rate?: number;
  /**
   * Largest distance between a side and its feature line, and between every point of a
   * listed line and the nearest side declared on it (end to end), m (default 1e-4).
   */
  readonly featureTolerance?: number;
  /** Largest distance between a fitted patch and its points, m (default its maxError, else 1e-3). */
  readonly fitTolerance?: number;
  /**
   * Highlight bands: an invisible boundary runs along the bands or across them, never obliquely.
   * `parallel` and `across` (degrees, default 10 and 60) bound the angle between the side and the
   * band direction (the direction of least curvature) that passes.
   */
  readonly highlight?: { readonly parallel?: number; readonly across?: number };
  /** Primary corners whose sides meet within this many degrees of straight or folded (default 20). */
  readonly cornerAngle?: number;
  /** A primary side shorter than this fraction of its opposite side is a wedge (default 0.05). */
  readonly shortSide?: number;
}

function ffErrorToModelingError(error: RustFfErrorPayload): ModelingError {
  return modelingError(
    error.code as ModelingErrorCode,
    error.expected || error.message,
    error.detail,
    error.hint ?? undefined,
  );
}

function unwrapFf<T>(res: KernelResult<RustFfDomainOutcome<T>>): Result<T, ModelingError> {
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  if (!res.value.ok) return err(ffErrorToModelingError(res.value.error));
  return ok(res.value.value);
}

/** Check a layout's structure: ids, roles, side declarations and references. */
export function resolveLayout(spec: PatchLayoutSpec): Result<ResolvedLayout, ModelingError> {
  return unwrapFf(rustFfResolveLayout(spec));
}

/**
 * Build the layout's patches: fit the ones given as points, then in role order hold each
 * mirror side and match each shared side to the patch built before it. Returns the
 * matched surfaces by id (patches without geometry are skipped).
 */
export function buildLayout(
  layout: ResolvedLayout,
): Result<{ surfaces: Map<string, NurbsSurface>; fits: Map<string, LayoutFit> }, ModelingError> {
  return unwrapFf(rustFfBuildLayout(layout));
}

/** The patch list `m.surface` tessellates for a built layout. */
export function layoutPatches(
  layout: ResolvedLayout,
  built: ReadonlyMap<string, NurbsSurface>,
): SurfacePatch[] {
  const res = unwrapFf(rustFfLayoutPatches(layout, built));
  if (!res.ok) throw res.error;
  return res.value.map((patch) => {
    const existing = patch.name === undefined ? undefined : built.get(patch.name);
    return existing === undefined ? patch : { ...patch, surface: existing };
  });
}

/**
 * Check a layout: the plan (rows each side needs, primary nets, matched degrees, placed
 * feature lines) and, for built patches, every declared side as measured: shared and
 * mirror sides against their continuity (surface-quality limits), feature sides on
 * their line, sides that cross a highlight band obliquely, and degenerate primary corners.
 */
export function checkLayout(
  layout: ResolvedLayout,
  lines: readonly FeatureLine[],
  options: LayoutCheckOptions = {},
  state: LayoutState = {},
): Issue<LayoutCode>[] {
  const res = unwrapFf(rustFfCheckLayout(layout, lines, options, state));
  if (!res.ok) throw res.error;
  return [...res.value.issues];
}
