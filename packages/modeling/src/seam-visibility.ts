import { err, ok, type Result } from '@forgeax/engine-types';
import { rustMeshSeamVisibility } from '@forgeax/modeling-kernel';
import {
  invalidArgument as fail,
  failedPrecondition,
  MODELING_ERROR_HINTS,
  type ModelingError,
  type ModelingErrorCode,
  modelingError,
} from './errors';
import type { Tuple3 } from './geom';
import { type CornerChannelName, type EditMesh, NONE, PART_ROLES, type PartRole } from './mesh';
import {
  kernelErrorToModelingError,
  type RustEditMeshStore,
  syncTsToRust,
} from './mesh-store-rust';
import { DEFAULT_VIEWS, MAX_VIEWS } from './visibility-audit';

export interface SeamVisibilityOptions {
  /** UV channel whose islands define the seams (default 'uv0'). */
  readonly channel?: CornerChannelName;
  /** Viewpoints on a Fibonacci sphere around the bounding box (default 96). */
  readonly views?: number;
  /** Roles that block sight (default form and detail). */
  readonly occluders?: readonly PartRole[];
  /** A chain whose hidden share is below this is listed in `exposed` (default 0.5). */
  readonly minHidden?: number;
  /** Atlas size in texels for the `thin` island flag (default 1024). */
  readonly resolution?: number;
}

export interface SeamChain {
  /** Seam edges of the chain (connected through shared vertices, one pair of islands). */
  readonly edges: readonly number[];
  readonly length: number;
  /** Length-weighted share of the chain that no counted viewpoint sees (0 to 1). */
  readonly hidden: number;
  readonly islands: readonly [number, number];
  /** Midpoint of the most exposed edge. */
  readonly worst: Tuple3;
}

export interface SeamIslandScore {
  readonly island: number;
  readonly faces: number;
  /** Seam length bounding the island (meters, edges shared with other islands). */
  readonly border: number;
  readonly hidden: number;
  /** The island is under 6 texels across or 6 or more times longer than wide, as the turret baseline counts. */
  readonly thin: boolean;
}

export interface SeamVisibilityReport {
  readonly views: number;
  readonly seams: number;
  readonly length: number;
  /** Length-weighted share of all seam length that is hidden; 1 when there are no seams. */
  readonly hiddenScore: number;
  readonly visibleLength: number;
  /** Chains by visible length, up to 32. */
  readonly chains: readonly SeamChain[];
  /** Chains whose hidden share is under `minHidden`. */
  readonly exposed: number;
  readonly byIsland: readonly SeamIslandScore[];
}

const VALID_ERROR_CODES = new Set<string>(Object.keys(MODELING_ERROR_HINTS));

function parseSeamError(
  errorText: string,
  srcFaces: readonly number[],
  hasFaceHoles: boolean,
): ModelingError {
  try {
    const parsed = JSON.parse(errorText) as {
      readonly code?: string;
      readonly expected?: string;
      readonly message?: string;
      readonly detail?: Readonly<Record<string, unknown>>;
      readonly hint?: string | null;
    };
    if (parsed !== null && typeof parsed === 'object') {
      const code =
        parsed.code !== undefined && VALID_ERROR_CODES.has(parsed.code)
          ? (parsed.code as ModelingErrorCode)
          : 'model-internal';
      const expected = parsed.expected ?? parsed.message ?? 'seam visibility failed';
      let detail = parsed.detail;
      if (hasFaceHoles && detail !== undefined && typeof detail.face === 'number') {
        const origFace = srcFaces[detail.face];
        if (origFace !== undefined) detail = { ...detail, face: origFace };
      }
      return modelingError(code, expected, detail, parsed.hint ?? undefined);
    }
  } catch {
    // Plain-text fallback below.
  }
  return modelingError('model-invalid-argument', errorText, {});
}

function validateSeamOptions(options: SeamVisibilityOptions): Result<
  {
    readonly channel: CornerChannelName;
    readonly views: number;
    readonly minHidden: number;
    readonly resolution: number;
    readonly blocking: readonly PartRole[];
  },
  ModelingError
> {
  const channel = options.channel ?? 'uv0';
  const views = options.views ?? DEFAULT_VIEWS;
  if (!Number.isInteger(views) || views < 6 || views > MAX_VIEWS)
    return fail(`views is an integer in [6, ${MAX_VIEWS}]`, { code: 'views', views });
  const minHidden = options.minHidden ?? 0.5;
  if (!(minHidden >= 0 && minHidden <= 1))
    return fail('minHidden is in [0, 1]', { code: 'minHidden', minHidden });
  const resolution = options.resolution ?? 1024;
  if (!(resolution > 0 && Number.isFinite(resolution)))
    return fail('resolution is a positive number', { code: 'resolution', resolution });
  const blocking = options.occluders ?? ['form', 'detail'];
  const unknown = blocking.filter((r) => !PART_ROLES.includes(r));
  if (unknown.length > 0)
    return fail("occluders are 'form', 'detail' or 'tool'", {
      code: 'occluders',
      unknown,
    });
  return ok({ channel, views, minHidden, resolution, blocking });
}

function remapChainEdges(
  report: SeamVisibilityReport,
  mesh: EditMesh,
  store: RustEditMeshStore,
  srcVerts: readonly number[],
): SeamVisibilityReport {
  if (report.chains.length === 0) return report;
  const views = store.views();
  const mapEdge = (rustEdge: number): number => {
    const ra = views.hVert[rustEdge * 2] ?? NONE;
    const rb = views.hVert[rustEdge * 2 + 1] ?? NONE;
    const oa = srcVerts[ra];
    const ob = srcVerts[rb];
    if (oa === undefined || ob === undefined) return rustEdge;
    const h = mesh.findHalf(oa, ob);
    return h === NONE ? rustEdge : h >> 1;
  };
  return {
    ...report,
    chains: report.chains.map((chain) => ({
      ...chain,
      edges: chain.edges.map(mapEdge),
    })),
  };
}

/**
 * Proxy for how well the UV seams are hidden: for each seam edge (interior edge whose two
 * sides disagree on a corner value of the channel) the share of the viewpoints that face it
 * and cannot see its midpoint. Reads the mesh only; it is not an aesthetic judgment.
 *
 * Stated semantics: a seam no counted viewpoint faces (zero-area or degenerate faces) scores
 * hidden 1; the faces on either side of a seam never occlude it, so on open sheets or thin
 * shells a concave crease reads as visible from viewpoints behind the neighbouring face.
 */
export function measureSeamVisibility(
  mesh: EditMesh,
  options: SeamVisibilityOptions = {},
): Result<SeamVisibilityReport, ModelingError> {
  const checked = validateSeamOptions(options);
  if (!checked.ok) return checked;
  const { channel, views, minHidden, resolution, blocking } = checked.value;

  const srcVerts = mesh.vertices();
  for (const v of srcVerts) {
    const p = mesh.position(v);
    if (!(Number.isFinite(p[0]) && Number.isFinite(p[1]) && Number.isFinite(p[2])))
      return failedPrecondition('every vertex position is finite', {
        code: 'non-finite-position',
        vertex: v,
        position: p,
        hint: 'repair or delete the vertex before measuring seam visibility',
      });
  }

  const srcFaces = mesh.faces();
  const hasFaceHoles = srcFaces.length !== mesh.faceHighWater;
  const synced = syncTsToRust(mesh);
  if (!synced.ok) return synced;
  const store = synced.value;
  try {
    const payload = {
      channel,
      views,
      occluders: blocking,
      minHidden,
      resolution,
    };
    const res = rustMeshSeamVisibility(store.rustMesh, JSON.stringify(payload));
    if (!res.ok) return err(kernelErrorToModelingError(res.error));
    if (!res.value.ok) return err(parseSeamError(res.value.errorText, srcFaces, hasFaceHoles));
    const report = JSON.parse(res.value.json) as SeamVisibilityReport;
    return ok(remapChainEdges(report, mesh, store, srcVerts));
  } finally {
    store.dispose();
  }
}
