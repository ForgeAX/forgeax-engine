//! NURBS x analytic implicit intersection problem and subdivision seeding,
//! matching `src/brep/ssi/implicit-problem.ts` and `src/brep/ssi/seed-implicit.ts`.

use crate::brep::ssi::hull::{bezier_pieces, clip_to_box, hull_node, split_node, HullNode};
use crate::brep::ssi::linalg::solve_small;
use crate::brep::ssi::side::{AnalyticSide, Jet, NurbsSide};
use crate::brep::ssi::types::{Constraint, Kink, Local, Problem};
use crate::brep::surfaces::{surface_domain, surface_point};
use crate::brep::vec::{cross3, dot3, len3, scale3, sub3, P2, P3};

const NEWTON_ITERATIONS: usize = 40;
const MAX_NODES: usize = 2_000_000;

/// Least-squares `(du, dv)` with `du Su + dv Sv = t`; `None` at a degenerate parametrization.
pub fn tangent_params(su: P3, sv: P3, t: P3) -> Option<[f64; 2]> {
    let a = dot3(su, su);
    let b = dot3(su, sv);
    let c = dot3(sv, sv);
    let det = a * c - b * b;
    if !(det > 1e-24 * a * c) {
        return None;
    }
    let r0 = dot3(su, t);
    let r1 = dot3(sv, t);
    Some([(c * r0 - b * r1) / det, (a * r1 - b * r0) / det])
}

#[inline]
fn combine(du: P3, dv: P3, a: f64, b: f64) -> P3 {
    [
        du[0] * a + dv[0] * b,
        du[1] * a + dv[1] * b,
        du[2] * a + dv[2] * b,
    ]
}

struct EvalAt {
    j: Jet,
    f: f64,
    g: P3,
    gu: f64,
    gv: f64,
}

/// NURBS face A against analytic face B in the state `(u, v)` of A: the curve is the zero set of
/// `g(u, v) = F(S(u, v))` with `F` the 1-Lipschitz implicit of B, so `|g|` is the distance from B.
#[derive(Debug, Clone)]
pub struct ImplicitProblem {
    pub a: NurbsSide,
    pub b: AnalyticSide,
    pt_tol: f64,
    kinks: Vec<Kink>,
    uv_period: [[f64; 2]; 2],
}

pub fn implicit_problem(a: NurbsSide, b: AnalyticSide, pt_tol: f64) -> ImplicitProblem {
    let dom_b = surface_domain(&b.surface);
    let kinks = a
        .kinks
        .iter()
        .map(|k| Kink {
            index: k.dir,
            value: k.value,
        })
        .collect();
    let uv_period = [a.period, [dom_b.u_period, dom_b.v_period]];
    ImplicitProblem {
        a,
        b,
        pt_tol,
        kinks,
        uv_period,
    }
}

impl ImplicitProblem {
    #[inline]
    fn eval_at(&self, x: &[f64]) -> EvalAt {
        let j = self.a.jet(x[0], x[1]);
        let g = self.b.grad(j.p);
        EvalAt {
            j,
            f: self.b.f(j.p),
            g,
            gu: dot3(g, j.du),
            gv: dot3(g, j.dv),
        }
    }

    fn step(&self, e: &EvalAt, x: [f64; 2], c: Constraint) -> Option<[f64; 2]> {
        match c {
            Constraint::None => {
                let n2 = e.gu * e.gu + e.gv * e.gv;
                if n2 > 0.0 {
                    Some([(-e.f * e.gu) / n2, (-e.f * e.gv) / n2])
                } else {
                    None
                }
            }
            Constraint::Plane { anchor, t } => {
                let mat = [[e.gu, e.gv], [dot3(t, e.j.du), dot3(t, e.j.dv)]];
                let rhs = [-e.f, -dot3(sub3(e.j.p, anchor), t)];
                let sol = solve_small(&mat, &rhs)?;
                Some([sol[0], sol[1]])
            }
            Constraint::Param { index, value } => {
                let pin = value - x[index];
                let d = if index == 0 { e.gv } else { e.gu };
                if d == 0.0 {
                    return None;
                }
                let lin = e.f + (if index == 0 { e.gu } else { e.gv }) * pin;
                if index == 0 {
                    Some([pin, -lin / d])
                } else {
                    Some([-lin / d, pin])
                }
            }
        }
    }
}

impl Problem for ImplicitProblem {
    fn dim(&self) -> usize {
        2
    }

    fn pt_tol(&self) -> f64 {
        self.pt_tol
    }

    fn period(&self) -> &[f64] {
        &self.a.period
    }

    fn kinks(&self) -> &[Kink] {
        &self.kinks
    }

    fn uv_period(&self) -> [[f64; 2]; 2] {
        self.uv_period
    }

    fn point(&self, x: &[f64]) -> P3 {
        self.a.jet(x[0], x[1]).p
    }

    fn local(&self, x: &[f64]) -> Option<Local> {
        let e = self.eval_at(x);
        let n = cross3(e.j.du, e.j.dv);
        let ln = len3(n);
        let lg = len3(e.g);
        if !(ln > 0.0) || !(lg > 0.0) {
            return None;
        }
        let t0 = cross3(n, e.g);
        let lt = len3(t0);
        let sin = lt / (ln * lg);
        if !(lt > 0.0) {
            return Some(Local {
                p: e.j.p,
                t: [0.0, 0.0, 0.0],
                sin: 0.0,
                dxds: vec![0.0, 0.0],
            });
        }
        let t = scale3(t0, 1.0 / lt);
        let d = tangent_params(e.j.du, e.j.dv, t)?;
        Some(Local {
            p: e.j.p,
            t,
            sin,
            dxds: vec![d[0], d[1]],
        })
    }

    fn correct(&self, x0: &[f64], c: Constraint) -> Option<Vec<f64>> {
        let mut x = [x0[0], x0[1]];
        for _ in 0..NEWTON_ITERATIONS {
            let e = self.eval_at(&x);
            let dx = self.step(&e, x, c)?;
            if !dx[0].is_finite() || !dx[1].is_finite() {
                return None;
            }
            x[0] += dx[0];
            x[1] += dx[1];
            if len3(combine(e.j.du, e.j.dv, dx[0], dx[1])) <= 1e-3 * self.pt_tol {
                break;
            }
        }
        let p = self.point(&x);
        if !(self.b.f(p).abs() <= self.pt_tol) {
            return None;
        }
        if let Constraint::Plane { anchor, t } = c {
            if !(dot3(sub3(p, anchor), t).abs() <= self.pt_tol) {
                return None;
            }
        }
        Some(vec![x[0], x[1]])
    }

    fn inside(&self, x: &[f64]) -> bool {
        self.a.inside(x[0], x[1]) && self.b.inside(self.point(x))
    }

    fn exit_pin(&self, x: &[f64]) -> Option<Kink> {
        self.a.exit(x[0], x[1]).map(|e| Kink {
            index: e.dir,
            value: e.value,
        })
    }

    fn uv(&self, x: &[f64]) -> (P2, P2) {
        ([x[0], x[1]], self.b.uv(self.point(x)))
    }

    fn image_a(&self, uv: P2) -> P3 {
        self.a.jet(uv[0], uv[1]).p
    }

    fn image_b(&self, uv: P2) -> P3 {
        surface_point(&self.b.surface, uv[0], uv[1])
    }
}

// ---- Subdivision seeding (seed-implicit.ts) ------------------------------------------------

/// Converged starting seeds and traversal counts from hull subdivision.
#[derive(Debug, Clone)]
pub struct SeedSet {
    pub seeds: Vec<Vec<f64>>,
    pub leaves: usize,
    /// Subdivision stopped early (node/pair budget); some regions were not examined.
    pub truncated: bool,
}

/// No point of the node's hull is on B: the convex hull of the net lies strictly on one side.
fn excluded(n: &HullNode, b: &AnalyticSide, margin: f64) -> bool {
    if b.linear {
        let f = b.surface.frame().expect("linear AnalyticSide has frame");
        let mut pos = false;
        let mut neg = false;
        for &p in &n.s.points {
            let d = dot3(sub3(p, f.o), f.z);
            if d > -margin {
                pos = true;
            }
            if d < margin {
                neg = true;
            }
            if pos && neg {
                return false;
            }
        }
        return true;
    }
    b.f(n.c).abs() > n.r + margin
}

/// Subdivide face A (Bezier pieces, then halving) while its control net may touch B; at every leaf of
/// radius at most `resolution`, run a minimum-norm Newton from the leaf centre and keep the converged
/// states that lie on both faces.
pub fn implicit_seeds<P: Problem>(
    a: &NurbsSide,
    b: &AnalyticSide,
    problem: &P,
    resolution: f64,
) -> SeedSet {
    let Some(clipped) = clip_to_box(&a.surface, a.box_) else {
        return SeedSet {
            seeds: Vec::new(),
            leaves: 0,
            truncated: true,
        };
    };
    let mut seeds = Vec::new();
    let mut stack: Vec<HullNode> = bezier_pieces(&clipped).into_iter().map(hull_node).collect();
    let margin = 10.0 * problem.pt_tol();
    let mut leaves = 0usize;
    let mut visited = 0usize;
    while let Some(n) = stack.pop() {
        visited += 1;
        if visited > MAX_NODES {
            return SeedSet {
                seeds,
                leaves,
                truncated: true,
            };
        }
        if excluded(&n, b, margin) {
            continue;
        }
        if n.r > resolution {
            if let Some((p0, p1)) = split_node(&n) {
                stack.push(p0);
                stack.push(p1);
                continue;
            }
        }
        leaves += 1;
        let guess = [
            0.5 * (n.box_[0][0] + n.box_[0][1]),
            0.5 * (n.box_[1][0] + n.box_[1][1]),
        ];
        if let Some(x) = problem.correct(&guess, Constraint::None) {
            if problem.inside(&x) {
                seeds.push(x);
            }
        }
    }
    SeedSet {
        seeds,
        leaves,
        truncated: false,
    }
}
