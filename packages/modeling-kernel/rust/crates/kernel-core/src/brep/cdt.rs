//! Constrained Delaunay triangulation in the plane (`Cdt`, `incircle_certain`, `triangulate_rings`),
//! matching `@forgeax/engine-modeling`'s `src/brep/cdt.ts`.
//!
//! Orientation uses the exact adaptive predicate [`crate::ops::remesh_query::orient2d`];
//! incircle flips are taken only on a certain sign ([`incircle_certain`]), guaranteeing
//! termination of Lawson flipping without needing an exact incircle fallback.

use std::collections::VecDeque;

use crate::brep::vec::P2;
use crate::ops::remesh_query::orient2d;

/// `2^-53`, the unit roundoff of f64.
const EPSILON: f64 = 1.1102230246251565e-16;
/// Shewchuk's first-stage incircle error bound (Robust Adaptive Floating-Point Geometric Predicates, 1997).
const ICC_ERR_BOUND: f64 = (10.0 + 96.0 * EPSILON) * EPSILON;

const SUPER: usize = 3;
const WALK_LIMIT: usize = 4096;

/// Offset of user vertex indices in a [`Cdt`] (the three super-triangle vertices come first).
pub const CDT_FIRST_VERTEX: usize = SUPER;

/// Positive when `d` lies certainly inside the circle through the counter-clockwise `a, b, c`,
/// `0.0` when the float filter cannot decide. A flip taken only on a certain sign is an exact
/// Delaunay improvement, so Lawson flipping terminates; an undecided pair is left as it is
/// (a near-cocircular, valid triangulation).
pub fn incircle_certain(a: P2, b: P2, c: P2, d: P2) -> f64 {
    let adx = a[0] - d[0];
    let ady = a[1] - d[1];
    let bdx = b[0] - d[0];
    let bdy = b[1] - d[1];
    let cdx = c[0] - d[0];
    let cdy = c[1] - d[1];
    let bdxcdy = bdx * cdy;
    let cdxbdy = cdx * bdy;
    let cdxady = cdx * ady;
    let adxcdy = adx * cdy;
    let adxbdy = adx * bdy;
    let bdxady = bdx * ady;
    let alift = adx * adx + ady * ady;
    let blift = bdx * bdx + bdy * bdy;
    let clift = cdx * cdx + cdy * cdy;
    let det =
        alift * (bdxcdy - cdxbdy) + blift * (cdxady - adxcdy) + clift * (adxbdy - bdxady);
    let permanent = (bdxcdy.abs() + cdxbdy.abs()) * alift
        + (cdxady.abs() + adxcdy.abs()) * blift
        + (adxbdy.abs() + bdxady.abs()) * clift;
    if det.abs() > ICC_ERR_BOUND * permanent {
        det
    } else {
        0.0
    }
}

/// Why a constrained triangulation could not be built; the caller reports it as a partial model.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CdtFailure {
    DuplicatePoint,
    PointOutside,
    PointOnConstraint,
    VertexOnSegment,
    SegmentsCross,
    RecoveryLimit,
    PointCap,
}

impl CdtFailure {
    /// Exact kebab-case string matching `CdtFailure` in `src/brep/cdt.ts`.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::DuplicatePoint => "duplicate-point",
            Self::PointOutside => "point-outside",
            Self::PointOnConstraint => "point-on-constraint",
            Self::VertexOnSegment => "vertex-on-segment",
            Self::SegmentsCross => "segments-cross",
            Self::RecoveryLimit => "recovery-limit",
            Self::PointCap => "point-cap",
        }
    }
}

/// Error returned when a CDT insertion or constraint recovery fails closed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CdtError {
    pub reason: CdtFailure,
    pub at: usize,
}

pub type CdtResult<T> = Result<T, CdtError>;

#[inline]
fn fail<T>(reason: CdtFailure, at: usize) -> CdtResult<T> {
    Err(CdtError { reason, at })
}

#[inline]
fn sign_i(x: f64) -> i32 {
    if x > 0.0 {
        1
    } else if x < 0.0 {
        -1
    } else {
        0
    }
}

struct LocateHit {
    t: usize,
    zeros: Vec<usize>,
}

struct FlipResult {
    t: usize,
    u: usize,
}

/// Constrained Delaunay triangulation in the plane. Triangles are stored as vertex triples with
/// per-edge neighbours (edge `k` of triangle `t` joins vertices `k` and `k+1`; its neighbour
/// shares it reversed) and per-edge constraint flags. Vertices `0..3` form an enclosing super
/// triangle; user vertices start at `3` (`CDT_FIRST_VERTEX`). Orientation is exact (`orient2d`);
/// incircle flips are taken only on a certain sign.
pub struct Cdt {
    pub xs: Vec<f64>,
    pub ys: Vec<f64>,
    tv: Vec<usize>,
    tn: Vec<i32>,
    tc: Vec<u8>,
    /// Region parity per triangle after `classify`: `1` inside the constraints, `0` outside.
    region: Vec<u8>,
    vt: Vec<i32>,
    last: usize,
    /// Triangles changed by the latest operation (split or flip), for incremental refinement.
    pub touched: Vec<usize>,
}

impl Cdt {
    /// An empty triangulation whose super triangle encloses `[lo, hi]` with a wide margin.
    pub fn new(lo: P2, hi: P2) -> Self {
        let mut cdt = Self {
            xs: Vec::new(),
            ys: Vec::new(),
            tv: Vec::new(),
            tn: Vec::new(),
            tc: Vec::new(),
            region: Vec::new(),
            vt: Vec::new(),
            last: 0,
            touched: Vec::new(),
        };
        let dx = hi[0] - lo[0];
        let dy = hi[1] - lo[1];
        let span = if dx.is_nan() || dy.is_nan() {
            f64::NAN
        } else {
            dx.max(dy).max(1e-12)
        };
        let cx = (lo[0] + hi[0]) * 0.5;
        let cy = (lo[1] + hi[1]) * 0.5;
        cdt.add_vertex(cx - 64.0 * span, cy - 32.0 * span);
        cdt.add_vertex(cx + 64.0 * span, cy - 32.0 * span);
        cdt.add_vertex(cx, cy + 64.0 * span);
        cdt.set_tri(0, 0, 1, 2, -1, -1, -1, 0, 0, 0);
        cdt
    }

    #[inline]
    pub fn vertex_count(&self) -> usize {
        self.xs.len()
    }

    #[inline]
    pub fn triangle_count(&self) -> usize {
        self.tv.len() / 3
    }

    #[inline]
    pub fn point(&self, v: usize) -> P2 {
        [self.xs[v], self.ys[v]]
    }

    #[inline]
    pub fn vertex_of(&self, t: usize, k: usize) -> usize {
        self.tv[3 * t + (k % 3)]
    }

    #[inline]
    pub fn neighbour(&self, t: usize, k: usize) -> i32 {
        self.tn[3 * t + (k % 3)]
    }

    #[inline]
    pub fn is_constrained(&self, t: usize, k: usize) -> bool {
        self.tc[3 * t + (k % 3)] == 1
    }

    #[inline]
    pub fn is_inside(&self, t: usize) -> bool {
        self.region[t] == 1
    }

    fn add_vertex(&mut self, x: f64, y: f64) -> usize {
        self.xs.push(x);
        self.ys.push(y);
        self.vt.push(-1);
        self.xs.len() - 1
    }

    #[inline]
    fn orient(&self, a: usize, b: usize, c: usize) -> f64 {
        orient2d(
            self.xs[a], self.ys[a], self.xs[b], self.ys[b], self.xs[c], self.ys[c],
        )
    }

    #[inline]
    fn orient_p(&self, a: usize, b: usize, p: P2) -> f64 {
        orient2d(self.xs[a], self.ys[a], self.xs[b], self.ys[b], p[0], p[1])
    }

    #[allow(clippy::too_many_arguments)]
    fn set_tri(
        &mut self,
        t: usize,
        a: usize,
        b: usize,
        c: usize,
        n0: i32,
        n1: i32,
        n2: i32,
        c0: u8,
        c1: u8,
        c2: u8,
    ) {
        let o = 3 * t;
        if o + 3 > self.tv.len() {
            self.tv.resize(o + 3, 0);
            self.tn.resize(o + 3, -1);
            self.tc.resize(o + 3, 0);
        }
        if self.region.len() <= t {
            self.region.resize(t + 1, 0);
        }
        self.tv[o] = a;
        self.tv[o + 1] = b;
        self.tv[o + 2] = c;
        self.tn[o] = n0;
        self.tn[o + 1] = n1;
        self.tn[o + 2] = n2;
        self.tc[o] = c0;
        self.tc[o + 1] = c1;
        self.tc[o + 2] = c2;
        let ti = t as i32;
        self.vt[a] = ti;
        self.vt[b] = ti;
        self.vt[c] = ti;
        self.touched.push(t);
    }

    /// Points the neighbour `n` (which holds edge `b -> a`) back at `t`.
    fn relink(&mut self, n: i32, a: usize, b: usize, t: usize) {
        if n < 0 {
            return;
        }
        let nu = n as usize;
        for k in 0..3 {
            if self.vertex_of(nu, k) == b && self.vertex_of(nu, k + 1) == a {
                self.tn[3 * nu + k] = t as i32;
                return;
            }
        }
    }

    fn edge_index(&self, t: usize, a: usize, b: usize) -> Option<usize> {
        for k in 0..3 {
            if self.vertex_of(t, k) == a && self.vertex_of(t, k + 1) == b {
                return Some(k);
            }
        }
        None
    }

    /// Finds the triangle and slot holding the directed edge `a -> b`, rotating around `a`.
    fn find_edge(&self, a: usize, b: usize) -> Option<(usize, usize)> {
        let start = self.vt[a];
        let mut t = start;
        for _ in 0..4096 {
            if t < 0 {
                break;
            }
            let tu = t as usize;
            let i = (0..3).find(|&k| self.vertex_of(tu, k) == a)?;
            if self.vertex_of(tu, i + 1) == b {
                return Some((tu, i));
            }
            t = self.neighbour(tu, i + 2);
            if t == start {
                break;
            }
        }
        // A vertex on the super-triangle hull has an open fan; rotate the other way to cover it.
        t = start;
        for _ in 0..4096 {
            if t < 0 {
                break;
            }
            let tu = t as usize;
            let i = (0..3).find(|&k| self.vertex_of(tu, k) == a)?;
            if self.vertex_of(tu, i + 1) == b {
                return Some((tu, i));
            }
            t = self.neighbour(tu, i);
            if t == start {
                break;
            }
        }
        None
    }

    /// Triangle containing `p` (on its boundary allowed): a remembering visibility walk, then a scan.
    fn locate(&self, p: P2, from: usize) -> Option<LocateHit> {
        let mut t = from;
        for step in 0..WALK_LIMIT {
            let mut moved = false;
            let mut zeros = Vec::new();
            for j in 0..3 {
                let k = (j + step) % 3;
                let o = self.orient_p(self.vertex_of(t, k), self.vertex_of(t, k + 1), p);
                if o < 0.0 {
                    let n = self.neighbour(t, k);
                    if n < 0 {
                        return None;
                    }
                    t = n as usize;
                    moved = true;
                    break;
                }
                if o == 0.0 {
                    zeros.push(k);
                }
            }
            if !moved {
                return Some(LocateHit { t, zeros });
            }
        }
        for s in 0..self.triangle_count() {
            let mut zeros = Vec::new();
            let mut inside = true;
            for k in 0..3 {
                let o = self.orient_p(self.vertex_of(s, k), self.vertex_of(s, k + 1), p);
                if o < 0.0 {
                    inside = false;
                    break;
                } else if o == 0.0 {
                    zeros.push(k);
                }
            }
            if inside {
                return Some(LocateHit { t: s, zeros });
            }
        }
        None
    }

    /// Inserts `p` and restores the (constrained) Delaunay property around it.
    pub fn insert(&mut self, p: P2) -> CdtResult<usize> {
        self.insert_where(p, self.last, false)
    }

    /// Inserts `p` starting the visibility walk at triangle `from`.
    pub fn insert_from(&mut self, p: P2, from: usize) -> CdtResult<usize> {
        self.insert_where(p, from, false)
    }

    /// Inserts `p` only when it lies in an inside triangle (after `classify`);
    /// refinement never leaves the region.
    pub fn insert_inside(&mut self, p: P2, from: Option<usize>) -> CdtResult<usize> {
        self.insert_where(p, from.unwrap_or(self.last), true)
    }

    fn insert_where(&mut self, p: P2, from: usize, inside: bool) -> CdtResult<usize> {
        let at = self.xs.len();
        if !(p[0].is_finite() && p[1].is_finite()) {
            return fail(CdtFailure::PointOutside, at);
        }
        let start = if from < self.triangle_count() { from } else { 0 };
        let Some(loc) = self.locate(p, start) else {
            return fail(CdtFailure::PointOutside, at);
        };
        if inside && !self.is_inside(loc.t) {
            return fail(CdtFailure::PointOutside, at);
        }
        if inside && self.encroaches(loc.t, p) {
            return fail(CdtFailure::PointOnConstraint, at);
        }
        if loc.zeros.len() >= 2 {
            return fail(CdtFailure::DuplicatePoint, at);
        }
        let edge = loc.zeros.first().copied();
        if let Some(edge_k) = edge {
            if self.is_constrained(loc.t, edge_k) {
                return fail(CdtFailure::PointOnConstraint, at);
            }
            let nb = self.neighbour(loc.t, edge_k);
            if nb < 0 {
                return fail(CdtFailure::PointOutside, at);
            }
            if inside && !self.is_inside(nb as usize) {
                return fail(CdtFailure::PointOutside, at);
            }
        }
        self.touched.clear();
        let v = self.add_vertex(p[0], p[1]);
        let mut stack: Vec<(usize, usize)> = Vec::new();
        match edge {
            None => {
                let reg = self.region[loc.t];
                self.split3(loc.t, v, reg, &mut stack);
            }
            Some(edge_k) => {
                self.split_edge(loc.t, edge_k, v, &mut stack);
            }
        }
        self.legalize(&mut stack);
        self.last = self.vt[v] as usize;
        Ok(v)
    }

    /// Whether `p` lies inside the diametral circle of a constrained edge of `t` or of its
    /// neighbours. Boundary segments are never split, so a refinement point there could only
    /// start a cascade of ever thinner triangles against the segment (Ruppert 1995 splits the
    /// segment instead).
    fn encroaches(&self, t: usize, p: P2) -> bool {
        let near = [
            t as i32,
            self.neighbour(t, 0),
            self.neighbour(t, 1),
            self.neighbour(t, 2),
        ];
        for s in near {
            if s < 0 {
                continue;
            }
            let su = s as usize;
            for k in 0..3 {
                if !self.is_constrained(su, k) {
                    continue;
                }
                let a = self.point(self.vertex_of(su, k));
                let b = self.point(self.vertex_of(su, k + 1));
                if (a[0] - p[0]) * (b[0] - p[0]) + (a[1] - p[1]) * (b[1] - p[1]) < 0.0 {
                    return true;
                }
            }
        }
        false
    }

    fn split3(&mut self, t: usize, p: usize, inside: u8, stack: &mut Vec<(usize, usize)>) {
        let a = self.vertex_of(t, 0);
        let b = self.vertex_of(t, 1);
        let c = self.vertex_of(t, 2);
        let n0 = self.neighbour(t, 0);
        let n1 = self.neighbour(t, 1);
        let n2 = self.neighbour(t, 2);
        let c0 = self.tc[3 * t];
        let c1 = self.tc[3 * t + 1];
        let c2 = self.tc[3 * t + 2];
        let t1 = self.triangle_count();
        let t2 = t1 + 1;
        if self.region.len() <= t2 {
            self.region.resize(t2 + 1, 0);
        }
        self.region[t1] = inside;
        self.region[t2] = inside;
        self.set_tri(t, a, b, p, n0, t1 as i32, t2 as i32, c0, 0, 0);
        self.set_tri(t1, b, c, p, n1, t2 as i32, t as i32, c1, 0, 0);
        self.set_tri(t2, c, a, p, n2, t as i32, t1 as i32, c2, 0, 0);
        self.relink(n1, b, c, t1);
        self.relink(n2, c, a, t2);
        stack.push((t, 0));
        stack.push((t1, 0));
        stack.push((t2, 0));
    }

    fn split_edge(&mut self, t: usize, k: usize, p: usize, stack: &mut Vec<(usize, usize)>) {
        let a = self.vertex_of(t, k);
        let b = self.vertex_of(t, k + 1);
        let c = self.vertex_of(t, k + 2);
        let u = self.neighbour(t, k) as usize;
        let j = self.edge_index(u, b, a).expect("reverse edge in neighbour");
        let d = self.vertex_of(u, j + 2);
        let nbc = self.neighbour(t, k + 1);
        let nca = self.neighbour(t, k + 2);
        let fbc = self.tc[3 * t + ((k + 1) % 3)];
        let fca = self.tc[3 * t + ((k + 2) % 3)];
        let nad = self.neighbour(u, j + 1);
        let ndb = self.neighbour(u, j + 2);
        let fad = self.tc[3 * u + ((j + 1) % 3)];
        let fdb = self.tc[3 * u + ((j + 2) % 3)];
        let t1 = self.triangle_count();
        let t3 = t1 + 1;
        let rt = self.region[t];
        let ru = self.region[u];
        if self.region.len() <= t3 {
            self.region.resize(t3 + 1, 0);
        }
        self.region[t1] = rt;
        self.region[t3] = ru;
        self.set_tri(t, a, p, c, t3 as i32, t1 as i32, nca, 0, 0, fca);
        self.set_tri(t1, p, b, c, u as i32, nbc, t as i32, 0, fbc, 0);
        self.set_tri(u, b, p, d, t1 as i32, t3 as i32, ndb, 0, 0, fdb);
        self.set_tri(t3, p, a, d, t as i32, nad, u as i32, 0, fad, 0);
        self.relink(nbc, b, c, t1);
        self.relink(nad, a, d, t3);
        stack.push((t, 2));
        stack.push((t1, 1));
        stack.push((u, 2));
        stack.push((t3, 1));
    }

    /// Flips edge `k` of `t` (`a -> b`, apex `c`) with its neighbour (apex `d`) into diagonal `c - d`.
    fn flip(&mut self, t: usize, k: usize) -> FlipResult {
        let a = self.vertex_of(t, k);
        let b = self.vertex_of(t, k + 1);
        let c = self.vertex_of(t, k + 2);
        let u = self.neighbour(t, k) as usize;
        let j = self.edge_index(u, b, a).expect("reverse edge in neighbour");
        let d = self.vertex_of(u, j + 2);
        let nbc = self.neighbour(t, k + 1);
        let nca = self.neighbour(t, k + 2);
        let fbc = self.tc[3 * t + ((k + 1) % 3)];
        let fca = self.tc[3 * t + ((k + 2) % 3)];
        let nad = self.neighbour(u, j + 1);
        let ndb = self.neighbour(u, j + 2);
        let fad = self.tc[3 * u + ((j + 1) % 3)];
        let fdb = self.tc[3 * u + ((j + 2) % 3)];
        self.set_tri(t, a, d, c, nad, u as i32, nca, fad, 0, fca);
        self.set_tri(u, d, b, c, ndb, nbc, t as i32, fdb, fbc, 0);
        self.relink(nad, a, d, t);
        self.relink(nbc, b, c, u);
        FlipResult { t, u }
    }

    /// Lawson flips over `(triangle, edge)` pairs whose apex is the vertex just inserted.
    fn legalize(&mut self, stack: &mut Vec<(usize, usize)>) {
        let mut guard = 0usize;
        while let Some((t, k)) = stack.pop() {
            if guard >= (1usize << 22) {
                break;
            }
            guard += 1;
            if self.is_constrained(t, k) {
                continue;
            }
            let u = self.neighbour(t, k);
            if u < 0 {
                continue;
            }
            let uu = u as usize;
            let a = self.vertex_of(t, k);
            let b = self.vertex_of(t, k + 1);
            let c = self.vertex_of(t, k + 2);
            let Some(j) = self.edge_index(uu, b, a) else {
                continue;
            };
            let d = self.vertex_of(uu, j + 2);
            if incircle_certain(self.point(a), self.point(b), self.point(c), self.point(d)) <= 0.0
            {
                continue;
            }
            self.flip(t, k);
            // After the flip t = (a, d, c) and u = (d, b, c): their outer edges face the apex c.
            stack.push((t, 0));
            stack.push((uu, 0));
        }
    }

    /// Makes `a -> b` an edge and marks it constrained (Sloan 1993: flip the crossing edges
    /// while their quadrilateral is strictly convex, then restore Delaunay on the new edges
    /// that do not cross).
    pub fn constrain(&mut self, a: usize, b: usize) -> CdtResult<()> {
        let crossing = self.crossings(a, b)?;
        let qlen = crossing.len();
        let mut queue: VecDeque<(usize, usize)> = crossing.into();
        let mut fresh: Vec<(usize, usize)> = Vec::new();
        let mut guard = 0usize;
        let limit = 64 + 32 * qlen * qlen;
        while let Some((u, v)) = queue.pop_front() {
            if guard > limit {
                return fail(CdtFailure::RecoveryLimit, a);
            }
            guard += 1;
            let Some((et, ek)) = self.find_edge(u, v) else {
                return fail(CdtFailure::RecoveryLimit, a);
            };
            let c = self.vertex_of(et, ek + 2);
            let n = self.neighbour(et, ek);
            if n < 0 {
                return fail(CdtFailure::RecoveryLimit, a);
            }
            let nu = n as usize;
            let Some(j) = self.edge_index(nu, v, u) else {
                return fail(CdtFailure::RecoveryLimit, a);
            };
            let d = self.vertex_of(nu, j + 2);
            let su = sign_i(self.orient(c, d, u));
            let sv = sign_i(self.orient(c, d, v));
            if su * sv >= 0 {
                queue.push_back((u, v));
                continue;
            }
            self.flip(et, ek);
            let sc = sign_i(self.orient(a, b, c));
            let sd = sign_i(self.orient(a, b, d));
            if sc * sd < 0 {
                queue.push_back((c, d));
            } else {
                fresh.push((c, d));
            }
        }
        let Some((et, ek)) = self.find_edge(a, b) else {
            return fail(CdtFailure::RecoveryLimit, a);
        };
        self.mark_constrained(et, ek);
        let mut changed = true;
        let mut pass = 0usize;
        while changed && pass < 64 {
            changed = false;
            pass += 1;
            for &(c, d) in &fresh {
                let Some((ft, fk)) = self.find_edge(c, d) else {
                    continue;
                };
                if self.is_constrained(ft, fk) {
                    continue;
                }
                let n = self.neighbour(ft, fk);
                if n < 0 {
                    continue;
                }
                let nu = n as usize;
                let Some(j) = self.edge_index(nu, d, c) else {
                    continue;
                };
                let apex = self.vertex_of(ft, fk + 2);
                let opp = self.vertex_of(nu, j + 2);
                if incircle_certain(
                    self.point(c),
                    self.point(d),
                    self.point(apex),
                    self.point(opp),
                ) > 0.0
                {
                    let r = self.flip(ft, fk);
                    let mut stack = Vec::with_capacity(6);
                    for t in [r.t, r.u] {
                        for k in 0..3 {
                            stack.push((t, k));
                        }
                    }
                    self.legalize(&mut stack);
                    changed = true;
                }
            }
        }
        Ok(())
    }

    fn mark_constrained(&mut self, t: usize, k: usize) {
        self.tc[3 * t + k] = 1;
        let n = self.neighbour(t, k);
        if n >= 0 {
            let nu = n as usize;
            if let Some(j) = self.edge_index(nu, self.vertex_of(t, k + 1), self.vertex_of(t, k)) {
                self.tc[3 * nu + j] = 1;
            }
        }
    }

    /// Edges crossed by the open segment `a -> b`, each stored with its right end first.
    fn crossings(&self, a: usize, b: usize) -> CdtResult<Vec<(usize, usize)>> {
        let mut out = Vec::new();
        let start = self.vt[a];
        let mut t = start;
        let mut found: Option<(usize, usize)> = None;
        for _ in 0..4096 {
            if t < 0 {
                break;
            }
            let tu = t as usize;
            let Some(i) = (0..3).find(|&k| self.vertex_of(tu, k) == a) else {
                break;
            };
            let p = self.vertex_of(tu, i + 1);
            let q = self.vertex_of(tu, i + 2);
            if p == b || q == b {
                return Ok(Vec::new());
            }
            let op = self.orient(a, p, b);
            let oq = self.orient(a, b, q);
            if op == 0.0 && self.ahead(a, p, b) {
                return fail(CdtFailure::VertexOnSegment, p);
            }
            if op > 0.0 && oq > 0.0 {
                found = Some((p, q));
                break;
            }
            t = self.neighbour(tu, i + 2);
            if t < 0 || t == start {
                break;
            }
        }
        let Some((mut p, mut q)) = found else {
            return fail(CdtFailure::VertexOnSegment, a);
        };
        for _ in 0..(1usize << 20) {
            let Some((et, ek)) = self.find_edge(p, q) else {
                return fail(CdtFailure::RecoveryLimit, a);
            };
            if self.is_constrained(et, ek) {
                return fail(CdtFailure::SegmentsCross, a);
            }
            out.push((p, q));
            let n = self.neighbour(et, ek);
            if n < 0 {
                return fail(CdtFailure::RecoveryLimit, a);
            }
            let nu = n as usize;
            let Some(j) = self.edge_index(nu, q, p) else {
                return fail(CdtFailure::RecoveryLimit, a);
            };
            let r = self.vertex_of(nu, j + 2);
            if r == b {
                return Ok(out);
            }
            let o = self.orient(a, b, r);
            if o == 0.0 {
                return fail(CdtFailure::VertexOnSegment, r);
            }
            if o > 0.0 {
                q = r;
            } else {
                p = r;
            }
        }
        fail(CdtFailure::RecoveryLimit, a)
    }

    /// Whether `p` lies on the ray `a -> b` before `b` (the caller knows `a, p, b` are collinear).
    fn ahead(&self, a: usize, p: usize, b: usize) -> bool {
        let dx = self.xs[b] - self.xs[a];
        let dy = self.ys[b] - self.ys[a];
        let px = self.xs[p] - self.xs[a];
        let py = self.ys[p] - self.ys[a];
        let t = px * dx + py * dy;
        t > 0.0 && t < dx * dx + dy * dy
    }

    /// Region parity by flood fill from the super triangle: crossing a constrained edge toggles
    /// it, so triangles inside an outer loop and outside its holes get `1`.
    pub fn classify(&mut self) {
        let n_tris = self.triangle_count();
        let mut level: Vec<i32> = vec![-1; n_tris];
        let start = self.vt[0];
        if start < 0 || (start as usize) >= n_tris {
            return;
        }
        let mut frontier = vec![start as usize];
        level[start as usize] = 0;
        let mut depth = 0i32;
        while !frontier.is_empty() {
            let mut next = Vec::new();
            let mut stack = frontier.clone();
            while let Some(t) = stack.pop() {
                for k in 0..3 {
                    let n = self.neighbour(t, k);
                    if n < 0 {
                        continue;
                    }
                    let nu = n as usize;
                    if level[nu] != -1 {
                        continue;
                    }
                    if self.is_constrained(t, k) {
                        next.push(nu);
                        continue;
                    }
                    level[nu] = depth;
                    stack.push(nu);
                }
            }
            frontier.clear();
            for nu in next {
                if level[nu] != -1 {
                    continue;
                }
                level[nu] = depth + 1;
                frontier.push(nu);
            }
            depth += 1;
        }
        for t in 0..n_tris {
            let touches_super = (0..3).any(|k| self.vertex_of(t, k) < SUPER);
            self.region[t] = if !touches_super && level[t] >= 0 && (level[t] & 1) == 1 {
                1
            } else {
                0
            };
        }
    }

    /// Inside triangles as counter-clockwise triples of user vertex indices (`vertex - 3`).
    pub fn triangles(&self) -> Vec<[usize; 3]> {
        let mut out = Vec::new();
        for t in 0..self.triangle_count() {
            if !self.is_inside(t) {
                continue;
            }
            out.push([
                self.vertex_of(t, 0) - SUPER,
                self.vertex_of(t, 1) - SUPER,
                self.vertex_of(t, 2) - SUPER,
            ]);
        }
        out
    }
}

/// Builds the constrained triangulation of closed rings (indices into `points`, each closed implicitly).
pub fn triangulate_rings<R: AsRef<[usize]>>(points: &[P2], rings: &[R]) -> CdtResult<Cdt> {
    let mut lo: P2 = [f64::INFINITY, f64::INFINITY];
    let mut hi: P2 = [f64::NEG_INFINITY, f64::NEG_INFINITY];
    for &p in points {
        lo = [lo[0].min(p[0]), lo[1].min(p[1])];
        hi = [hi[0].max(p[0]), hi[1].max(p[1])];
    }
    let mut cdt = Cdt::new(lo, hi);
    for (i, &p) in points.iter().enumerate() {
        if let Err(err) = cdt.insert(p) {
            return fail(err.reason, i);
        }
    }
    for ring_ref in rings {
        let ring = ring_ref.as_ref();
        for i in 0..ring.len() {
            let a = ring[i] + SUPER;
            let b = ring[(i + 1) % ring.len()] + SUPER;
            if let Err(err) = cdt.constrain(a, b) {
                return fail(err.reason, ring[i]);
            }
        }
    }
    cdt.classify();
    Ok(cdt)
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use super::*;
    use crate::brep::vec::TWO_PI;
    use crate::dmath::{cos, sin};

    fn area2(a: P2, b: P2, c: P2) -> f64 {
        (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])
    }

    fn ring_area(points: &[P2], ring: &[usize]) -> f64 {
        let mut s = 0.0;
        for i in 0..ring.len() {
            let p = points[ring[i]];
            let q = points[ring[(i + 1) % ring.len()]];
            s += p[0] * q[1] - q[0] * p[1];
        }
        s * 0.5
    }

    fn edge_uses(tris: &[[usize; 3]]) -> BTreeMap<(usize, usize), usize> {
        let mut uses = BTreeMap::new();
        for t in tris {
            for k in 0..3 {
                let a = t[k];
                let b = t[(k + 1) % 3];
                let key = if a < b { (a, b) } else { (b, a) };
                *uses.entry(key).or_insert(0) += 1;
            }
        }
        uses
    }

    struct Lcg(u32);
    impl Lcg {
        fn next(&mut self) -> f64 {
            self.0 = self.0.wrapping_mul(1664525).wrapping_add(1013904223);
            (self.0 as f64) / 4294967296.0
        }
    }

    fn star(rng: &mut Lcg, n: usize) -> Vec<P2> {
        let mut pts = Vec::with_capacity(n);
        for i in 0..n {
            let a = (TWO_PI * ((i as f64) + 0.3 * rng.next())) / (n as f64);
            let r = 0.15 + 0.85 * rng.next();
            pts.push([0.5 + 0.5 * r * cos(a), 0.5 + 0.5 * r * sin(a)]);
        }
        pts
    }

    #[test]
    fn incircle_certain_sign_inside_outside_cocircular() {
        let a: P2 = [1.0, 0.0];
        let b: P2 = [0.0, 1.0];
        let c: P2 = [-1.0, 0.0];
        assert!(incircle_certain(a, b, c, [0.0, 0.0]) > 0.0);
        assert!(incircle_certain(a, b, c, [2.0, 2.0]) < 0.0);
        assert_eq!(incircle_certain(a, b, c, [0.0, -1.0]), 0.0);
    }

    #[test]
    fn convex_square_and_square_with_multiple_holes() {
        // Convex square
        let sq = [[0.0, 0.0], [2.0, 0.0], [2.0, 2.0], [0.0, 2.0]];
        let cdt = triangulate_rings(&sq, &[vec![0, 1, 2, 3]]).unwrap();
        let tris = cdt.triangles();
        assert_eq!(tris.len(), 2);
        let total: f64 = tris.iter().map(|t| area2(sq[t[0]], sq[t[1]], sq[t[2]]) * 0.5).sum();
        assert!((total - 4.0).abs() < 1e-12);

        // Square with two holes
        let points: Vec<P2> = vec![
            [0.0, 0.0],
            [4.0, 0.0],
            [4.0, 2.0],
            [0.0, 2.0],
            // Hole 1: [0.5, 1.5] x [0.5, 1.5]
            [0.5, 0.5],
            [0.5, 1.5],
            [1.5, 1.5],
            [1.5, 0.5],
            // Hole 2: [2.5, 3.5] x [0.5, 1.5]
            [2.5, 0.5],
            [2.5, 1.5],
            [3.5, 1.5],
            [3.5, 0.5],
        ];
        let cdt = triangulate_rings(
            &points,
            &[vec![0, 1, 2, 3], vec![4, 5, 6, 7], vec![8, 9, 10, 11]],
        )
        .unwrap();
        let tris = cdt.triangles();
        let mut area = 0.0;
        for &[a, b, c] in &tris {
            let s = area2(points[a], points[b], points[c]);
            assert!(s > 0.0);
            area += s * 0.5;
        }
        assert!((area - (8.0 - 1.0 - 1.0)).abs() < 1e-12);
        let open = edge_uses(&tris).values().filter(|&&n| n == 1).count();
        assert_eq!(open, 12);
    }

    #[test]
    fn recovers_all_boundary_segments_of_200_random_star_polygons() {
        let mut rng = Lcg(7);
        let mut missing_in_delaunay = 0usize;
        for trial in 0..200 {
            let points = star(&mut rng, 9 + (trial % 12));
            let ring: Vec<usize> = (0..points.len()).collect();
            let cdt = triangulate_rings(&points, &[ring.clone()]).expect("star CDT");
            let tris = cdt.triangles();
            let uses = edge_uses(&tris);
            for i in 0..ring.len() {
                let a = i;
                let b = (i + 1) % ring.len();
                let key = if a < b { (a, b) } else { (b, a) };
                assert_eq!(uses.get(&key).copied(), Some(1));
            }
            let area: f64 = tris
                .iter()
                .map(|&[a, b, c]| area2(points[a], points[b], points[c]) * 0.5)
                .sum();
            assert!((area - ring_area(&points, &ring)).abs() < 1e-12);
            assert_eq!(tris.len(), points.len() - 2);

            let mut constrained_needed = false;
            for t in 0..cdt.triangle_count() {
                if constrained_needed {
                    break;
                }
                for k in 0..3 {
                    let n = cdt.neighbour(t, k);
                    if n < 0 || !cdt.is_constrained(t, k) {
                        continue;
                    }
                    let nu = n as usize;
                    let apex = cdt.vertex_of(t, k + 2);
                    let j = (0..3)
                        .find(|&m| cdt.vertex_of(nu, m) == cdt.vertex_of(t, k + 1))
                        .unwrap();
                    let opp = cdt.vertex_of(nu, j + 2);
                    if incircle_certain(
                        cdt.point(cdt.vertex_of(t, k)),
                        cdt.point(cdt.vertex_of(t, k + 1)),
                        cdt.point(apex),
                        cdt.point(opp),
                    ) > 0.0
                    {
                        constrained_needed = true;
                        break;
                    }
                }
            }
            if constrained_needed {
                missing_in_delaunay += 1;
            }
        }
        assert!(missing_in_delaunay > 20);
    }

    #[test]
    fn interior_unconstrained_edges_are_locally_delaunay() {
        let mut rng = Lcg(11);
        let mut points: Vec<P2> = vec![[0.0, 0.0], [1.0, 0.0], [1.0, 1.0], [0.0, 1.0]];
        for _ in 0..300 {
            points.push([0.02 + 0.96 * rng.next(), 0.02 + 0.96 * rng.next()]);
        }
        let cdt = triangulate_rings(&points, &[vec![0, 1, 2, 3]]).unwrap();
        let mut checked = 0usize;
        for t in 0..cdt.triangle_count() {
            if !cdt.is_inside(t) {
                continue;
            }
            for k in 0..3 {
                let n = cdt.neighbour(t, k);
                if n < 0 || cdt.is_constrained(t, k) || !cdt.is_inside(n as usize) {
                    continue;
                }
                let nu = n as usize;
                let a = cdt.vertex_of(t, k);
                let b = cdt.vertex_of(t, k + 1);
                let j = (0..3).find(|&m| cdt.vertex_of(nu, m) == b).unwrap();
                let opp = cdt.vertex_of(nu, j + 2);
                assert!(
                    incircle_certain(
                        cdt.point(a),
                        cdt.point(b),
                        cdt.point(cdt.vertex_of(t, k + 2)),
                        cdt.point(opp),
                    ) <= 0.0
                );
                checked += 1;
            }
        }
        assert!(checked > 1000);
        assert_eq!(cdt.triangles().len(), 2 * points.len() - 4 - 2);
    }

    #[test]
    fn fails_closed_on_duplicate_crossing_and_collinear_vertex() {
        // Duplicate point
        let err = triangulate_rings(
            &[[0.0, 0.0], [1.0, 0.0], [1.0, 0.0], [0.0, 1.0]],
            &[vec![0, 1, 2, 3]],
        )
        .err()
        .unwrap();
        assert_eq!(err, CdtError { reason: CdtFailure::DuplicatePoint, at: 2 });

        // Crossing rings
        let err = triangulate_rings(
            &[
                [0.0, 0.0],
                [1.0, 0.0],
                [1.0, 1.0],
                [0.0, 1.0],
                [0.5, 0.5],
                [1.5, 0.4],
                [1.5, 0.6],
            ],
            &[vec![0, 1, 2, 3], vec![4, 5, 6]],
        )
        .err()
        .unwrap();
        assert!(matches!(
            err.reason,
            CdtFailure::SegmentsCross | CdtFailure::VertexOnSegment
        ));

        // Collinear vertex on another segment
        let err = triangulate_rings(
            &[
                [0.0, 0.0],
                [1.0, 0.0],
                [1.0, 1.0],
                [0.0, 1.0],
                [0.5, 0.0],
                [0.5, 0.5],
                [0.7, 0.5],
            ],
            &[vec![0, 1, 2, 3], vec![4, 5, 6]],
        )
        .err()
        .unwrap();
        assert_eq!(err.reason, CdtFailure::VertexOnSegment);
    }
}
