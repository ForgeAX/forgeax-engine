//! All-quad Blossom-Quad for one trimmed face, matching `@forgeax/engine-modeling`'s
//! `src/brep/quad-trimmed.ts`.
//!
//! The trimmed CDT's triangles are paired across shared interior edges by a minimum-cost perfect
//! matching, and each pair becomes one quad. Boundary vertices are the caller's shared ring ids,
//! so neighbouring faces stay conforming. Ring vertex counts must be even (checked), because the
//! triangle count then has the same parity.

use std::collections::BTreeMap;
use std::fmt;

use crate::brep::matching::{min_cost_perfect_matching, MatchEdge, MatchingFailure};
use crate::brep::profile::contains_point_2d;
use crate::brep::quad_tri::PatchHost;
use crate::brep::surfaces::surface_point;
use crate::brep::tessellate_trimmed::{triangulate_trimmed, TrimRing, TrimmedOptions};
use crate::brep::types::Surface;
use crate::brep::vec::{clamp, cross3, dot3, len3, scale3, sub3, HALF_PI, P2, P3, PI};
use crate::dmath::{atan2, hypot2};

/// Opt-in fallback when a trimmed face has no perfect matching.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TrimmedQuadFallback {
    /// Every triangle becomes three quads around its centroid (Blossom-Quad fallback,
    /// Remacle et al. 2012). Boundary samples are shared ids and are not re-split; the CDT ring
    /// uses the even-index samples and the odd ones become its midpoints.
    Split3,
}

/// Extra cost callback for one candidate quad (corners in order, 3D), added to the right-angle
/// cost of the matching edge. Must return a finite number `>= 0`.
pub type PairCostFn<'a> = &'a dyn Fn(&[P3; 4]) -> f64;

/// Controls for [`quadrangulate_trimmed`].
#[derive(Clone, Copy)]
pub struct TrimmedQuadOptions<'a> {
    /// Normal-turn bound forwarded to the trim refiner, in radians.
    pub angle: f64,
    /// Upper bound on boundary plus interior points.
    pub max_points: usize,
    /// Upper bound on triangles entering the matching; larger faces fail closed.
    pub max_triangles: usize,
    /// Opt-in best effort: non-convex pairs stay admissible at a fixed high cost, and each
    /// matched fold is split into two quads through one interior vertex on a reflex diagonal.
    /// Folds that no split can resolve are emitted as they are and counted in `unresolved`.
    pub penalty: bool,
    /// Opt-in: pair as many convex triangle pairs as possible (a maximum-cardinality matching),
    /// and emit every leftover triangle as a triangle. Folds are never admitted and no hole is
    /// created; every triangle keeps the shared ring ids, so the face stays conforming.
    /// Exclusive with `penalty`.
    pub dominant: bool,
    /// Dominant mode only, opt-in: pairs below the scaled-Jacobian floor stay single triangles.
    pub dominant_sj_floor: bool,
    /// Opt-in: place one layer of quads along every trim ring (shared boundary ids, offset inner
    /// ring), then mesh the region inside the inner rings. Fails closed with
    /// [`TrimmedQuadFailure::RowFrontCollision`] when the offset ring folds, self-intersects or
    /// approaches another loop.
    pub row_front: bool,
    /// Row-front interior only: pairs below the scaled-Jacobian floor stay single triangles.
    pub sj_floor: bool,
    /// Row-front interior only: one global minimum-cost perfect matching over every convex, flat
    /// pair. Pairs below the scaled-Jacobian floor stay admissible at a soft cost (their shortfall
    /// below `SJ_FLOOR`), so the matching covers every triangle and reports the floor afterwards.
    pub global_match: bool,
    /// Opt-in, used only when the matching has no perfect solution.
    pub fallback: Option<TrimmedQuadFallback>,
    /// Opt-in extra cost of one candidate quad (corners in order, 3D), added to the right-angle
    /// cost of the matching edge. A guidance term such as field alignment; it never changes which
    /// pairs are admissible. Must return a finite number `>= 0`.
    pub pair_cost: Option<PairCostFn<'a>>,
    /// Opt-in cap on the interior triangle edge length in metres, forwarded to the trim refiner.
    pub spacing: Option<f64>,
}

impl Default for TrimmedQuadOptions<'_> {
    fn default() -> Self {
        Self {
            angle: PI / 6.0,
            max_points: 4096,
            max_triangles: 1500,
            penalty: false,
            dominant: false,
            dominant_sj_floor: false,
            row_front: false,
            sj_floor: false,
            global_match: false,
            fallback: None,
            pair_cost: None,
            spacing: None,
        }
    }
}

impl fmt::Debug for TrimmedQuadOptions<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("TrimmedQuadOptions")
            .field("angle", &self.angle)
            .field("max_points", &self.max_points)
            .field("max_triangles", &self.max_triangles)
            .field("penalty", &self.penalty)
            .field("dominant", &self.dominant)
            .field("dominant_sj_floor", &self.dominant_sj_floor)
            .field("row_front", &self.row_front)
            .field("sj_floor", &self.sj_floor)
            .field("global_match", &self.global_match)
            .field("fallback", &self.fallback)
            .field("pair_cost", &self.pair_cost.map(|_| "<fn>"))
            .field("spacing", &self.spacing)
            .finish()
    }
}

/// Structured failure reason returned by [`quadrangulate_trimmed`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TrimmedQuadFailure {
    OddRingCount { count: usize },
    TrimTriangulation { detail: String },
    MatchingTooLarge { triangles: usize },
    NoPerfectMatching,
    BadMatching,
    RowFrontCollision,
    Split3Parity,
    Split3Fold,
}

impl TrimmedQuadFailure {
    /// Exact kebab-case reason string matching `TrimmedQuadFailure.reason` in `src/brep/quad-trimmed.ts`.
    pub const fn reason_str(&self) -> &'static str {
        match self {
            Self::OddRingCount { .. } => "odd-ring-count",
            Self::TrimTriangulation { .. } => "trim-triangulation",
            Self::MatchingTooLarge { .. } => "matching-too-large",
            Self::NoPerfectMatching => "no-perfect-matching",
            Self::BadMatching => "bad-matching",
            Self::RowFrontCollision => "row-front-collision",
            Self::Split3Parity => "split-3-parity",
            Self::Split3Fold => "split-3-fold",
        }
    }
}

/// Successful Blossom-Quad output for one trimmed face.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TrimmedQuads {
    pub quads: Vec<[i32; 4]>,
    pub triangles: usize,
    pub pairs: usize,
    /// Folded pairs replaced by two quads (penalty mode only).
    pub folded: usize,
    /// Folded pairs no interior split could make convex; emitted unchanged (penalty mode only).
    pub unresolved: usize,
    /// Triangles left unpaired, emitted as triangles (dominant mode only).
    pub singles: Vec<[i32; 3]>,
    /// Trim rings whose web is narrower than two rows; they keep their boundary (row-front mode).
    pub row_skipped: usize,
    /// The interior fell back from strict matching to quad-dominant (row-front mode).
    pub fallback: bool,
    /// Interior ids minted by the split-3 fallback (centres and non-ring midpoints); empty otherwise.
    pub owned: Vec<i32>,
    /// The first this many quads are boundary-row quads (row-front mode); the rest are interior.
    pub row_quad_count: usize,
    /// Set when the split-3 fallback produced this face's quads (no perfect matching existed).
    pub split3: bool,
}

/// Offset inner rings produced by [`row_front_inner`].
#[derive(Debug, Clone, PartialEq)]
pub struct RowFront {
    /// Inner ring per trim ring; a skipped ring repeats its boundary.
    pub inner: Vec<Vec<P2>>,
    /// Rings whose web is narrower than two rows; they get no row quads.
    pub skipped: Vec<bool>,
}

/// Result of [`row_front_inner`]: `Ok(RowFront)` or `Err(())` when any ring folds, collides, or degenerates.
pub type RowFrontResult = Result<RowFront, ()>;

/// Cost of a non-convex pair in penalty mode: far above any quad cost in `[0, 1]`.
const FOLD_PENALTY: f64 = 1000.0;
/// Cost of leaving a triangle single in dominant mode. A quad cost is at most 1, so merging two
/// singles into one pair always lowers the total: the minimum-cost perfect matching then maximises pairs.
const SINGLE_COST: f64 = 2.0;
/// Dominant mode admits a pair only when its smallest corner sine exceeds this floor. A corner whose
/// neighbours are collinear has a sine of rounding size; the strict convexity test alone would pair it.
const FLAT_FLOOR: f64 = 1e-6;
/// Dominant-mode admission floor on a pair's scaled Jacobian; below it the triangles stay single.
const SJ_FLOOR: f64 = 0.3;
/// Global-matching cost per unit of scaled-Jacobian shortfall below `SJ_FLOOR` (soft, not a reject).
const SJ_SOFT_WEIGHT: f64 = 4.0;

/// Offset depth as a fraction of the ring's shortest edge length.
const ROW_DEPTH: f64 = 0.5;
/// A row may use at most this share of the clearance between its vertex and the other boundaries.
const WEB_SHARE: f64 = 0.4;
/// Inner points must stay this fraction of their depth away from every non-incident boundary segment.
const ROW_CLEAR: f64 = 0.5;
const EPS: f64 = 1e-12;

#[inline]
fn js_min(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else if a < b {
        a
    } else {
        b
    }
}

#[inline]
fn js_max(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else if a > b {
        a
    } else {
        b
    }
}

/// Smallest signed sine of a corner turn about `unit_normal`; positive when every corner turns the same way.
fn turn_score(p: &[P3; 4], unit_normal: P3) -> f64 {
    let mut worst = f64::INFINITY;
    for k in 0..4 {
        let cur = p[k];
        let e1 = sub3(cur, p[(k + 3) % 4]);
        let e2 = sub3(p[(k + 1) % 4], cur);
        let l = (dot3(e1, e1) * dot3(e2, e2)).sqrt();
        let s = if l == 0.0 {
            -1.0
        } else {
            dot3(cross3(e1, e2), unit_normal) / l
        };
        worst = js_min(worst, s);
    }
    worst
}

/// Min over corners of the sine of each corner turn about `normal_raw`, unit edges (scaled Jacobian).
fn pair_sj(p: &[P3; 4], normal_raw: P3) -> f64 {
    let nl = len3(normal_raw);
    if !(nl > 0.0) {
        return 0.0;
    }
    let score = turn_score(p, scale3(normal_raw, 1.0 / nl));
    if score == -1.0 {
        0.0
    } else {
        score
    }
}

/// Quad cost: mean deviation of corner angles from a right angle, normalized to `[0, 1]`.
fn quad_cost(p: &[P3; 4]) -> f64 {
    let mut dev = 0.0;
    for k in 0..4 {
        let b = p[k];
        let u = sub3(p[(k + 3) % 4], b);
        let v = sub3(p[(k + 1) % 4], b);
        let nu = len3(u);
        let nv = len3(v);
        if nu == 0.0 || nv == 0.0 {
            return 1.0;
        }
        let cos_v = clamp(dot3(u, v) / (nu * nv), -1.0, 1.0);
        // |acos(cos) - pi/2| = |asin(cos)|; atan2 keeps the dmath (deterministic) path.
        dev += atan2(cos_v, (1.0 - cos_v * cos_v).sqrt()).abs();
    }
    dev / (4.0 * HALF_PI)
}

#[inline]
fn mid(a: P3, b: P3) -> P3 {
    [(a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5, (a[2] + b[2]) * 0.5]
}

/// Normal of a counter-clockwise triangle (in the face's uv orientation), from its vertex positions.
#[inline]
fn normal_of(pos: &[P3], t: [usize; 3]) -> P3 {
    let a = pos[t[0]];
    cross3(sub3(pos[t[1]], a), sub3(pos[t[2]], a))
}

/// True when every corner turns the same way as `normal`, i.e. the quad has no reflex corner.
fn convex_about(p: &[P3; 4], normal: P3) -> bool {
    for k in 0..4 {
        let cur = p[k];
        if dot3(
            cross3(sub3(cur, p[(k + 3) % 4]), sub3(p[(k + 1) % 4], cur)),
            normal,
        ) <= 0.0
        {
            return false;
        }
    }
    true
}

/// True when every corner's signed sine about `normal` exceeds `FLAT_FLOOR`.
fn flat_safe(p: &[P3; 4], normal: P3) -> bool {
    let nl = len3(normal);
    nl > 0.0 && turn_score(p, scale3(normal, 1.0 / nl)) > FLAT_FLOOR
}

struct VertexTable {
    mesh_id: Vec<i32>,
    pos: Vec<P3>,
    id_of: Vec<Option<i32>>,
}

impl VertexTable {
    fn new<H: PatchHost + ?Sized>(
        surface: &Surface,
        rings: &[TrimRing],
        interior: &[P2],
        host: &H,
    ) -> Self {
        let boundary_count: usize = rings.iter().map(|r| r.ids.len()).sum();
        let total = boundary_count + interior.len();
        let mut mesh_id = Vec::with_capacity(total);
        for r in rings {
            mesh_id.extend_from_slice(&r.ids);
        }
        mesh_id.resize(total, -1);

        let mut pos = Vec::with_capacity(total);
        for (k, &id) in mesh_id.iter().enumerate() {
            if id >= 0 {
                pos.push(host.position(id));
            } else {
                let uv = interior[k - boundary_count];
                pos.push(surface_point(surface, uv[0], uv[1]));
            }
        }
        Self {
            mesh_id,
            pos,
            id_of: vec![None; total],
        }
    }

    fn id_for<H: PatchHost + ?Sized>(&mut self, k: usize, host: &mut H) -> i32 {
        if let Some(known) = self.id_of[k] {
            return known;
        }
        let shared = self.mesh_id[k];
        let id = if shared >= 0 {
            shared
        } else {
            host.vertex(self.pos[k])
        };
        self.id_of[k] = Some(id);
        id
    }
}

/// Maximum-cardinality matching by the dummy reduction: every triangle gets a private dummy partner at
/// `SINGLE_COST`, and dummies pair among themselves at zero cost. A perfect matching of that graph
/// exists for every even triangle count, and its minimum cost pairs as many real triangles as possible.
/// `mate[i]` is `Some(partner)` or `None` when `i` is single.
fn maximum_matching(n: usize, edges: &[MatchEdge]) -> Result<Vec<Option<usize>>, ()> {
    let mut all = Vec::with_capacity(edges.len() + n + n.saturating_mul(n.saturating_sub(1)) / 2);
    all.extend_from_slice(edges);
    for i in 0..n {
        all.push(MatchEdge {
            a: i,
            b: n + i,
            cost: SINGLE_COST,
        });
    }
    for i in 0..n {
        for j in (i + 1)..n {
            all.push(MatchEdge {
                a: n + i,
                b: n + j,
                cost: 0.0,
            });
        }
    }
    let matched = min_cost_perfect_matching(2 * n, &all).map_err(|_| ())?;
    let mut mate = Vec::with_capacity(n);
    for i in 0..n {
        let u = matched.mate[i];
        mate.push(if u < n { Some(u) } else { None });
    }
    Ok(mate)
}

struct SplitFold {
    d: usize,
    g: P3,
    convex: bool,
}

/// Best split of a folded quad through one interior point `g` on a diagonal: the candidate whose two
/// sub-quads have the largest smallest corner sine. Falls back to the best available when no
/// candidate makes both sub-quads convex, so the caller can still report the residual fold.
fn split_fold(cp: &[P3; 4], normal: P3) -> SplitFold {
    let centre = mid(mid(cp[0], cp[2]), mid(cp[1], cp[3]));
    let mut best: Option<(usize, P3, f64)> = None;
    for d in [0usize, 1] {
        let a = cp[d];
        let b = cp[(d + 1) % 4];
        let c = cp[(d + 2) % 4];
        let dd = cp[(d + 3) % 4];
        let candidates = [
            centre,
            mid(a, c),
            mid(b, dd),
            mid(a, centre),
            mid(c, centre),
            mid(b, centre),
            mid(dd, centre),
        ];
        for g in candidates {
            let score = js_min(turn_score(&[a, b, c, g], normal), turn_score(&[c, dd, a, g], normal));
            if best.is_none_or(|(_, _, bs)| score > bs) {
                best = Some((d, g, score));
            }
        }
    }
    let (d, g, score) = best.unwrap_or((0, centre, -1.0));
    SplitFold {
        d,
        g,
        convex: score > 0.0,
    }
}

/// Interior point of a split triangle: the centroid when it keeps all three quads convex, else the
/// feasible barycentric grid point nearest the centroid. The point is private to its triangle, so no
/// neighbour depends on it. `None` when no grid point is feasible.
fn split_centre<F: FnMut(P3) -> bool>(
    corners: &[P3; 3],
    cen: P3,
    mut feasible: F,
) -> Option<P3> {
    if feasible(cen) {
        return Some(cen);
    }
    let [a, b, c] = *corners;
    const N: usize = 24;
    let mut best: Option<(P3, f64)> = None;
    for i in 1..N {
        for j in 1..(N - i) {
            let u = (i as f64) / (N as f64);
            let v = (j as f64) / (N as f64);
            let w = 1.0 - u - v;
            let g: P3 = [
                w * a[0] + u * b[0] + v * c[0],
                w * a[1] + u * b[1] + v * c[1],
                w * a[2] + u * b[2] + v * c[2],
            ];
            let d = len3(sub3(g, cen));
            if best.is_some_and(|(_, bd)| d >= bd) {
                continue;
            }
            if feasible(g) {
                best = Some((g, d));
            }
        }
    }
    best.map(|(g, _)| g)
}

/// Blossom-Quad fallback on the even-index ring. Each trim ring keeps every other shared sample as its
/// CDT boundary; the skipped sample of each CDT segment is a shared id, so a neighbour that uses the
/// same edge sees the same boundary ids. Every CDT triangle becomes three quads around its centroid.
/// Each quad must be convex about the triangle normal, else the face fails closed.
fn split_three_even<H: PatchHost + ?Sized>(
    surface: &Surface,
    rings: &[TrimRing],
    host: &mut H,
    options: &TrimmedQuadOptions<'_>,
) -> Result<TrimmedQuads, TrimmedQuadFailure> {
    for ring in rings {
        if ring.ids.len() % 2 != 0 {
            return Err(TrimmedQuadFailure::Split3Parity);
        }
    }
    // Skipped (odd) shared sample of each CDT segment, keyed by the segment's shared id pair.
    let mut skipped: BTreeMap<(i32, i32), i32> = BTreeMap::new();
    let mut halved: Vec<TrimRing> = Vec::with_capacity(rings.len());
    for ring in rings {
        let n = ring.ids.len();
        let mut k = 0;
        while k < n {
            let a = ring.ids[k];
            let m = ring.ids[(k + 1) % n];
            let b = ring.ids[(k + 2) % n];
            skipped.insert((a.min(b), a.max(b)), m);
            k += 2;
        }
        let uv = ring
            .uv
            .iter()
            .enumerate()
            .filter_map(|(idx, &p)| if idx % 2 == 0 { Some(p) } else { None })
            .collect();
        let ids = ring
            .ids
            .iter()
            .enumerate()
            .filter_map(|(idx, &id)| if idx % 2 == 0 { Some(id) } else { None })
            .collect();
        halved.push(TrimRing { uv, ids });
    }

    let trimmed = triangulate_trimmed(
        surface,
        &halved,
        TrimmedOptions {
            angle: options.angle,
            chord: None,
            max_points: options.max_points,
            min_angle: None,
            spacing: None,
        },
    )
    .map_err(|e| TrimmedQuadFailure::TrimTriangulation {
        detail: e.reason_str().to_string(),
    })?;

    let mut table = VertexTable::new(surface, &halved, &trimmed.interior, host);
    let mut owned: Vec<i32> = Vec::new();
    let mut mid_of: BTreeMap<(usize, usize), (i32, P3)> = BTreeMap::new();

    let mid_for = |x: usize,
                   y: usize,
                   table: &VertexTable,
                   skipped: &BTreeMap<(i32, i32), i32>,
                   mid_of: &mut BTreeMap<(usize, usize), (i32, P3)>,
                   owned: &mut Vec<i32>,
                   host: &mut H|
     -> (i32, P3) {
        let key = (x.min(y), x.max(y));
        if let Some(&known) = mid_of.get(&key) {
            return known;
        }
        let sx = table.mesh_id[x];
        let sy = table.mesh_id[y];
        let shared = if sx >= 0 && sy >= 0 {
            skipped.get(&(sx.min(sy), sx.max(sy))).copied()
        } else {
            None
        };
        let value = if let Some(sid) = shared {
            (sid, host.position(sid))
        } else {
            let p = mid(table.pos[x], table.pos[y]);
            let id = host.vertex(p);
            owned.push(id);
            (id, p)
        };
        mid_of.insert(key, value);
        value
    };

    let mut quads: Vec<[i32; 4]> = Vec::with_capacity(trimmed.triangles.len() * 3);
    for &t in &trimmed.triangles {
        let [a, b, c] = t;
        let normal = normal_of(&table.pos, t);
        let pa = table.pos[a];
        let pb = table.pos[b];
        let pc = table.pos[c];
        let cen = scale3(
            [pa[0] + pb[0] + pc[0], pa[1] + pb[1] + pc[1], pa[2] + pb[2] + pc[2]],
            1.0 / 3.0,
        );
        let interior_point = split_centre(&[pa, pb, pc], cen, |gg| {
            let triples = [(a, b, c), (b, c, a), (c, a, b)];
            for (p, q, r) in triples {
                let pq = mid_for(p, q, &table, &skipped, &mut mid_of, &mut owned, host);
                let rp = mid_for(r, p, &table, &skipped, &mut mid_of, &mut owned, host);
                if !convex_about(&[table.pos[p], pq.1, gg, rp.1], normal) {
                    return false;
                }
            }
            true
        });
        let Some(interior_point) = interior_point else {
            return Err(TrimmedQuadFailure::Split3Fold);
        };
        let g = host.vertex(interior_point);
        owned.push(g);
        for (p, q, r) in [(a, b, c), (b, c, a), (c, a, b)] {
            let mpq = mid_for(p, q, &table, &skipped, &mut mid_of, &mut owned, host);
            let mrp = mid_for(r, p, &table, &skipped, &mut mid_of, &mut owned, host);
            let id_p = table.id_for(p, host);
            quads.push([id_p, mpq.0, g, mrp.0]);
        }
    }

    Ok(TrimmedQuads {
        quads,
        triangles: 0,
        pairs: 0,
        folded: 0,
        unresolved: 0,
        singles: Vec::new(),
        row_skipped: 0,
        fallback: false,
        owned,
        row_quad_count: 0,
        split3: true,
    })
}

#[derive(Clone, Copy)]
struct PairEdge {
    p: usize,
    q: usize,
    r: usize,
    s: usize,
}

/// Pair the triangles of one trimmed face into quads.
///
/// `rings` carry `(u, v)` and the shared mesh vertex id of each boundary sample; `host` resolves
/// those ids via [`PatchHost::position`] and mints interior vertices via [`PatchHost::vertex`].
pub fn quadrangulate_trimmed<H: PatchHost + ?Sized>(
    surface: &Surface,
    rings: &[TrimRing],
    host: &mut H,
    options: &TrimmedQuadOptions<'_>,
) -> Result<TrimmedQuads, TrimmedQuadFailure> {
    let boundary: usize = rings.iter().map(|r| r.uv.len()).sum();
    if boundary % 2 != 0 {
        return Err(TrimmedQuadFailure::OddRingCount { count: boundary });
    }

    if options.row_front {
        let row = row_front_inner(rings).map_err(|_| TrimmedQuadFailure::RowFrontCollision)?;
        let mut row_quads: Vec<[i32; 4]> = Vec::new();
        let mut inner_rings: Vec<TrimRing> = Vec::with_capacity(rings.len());
        for (r, ring) in rings.iter().enumerate() {
            if row.skipped[r] {
                inner_rings.push(TrimRing {
                    uv: ring.uv.clone(),
                    ids: ring.ids.clone(),
                });
                continue;
            }
            let inner = &row.inner[r];
            let n = ring.uv.len();
            let inner_ids: Vec<i32> = inner
                .iter()
                .map(|&p| host.vertex(surface_point(surface, p[0], p[1])))
                .collect();
            inner_rings.push(TrimRing {
                uv: inner.clone(),
                ids: inner_ids.clone(),
            });
            for k in 0..n {
                let a = ring.uv[k];
                let b = ring.uv[(k + 1) % n];
                let c = inner[(k + 1) % n];
                let outer = [
                    ring.ids[k],
                    ring.ids[(k + 1) % n],
                    inner_ids[(k + 1) % n],
                    inner_ids[k],
                ];
                let area = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
                row_quads.push(if area >= 0.0 {
                    outer
                } else {
                    [outer[3], outer[2], outer[1], outer[0]]
                });
            }
        }
        let row_skipped = row.skipped.iter().filter(|&&s| s).count();
        let interior_opts = TrimmedQuadOptions {
            row_front: false,
            penalty: false,
            dominant: false,
            global_match: true,
            ..*options
        };
        let mut interior = quadrangulate_trimmed(surface, &inner_rings, host, &interior_opts)?;
        let row_quad_count = row_quads.len();
        row_quads.extend(interior.quads);
        interior.quads = row_quads;
        interior.row_skipped = row_skipped;
        interior.fallback = false;
        interior.row_quad_count = row_quad_count;
        return Ok(interior);
    }

    let trimmed = triangulate_trimmed(
        surface,
        rings,
        TrimmedOptions {
            angle: options.angle,
            chord: None,
            max_points: options.max_points,
            min_angle: None,
            spacing: options.spacing,
        },
    )
    .map_err(|e| TrimmedQuadFailure::TrimTriangulation {
        detail: e.reason_str().to_string(),
    })?;

    let triangles = trimmed.triangles;
    if triangles.len() > options.max_triangles {
        return Err(TrimmedQuadFailure::MatchingTooLarge {
            triangles: triangles.len(),
        });
    }

    let mut table = VertexTable::new(surface, rings, &trimmed.interior, host);

    // Dual edges: each interior triangle edge (shared by two triangles) joins them once.
    let mut directed: BTreeMap<(usize, usize), usize> = BTreeMap::new();
    for (i, &t) in triangles.iter().enumerate() {
        for k in 0..3 {
            directed.insert((t[k], t[(k + 1) % 3]), i);
        }
    }

    let mut edges: Vec<MatchEdge> = Vec::new();
    let mut pair_edge: BTreeMap<(usize, usize), PairEdge> = BTreeMap::new();
    for (i, &t) in triangles.iter().enumerate() {
        for k in 0..3 {
            let p = t[k];
            let q = t[(k + 1) % 3];
            let Some(&other) = directed.get(&(q, p)) else {
                continue;
            };
            if other <= i {
                continue;
            }
            let ot = triangles[other];
            let r = t[(k + 2) % 3];
            let Some(s) = ot.into_iter().find(|&v| v != p && v != q) else {
                continue;
            };
            // Quad q, r, p, s is counter-clockwise in (u, v) because t = (p, q, r) and ot = (q, p, s).
            let quad = [table.pos[q], table.pos[r], table.pos[p], table.pos[s]];
            let normal = normal_of(&table.pos, t);
            let convex = convex_about(&quad, normal);
            // quad-dominant admits every convex, flat pair (no SJ floor); the floor is opt-in via sj_floor / dominant_sj_floor only.
            let admissible = if options.dominant {
                convex
                    && flat_safe(&quad, normal)
                    && (!options.dominant_sj_floor || pair_sj(&quad, normal) >= SJ_FLOOR)
            } else if options.global_match {
                convex && flat_safe(&quad, normal)
            } else {
                convex && (!options.sj_floor || pair_sj(&quad, normal) >= SJ_FLOOR)
            };
            // A reflex corner folds the quad; strict mode gives it no edge, penalty mode a high cost.
            if !admissible && !options.penalty {
                continue;
            }
            let sj_shortfall = if options.global_match {
                js_max(0.0, SJ_FLOOR - pair_sj(&quad, normal))
            } else {
                0.0
            };
            let extra = match options.pair_cost {
                Some(f) => f(&quad),
                None => 0.0,
            };
            edges.push(MatchEdge {
                a: i,
                b: other,
                cost: quad_cost(&quad)
                    + sj_shortfall * SJ_SOFT_WEIGHT
                    + if convex { 0.0 } else { FOLD_PENALTY }
                    + extra,
            });
            pair_edge.insert((i, other), PairEdge { p, q, r, s });
        }
    }

    let mate: Vec<Option<usize>> = if options.dominant && !options.global_match {
        maximum_matching(triangles.len(), &edges).map_err(|_| TrimmedQuadFailure::BadMatching)?
    } else {
        match min_cost_perfect_matching(triangles.len(), &edges) {
            Ok(m) => m.mate.into_iter().map(Some).collect(),
            Err(MatchingFailure::NoPerfectMatching) => {
                if options.fallback == Some(TrimmedQuadFallback::Split3) {
                    return split_three_even(surface, rings, host, options);
                }
                return Err(TrimmedQuadFailure::NoPerfectMatching);
            }
            Err(MatchingFailure::BadEdge) => return Err(TrimmedQuadFailure::BadMatching),
        }
    };

    let mut quads: Vec<[i32; 4]> = Vec::new();
    let mut singles: Vec<[i32; 3]> = Vec::new();
    let mut pairs = 0usize;
    let mut folded = 0usize;
    let mut unresolved = 0usize;

    for i in 0..triangles.len() {
        let Some(u) = mate[i] else {
            let t = triangles[i];
            singles.push([
                table.id_for(t[0], host),
                table.id_for(t[1], host),
                table.id_for(t[2], host),
            ]);
            continue;
        };
        if u < i {
            continue;
        }
        let Some(&pair) = pair_edge.get(&(i, u)).or_else(|| pair_edge.get(&(u, i))) else {
            return Err(TrimmedQuadFailure::BadMatching);
        };
        pairs += 1;
        let corners = [pair.q, pair.r, pair.p, pair.s];
        let cp = [
            table.pos[corners[0]],
            table.pos[corners[1]],
            table.pos[corners[2]],
            table.pos[corners[3]],
        ];
        let normal = normal_of(&table.pos, triangles[i]);
        if convex_about(&cp, normal) {
            quads.push([
                table.id_for(corners[0], host),
                table.id_for(corners[1], host),
                table.id_for(corners[2], host),
                table.id_for(corners[3], host),
            ]);
            continue;
        }
        folded += 1;
        let split = split_fold(&cp, normal);
        if !split.convex {
            unresolved += 1;
        }
        let ids = [
            table.id_for(corners[0], host),
            table.id_for(corners[1], host),
            table.id_for(corners[2], host),
            table.id_for(corners[3], host),
        ];
        let g = host.vertex(split.g);
        quads.push([
            ids[split.d],
            ids[(split.d + 1) % 4],
            ids[(split.d + 2) % 4],
            g,
        ]);
        quads.push([
            ids[(split.d + 2) % 4],
            ids[(split.d + 3) % 4],
            ids[split.d],
            g,
        ]);
    }

    Ok(TrimmedQuads {
        quads,
        triangles: triangles.len(),
        pairs,
        folded,
        unresolved,
        singles,
        row_skipped: 0,
        fallback: false,
        owned: Vec::new(),
        row_quad_count: 0,
        split3: false,
    })
}

/// Boundary-row front for a planar trimmed face. Each trim ring gets one layer of quads: its samples
/// stay on the boundary and an inner ring is offset into the material by a fraction of the ring's
/// shortest edge, clamped to the local clearance to other boundaries. A ring whose web is narrower
/// than two rows is skipped (it keeps its boundary and gets no row). The caller meshes the region
/// inside the inner rings with the ordinary CDT and matching.
pub fn row_front_inner(rings: &[TrimRing]) -> RowFrontResult {
    let outer = rings.first().ok_or(())?;
    let material = |p: P2| -> bool {
        contains_point_2d(&outer.uv, p)
            && rings[1..].iter().all(|h| !contains_point_2d(&h.uv, p))
    };

    let mut depths: Vec<f64> = Vec::with_capacity(rings.len());
    let mut clearances: Vec<Vec<f64>> = Vec::with_capacity(rings.len());
    let mut skipped: Vec<bool> = Vec::with_capacity(rings.len());
    for (r, ring) in rings.iter().enumerate() {
        let n = ring.uv.len();
        if n < 3 {
            return Err(());
        }
        let mut shortest = f64::INFINITY;
        for k in 0..n {
            let l = dist(ring.uv[k], ring.uv[(k + 1) % n]);
            if l <= EPS {
                return Err(());
            }
            shortest = js_min(shortest, l);
        }
        let depth = ROW_DEPTH * shortest;
        let side = material_side(ring, depth, &material);
        if side == 0 {
            return Err(());
        }
        depths.push(depth);
        let clear: Vec<f64> = ring
            .uv
            .iter()
            .enumerate()
            .map(|(k, &p)| non_incident_dist(rings, r, k, p))
            .collect();
        let skip = clear.iter().any(|&c| c < 2.0 * depth);
        clearances.push(clear);
        skipped.push(skip);
    }

    let mut inner: Vec<Vec<P2>> = Vec::with_capacity(rings.len());
    for (r, ring) in rings.iter().enumerate() {
        let n = ring.uv.len();
        if skipped[r] {
            inner.push(ring.uv.clone());
            continue;
        }
        let depth = depths[r];
        let side = material_side(ring, depth, &material);
        let normals: Vec<P2> = (0..n)
            .map(|k| edge_normal(ring.uv[k], ring.uv[(k + 1) % n], side as f64))
            .collect();
        // One depth per ring keeps the row quads close to rectangles; the smallest clamped clearance sets it.
        let mut min_clear = f64::INFINITY;
        for &c in &clearances[r] {
            min_clear = js_min(min_clear, WEB_SHARE * c);
        }
        let ring_depth = js_min(depth, min_clear);
        if ring_depth <= EPS {
            return Err(());
        }
        let mut points: Vec<P2> = Vec::with_capacity(n);
        for k in 0..n {
            let n_prev = normals[(k + n - 1) % n];
            let n_next = normals[k];
            let sum: P2 = [n_prev[0] + n_next[0], n_prev[1] + n_next[1]];
            let l = hypot2(sum[0], sum[1]);
            let v: P2 = if l <= EPS {
                n_next
            } else {
                [sum[0] / l, sum[1] / l]
            };
            let cos_v = js_max(v[0] * n_next[0] + v[1] * n_next[1], 0.5);
            let p = ring.uv[k];
            points.push([
                p[0] + (ring_depth * v[0]) / cos_v,
                p[1] + (ring_depth * v[1]) / cos_v,
            ]);
        }
        inner.push(points);
    }

    // Every inner point must lie in the material and clear the boundary it does not belong to.
    for (r, ring) in rings.iter().enumerate() {
        if skipped[r] {
            continue;
        }
        let pts = &inner[r];
        let n = ring.uv.len();
        for k in 0..n {
            let q = pts[k];
            let dk = dist(q, ring.uv[k]);
            if !material(q) || non_incident_dist(rings, r, k, q) < ROW_CLEAR * dk {
                return Err(());
            }
            if !convex_quad([ring.uv[k], ring.uv[(k + 1) % n], pts[(k + 1) % n], q]) {
                return Err(());
            }
        }
    }

    let mut segments: Vec<(P2, P2)> = Vec::new();
    for (r, ring) in rings.iter().enumerate() {
        let n = ring.uv.len();
        let pts = &inner[r];
        for k in 0..n {
            segments.push((ring.uv[k], ring.uv[(k + 1) % n]));
            segments.push((pts[k], pts[(k + 1) % n]));
        }
    }
    for i in 0..segments.len() {
        let (sa, sb) = segments[i];
        for &(ta, tb) in &segments[(i + 1)..] {
            if crosses(sa, sb, ta, tb) {
                return Err(());
            }
        }
    }

    Ok(RowFront { inner, skipped })
}

/// Distance from point `p` to the nearest boundary segment not incident to vertex `k` of ring `r`.
fn non_incident_dist(rings: &[TrimRing], r: usize, k: usize, p: P2) -> f64 {
    let mut best = f64::INFINITY;
    for (s, ring) in rings.iter().enumerate() {
        let m = ring.uv.len();
        for j in 0..m {
            if s == r && (j == k || (j + 1) % m == k) {
                continue;
            }
            best = js_min(best, seg_dist(p, ring.uv[j], ring.uv[(j + 1) % m]));
        }
    }
    best
}

/// Sign (`+1` or `-1`) of the edge normal that points into the material, probed on the first edge.
fn material_side<F: Fn(P2) -> bool>(ring: &TrimRing, depth: f64, material: &F) -> i8 {
    let a = ring.uv[0];
    let b = ring.uv[1];
    let n = edge_normal(a, b, 1.0);
    let m: P2 = [(a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5];
    let probe = 0.05 * depth;
    if material([m[0] + n[0] * probe, m[1] + n[1] * probe]) {
        return 1;
    }
    if material([m[0] - n[0] * probe, m[1] - n[1] * probe]) {
        return -1;
    }
    0
}

#[inline]
fn edge_normal(a: P2, b: P2, side: f64) -> P2 {
    let dx = b[0] - a[0];
    let dy = b[1] - a[1];
    let l = hypot2(dx, dy);
    let l = if l == 0.0 { 1.0 } else { l };
    [(-dy / l) * side, (dx / l) * side]
}

fn convex_quad(q: [P2; 4]) -> bool {
    let mut sign: i8 = 0;
    for i in 0..4 {
        let a = q[i];
        let b = q[(i + 1) % 4];
        let c = q[(i + 2) % 4];
        let cross = (b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]);
        if cross.abs() <= EPS {
            return false;
        }
        let s: i8 = if cross > 0.0 { 1 } else { -1 };
        if sign == 0 {
            sign = s;
        } else if s != sign {
            return false;
        }
    }
    true
}

#[inline]
fn dist(a: P2, b: P2) -> f64 {
    hypot2(a[0] - b[0], a[1] - b[1])
}

fn seg_dist(p: P2, a: P2, b: P2) -> f64 {
    let dx = b[0] - a[0];
    let dy = b[1] - a[1];
    let len2 = dx * dx + dy * dy;
    let t = if len2 <= EPS {
        0.0
    } else {
        js_min(1.0, js_max(0.0, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2))
    };
    hypot2(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy))
}

#[inline]
fn crosses(a: P2, b: P2, c: P2, d: P2) -> bool {
    let o1 = orient(a, b, c);
    let o2 = orient(a, b, d);
    let o3 = orient(c, d, a);
    let o4 = orient(c, d, b);
    o1 * o2 < 0 && o3 * o4 < 0
}

#[inline]
fn orient(a: P2, b: P2, c: P2) -> i8 {
    let v = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
    if v.abs() <= EPS {
        0
    } else if v > 0.0 {
        1
    } else {
        -1
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::brep::surfaces::make_frame;
    use crate::brep::vec::TWO_PI;
    use crate::dmath::{cos, sin};
    use crate::nurbs::types::NurbsSurface;
    use crate::quad::quality::diagonal_jacobian;

    struct VecHost {
        pts: Vec<P3>,
    }

    impl VecHost {
        fn new() -> Self {
            Self { pts: Vec::new() }
        }

        fn add_ring(&mut self, surface: &Surface, uv: Vec<P2>) -> TrimRing {
            let mut ids = Vec::with_capacity(uv.len());
            for &p in &uv {
                let id = self.pts.len() as i32;
                self.pts.push(surface_point(surface, p[0], p[1]));
                ids.push(id);
            }
            TrimRing { uv, ids }
        }
    }

    impl PatchHost for VecHost {
        fn position(&self, id: i32) -> P3 {
            self.pts[id as usize]
        }

        fn vertex(&mut self, p: P3) -> i32 {
            let id = self.pts.len() as i32;
            self.pts.push(p);
            id
        }
    }

    fn square_uv(x0: f64, y0: f64, size: f64, n: usize, ccw: bool) -> Vec<P2> {
        let mut out = Vec::with_capacity(4 * n);
        for i in 0..n {
            out.push([x0 + (size * (i as f64)) / (n as f64), y0]);
        }
        for i in 0..n {
            out.push([x0 + size, y0 + (size * (i as f64)) / (n as f64)]);
        }
        for i in 0..n {
            out.push([x0 + size - (size * (i as f64)) / (n as f64), y0 + size]);
        }
        for i in 0..n {
            out.push([x0, y0 + size - (size * (i as f64)) / (n as f64)]);
        }
        if !ccw {
            out.reverse();
        }
        out
    }

    fn circle_uv(cx: f64, cy: f64, r: f64, n: usize, ccw: bool) -> Vec<P2> {
        (0..n)
            .map(|i| {
                let k = if ccw { i } else { n - i };
                let a = ((k as f64) / (n as f64)) * TWO_PI;
                [cx + r * cos(a), cy + r * sin(a)]
            })
            .collect()
    }

    fn flat_plane() -> Surface {
        Surface::Plane {
            frame: make_frame([0.0; 3], [0.0, 0.0, 1.0], Some([1.0, 0.0, 0.0])),
        }
    }

    #[test]
    fn row_front_inner_places_rows_skips_thin_webs_and_fails_on_degenerate() {
        let outer = TrimRing {
            uv: square_uv(0.0, 0.0, 1.0, 4, true),
            ids: (0..16).collect(),
        };
        let centred_hole = TrimRing {
            uv: square_uv(0.4, 0.4, 0.2, 4, false),
            ids: (16..32).collect(),
        };
        let res = row_front_inner(&[outer.clone(), centred_hole]).expect("centred hole rows");
        assert_eq!(res.skipped, vec![false, false]);
        assert_eq!(res.inner[0].len(), 16);
        assert_eq!(res.inner[1].len(), 16);

        // Hole very close to outer edge -> skipped (thin web < 2 rows)
        let close_uv = square_uv(0.02, 0.4, 0.2, 4, false);
        let close_hole = TrimRing {
            uv: close_uv.clone(),
            ids: (16..32).collect(),
        };
        let res_thin = row_front_inner(&[outer, close_hole]).expect("thin web skipped");
        assert!(res_thin.skipped[1]);
        assert_eq!(res_thin.inner[1], close_uv);

        // Zero-length edge -> fails closed
        let deg = TrimRing {
            uv: vec![[0.0, 0.0], [0.0, 0.0], [1.0, 0.0], [1.0, 1.0]],
            ids: vec![0, 1, 2, 3],
        };
        assert!(row_front_inner(&[deg]).is_err());
        assert!(row_front_inner(&[]).is_err());
    }

    #[test]
    fn quadrangulate_trimmed_planar_with_hole_row_front_and_strict() {
        let plane = flat_plane();
        let mut host = VecHost::new();
        let outer = host.add_ring(&plane, square_uv(0.0, 0.0, 2.0, 6, true));
        let hole = host.add_ring(&plane, circle_uv(1.0, 1.0, 0.35, 12, false));

        // Row-front mode produces boundary rows + matched all-quad interior.
        let rf = quadrangulate_trimmed(
            &plane,
            &[outer.clone(), hole.clone()],
            &mut host,
            &TrimmedQuadOptions {
                row_front: true,
                ..Default::default()
            },
        )
        .expect("row-front quadrangulation");
        assert!(rf.row_quad_count == 24 + 12);
        assert!(rf.quads.len() > rf.row_quad_count);
        assert!(rf.singles.is_empty());
        assert!(!rf.split3);
        for q in &rf.quads {
            let pts: Vec<P3> = q.iter().map(|&v| host.position(v)).collect();
            let sj = diagonal_jacobian(&pts);
            assert!(sj > 0.05, "degenerate quad SJ={sj}");
        }

        // Odd total boundary count fails closed with OddRingCount.
        let odd_outer = host.add_ring(&plane, circle_uv(0.0, 0.0, 1.0, 9, true));
        let err = quadrangulate_trimmed(
            &plane,
            &[odd_outer],
            &mut host,
            &TrimmedQuadOptions::default(),
        )
        .unwrap_err();
        assert_eq!(err, TrimmedQuadFailure::OddRingCount { count: 9 });
    }

    #[test]
    fn quadrangulate_trimmed_curved_nurbs_patch_with_custom_pair_cost() {
        let nurbs = Surface::Nurbs(NurbsSurface {
            degree_u: 2,
            degree_v: 2,
            nu: 3,
            nv: 3,
            points: vec![
                [0.0, 0.0, 0.0],
                [0.0, 1.0, 0.25],
                [0.0, 2.0, 0.0],
                [1.0, 0.0, 0.25],
                [1.0, 1.0, 0.7],
                [1.0, 2.0, 0.25],
                [2.0, 0.0, 0.0],
                [2.0, 1.0, 0.25],
                [2.0, 2.0, 0.0],
            ],
            weights: None,
            knots_u: vec![0.0, 0.0, 0.0, 1.0, 1.0, 1.0],
            knots_v: vec![0.0, 0.0, 0.0, 1.0, 1.0, 1.0],
        });
        let mut host_a = VecHost::new();
        let outer_a = host_a.add_ring(&nurbs, square_uv(0.0, 0.0, 1.0, 4, true));
        let hole_a = host_a.add_ring(&nurbs, circle_uv(0.5, 0.5, 0.18, 8, false));

        // Custom pair_cost that penalizes horizontal vs diagonal edges to verify zero-FFI callback invocation.
        let calls = std::cell::Cell::new(0usize);
        let cost_fn = |corners: &[P3; 4]| -> f64 {
            calls.set(calls.get() + 1);
            let mut sum = 0.0;
            for k in 0..4 {
                let e = sub3(corners[(k + 1) % 4], corners[k]);
                let l = len3(e);
                if l > 0.0 {
                    sum += (e[0] / l).abs().min((e[1] / l).abs());
                }
            }
            sum * 0.25
        };

        let guided = quadrangulate_trimmed(
            &nurbs,
            &[outer_a, hole_a],
            &mut host_a,
            &TrimmedQuadOptions {
                angle: PI / 10.0,
                spacing: Some(0.3),
                dominant: true,
                pair_cost: Some(&cost_fn),
                ..Default::default()
            },
        )
        .expect("curved NURBS patch with custom pair_cost");

        assert!(calls.get() > 0, "custom pair_cost callback was never invoked");
        assert!(!guided.quads.is_empty());
        assert_eq!(guided.pairs * 2 + guided.singles.len(), guided.triangles);
    }

    #[test]
    fn quadrangulate_trimmed_dominant_penalty_and_split3_fallbacks() {
        let plane = flat_plane();

        // Construct a narrow diamond/notch where strict matching may leave triangles or fail,
        // and verify dominant mode, penalty mode, and split-3 fallback all behave deterministically.
        let mut host = VecHost::new();
        let outer = host.add_ring(&plane, square_uv(0.0, 0.0, 4.0, 4, true));
        let hole = host.add_ring(&plane, circle_uv(2.0, 2.0, 0.4, 8, false));

        // Dominant mode with SJ floor
        let dom = quadrangulate_trimmed(
            &plane,
            &[outer.clone(), hole.clone()],
            &mut host,
            &TrimmedQuadOptions {
                dominant: true,
                dominant_sj_floor: true,
                ..Default::default()
            },
        )
        .expect("dominant mode with SJ floor");
        assert_eq!(dom.pairs * 2 + dom.singles.len(), dom.triangles);
        for q in &dom.quads {
            let pts: Vec<P3> = q.iter().map(|&v| host.position(v)).collect();
            assert!(diagonal_jacobian(&pts) >= SJ_FLOOR - 1e-6);
        }

        // Penalty mode covers every triangle with zero singles
        let pen = quadrangulate_trimmed(
            &plane,
            &[outer.clone(), hole.clone()],
            &mut host,
            &TrimmedQuadOptions {
                penalty: true,
                ..Default::default()
            },
        )
        .expect("penalty mode");
        assert!(pen.singles.is_empty());
        assert_eq!(pen.pairs * 2, pen.triangles);

        // Force no-perfect-matching with sj_floor on an eccentric annulus (16 samples each so halving stays simple)
        // -> split-3 fallback takes over!
        let mut host_s3 = VecHost::new();
        let outer_s3 = host_s3.add_ring(&plane, square_uv(0.0, 0.0, 2.0, 4, true));
        let hole_s3 = host_s3.add_ring(&plane, circle_uv(1.0, 1.0, 0.35, 16, false));
        let strict_res = quadrangulate_trimmed(
            &plane,
            &[outer_s3.clone(), hole_s3.clone()],
            &mut host_s3,
            &TrimmedQuadOptions {
                sj_floor: true,
                ..Default::default()
            },
        );
        // Even if strict fails with NoPerfectMatching, split-3 succeeds all-quad!
        let s3 = quadrangulate_trimmed(
            &plane,
            &[outer_s3, hole_s3],
            &mut host_s3,
            &TrimmedQuadOptions {
                sj_floor: true,
                fallback: Some(TrimmedQuadFallback::Split3),
                ..Default::default()
            },
        )
        .expect("split-3 fallback");
        assert!(!s3.quads.is_empty());
        assert!(s3.singles.is_empty());
        if strict_res == Err(TrimmedQuadFailure::NoPerfectMatching) {
            assert!(s3.split3);
            assert!(!s3.owned.is_empty());
            assert_eq!(s3.quads.len() % 3, 0);
        }

        // Direct test of split_three_even parity check and all-quad output
        let mut host_direct = VecHost::new();
        let o_even = host_direct.add_ring(&plane, square_uv(0.0, 0.0, 2.0, 4, true));
        let h_even = host_direct.add_ring(&plane, square_uv(0.7, 0.7, 0.6, 2, false));
        let direct = split_three_even(
            &plane,
            &[o_even, h_even],
            &mut host_direct,
            &TrimmedQuadOptions::default(),
        )
        .expect("direct split_three_even");
        assert!(direct.split3);
        assert!(!direct.quads.is_empty());
        assert_eq!(direct.quads.len() % 3, 0);
        assert!(!direct.owned.is_empty());

        let o_odd = host_direct.add_ring(&plane, circle_uv(0.0, 0.0, 2.0, 5, true));
        let h_odd = host_direct.add_ring(&plane, circle_uv(0.0, 0.0, 0.5, 5, false));
        assert_eq!(
            split_three_even(
                &plane,
                &[o_odd, h_odd],
                &mut host_direct,
                &TrimmedQuadOptions::default(),
            ),
            Err(TrimmedQuadFailure::Split3Parity)
        );
    }

    #[test]
    fn split_fold_handles_planar_dart_and_matching_cap_fails_closed() {
        // Non-convex dart in XY plane: corner 2 at (0.5, 0.2, 0) is reflex.
        // Splitting a planar quad along a diagonal with one interior point yields a collinear
        // diagonal point (best score 0, convex = false -> counted in unresolved).
        let dart: [P3; 4] = [
            [0.0, 0.0, 0.0],
            [1.0, 0.0, 0.0],
            [0.5, 0.2, 0.0],
            [0.5, 1.0, 0.0],
        ];
        let normal: P3 = [0.0, 0.0, 1.0];
        assert!(!convex_about(&dart, normal));
        let split = split_fold(&dart, normal);
        assert!(!split.convex);
        let d = split.d;
        let q1 = [dart[d], dart[(d + 1) % 4], dart[(d + 2) % 4], split.g];
        let q2 = [dart[(d + 2) % 4], dart[(d + 3) % 4], dart[d], split.g];
        assert!(turn_score(&q1, normal) >= -1e-12);
        assert!(turn_score(&q2, normal) >= -1e-12);

        // Matching triangle cap fails closed with MatchingTooLarge
        let plane = flat_plane();
        let mut host = VecHost::new();
        let outer = host.add_ring(&plane, square_uv(0.0, 0.0, 2.0, 4, true));
        let err = quadrangulate_trimmed(
            &plane,
            &[outer],
            &mut host,
            &TrimmedQuadOptions {
                max_triangles: 2,
                ..Default::default()
            },
        )
        .unwrap_err();
        assert!(matches!(err, TrimmedQuadFailure::MatchingTooLarge { triangles } if triangles > 2));
    }
}
