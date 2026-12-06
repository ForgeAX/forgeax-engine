// Field contract shared by the quad-meshing stages: M3 (cross field), M4 (Instant Meshes position
// field and extraction) and M5 (QuadriFlow rounding).

import type { TriMesh } from './trimesh';

/** Where a field stores its samples: one per triangle or one per mesh vertex. */
export type FieldSite = 'face' | 'vertex';

/**
 * A cross field (4-RoSy): at each site the four unit tangent directions {q, n x q, -q, -n x q}.
 * `direction` holds the representative q; every consumer must treat the four rotations as equal.
 */
export interface CrossField {
  readonly site: FieldSite;
  /** The mesh the field lives on. It may be a refinement of the caller's input (see the producer report). */
  readonly mesh: TriMesh;
  /** Unit normal per site, 3 numbers per site. */
  readonly normal: Float64Array;
  /** Unit tangent representative q per site, 3 numbers per site, orthogonal to `normal`. */
  readonly direction: Float64Array;
  /** 1 where the site was a hard constraint (feature alignment), else 0. */
  readonly fixed: Uint8Array;
  /**
   * Nonzero indices, in quarter turns (index 1 = +1/4). Face fields place singularities at mesh
   * vertices, vertex fields at triangles. On a closed mesh the indices sum to 4 * chi exactly.
   */
  readonly singularities: readonly Singularity[];
}

export interface Singularity {
  /** Vertex id for a face field, triangle id for a vertex field. */
  readonly at: number;
  /** Index in quarter turns; never 0. */
  readonly index: number;
}

/**
 * A position field (4-PoSy, Instant Meshes): at each vertex a local quad lattice with spacing
 * `scale`, axes {q, n x q} from the vertex-site `orientation`, and origin `origin` (a point in the
 * tangent plane of the vertex). Lattice points are origin + scale * (a q + b (n x q)), a, b integers.
 */
export interface PositionField {
  readonly orientation: CrossField;
  /** Target edge length of the quad lattice, in mesh units. */
  readonly scale: number;
  /** Lattice origin per vertex, 3 numbers per vertex. */
  readonly origin: Float64Array;
  /**
   * Input vertex id per field-mesh vertex. The field mesh may cut the input open along creases, one
   * copy per smooth sector with its own normal; copies share a source and are coupled like
   * neighbours, so their lattices agree across the crease.
   */
  readonly vertexSource: Uint32Array;
}

/** Rotation k in 0..3: the k-th quarter turn of `b`'s cross best matches `a`'s representative. */
export type QuarterTurn = 0 | 1 | 2 | 3;

export interface PositionMatch {
  /** Lattice point of vertex i nearest the shared middle point. */
  readonly pi: [number, number, number];
  /** Lattice point of vertex j matched to `pi`. */
  readonly pj: [number, number, number];
  /** Squared distance between `pi` and `pj`; zero when the two lattices agree. */
  readonly error: number;
  /**
   * Integer offset from origin i to origin j in vertex i's frame {q_i, n_i x q_i}, after j's cross
   * is rotated onto i's: (0, 0) means both origins are the same lattice point, a unit offset means
   * they are lattice neighbours (Instant Meshes extraction).
   */
  readonly offset: readonly [number, number];
}
