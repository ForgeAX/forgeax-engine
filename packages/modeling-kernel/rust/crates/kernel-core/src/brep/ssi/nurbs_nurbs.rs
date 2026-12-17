//! Two-NURBS 4-state intersection problem and dual control-ball subdivision seeding,
//! matching `src/brep/ssi/nurbs-nurbs.ts`.

use std::rc::Rc;

use crate::brep::ssi::hull::{bezier_pieces, clip_to_box, hull_node, split_node, HullNode};
use crate::brep::ssi::implicit::{tangent_params, SeedSet};
use crate::brep::ssi::linalg::solve_small;
use crate::brep::ssi::side::{Jet, NurbsSide};
use crate::brep::ssi::types::{Constraint, Kink, Local, Problem};
use crate::brep::vec::{cross3, dist3, dot3, len3, scale3, sub3, P2, P3};

const NEWTON_ITERATIONS: usize = 40;
const MAX_PAIRS: usize = 2_000_000;

/// Two NURBS faces in the 4-dimensional state `(u1, v1, u2, v2)`. The three equations `S1 - S2 = 0`
/// leave a one-dimensional solution set, so the marcher, fitter, and seeding see the same problem
/// shape as the NURBS x analytic case, with state indices 2 and 3 naming face B.
#[derive(Debug, Clone)]
pub struct NurbsNurbsProblem {
    pub a: NurbsSide,
    pub b: NurbsSide,
    pt_tol: f64,
    period: [f64; 4],
    kinks: Vec<Kink>,
}

pub fn nurbs_nurbs_problem(a: NurbsSide, b: NurbsSide, pt_tol: f64) -> NurbsNurbsProblem {
    let mut kinks = Vec::with_capacity(a.kinks.len() + b.kinks.len());
    for k in &a.kinks {
        kinks.push(Kink {
            index: k.dir,
            value: k.value,
        });
    }
    for k in &b.kinks {
        kinks.push(Kink {
            index: k.dir + 2,
            value: k.value,
        });
    }
    let period = [a.period[0], a.period[1], b.period[0], b.period[1]];
    NurbsNurbsProblem {
        a,
        b,
        pt_tol,
        period,
        kinks,
    }
}

#[inline]
fn dot4(a: &[f64; 4], b: &[f64; 4]) -> f64 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3]
}

impl NurbsNurbsProblem {
    #[inline]
    fn ja(&self, x: &[f64]) -> Jet {
        self.a.jet(x[0], x[1])
    }

    #[inline]
    fn jb(&self, x: &[f64]) -> Jet {
        self.b.jet(x[2], x[3])
    }

    /// One Newton step: the 3 surface equations plus the constraint row, square or minimum-norm.
    fn step(&self, x: &[f64; 4], c: Constraint) -> Option<[f64; 4]> {
        let a = self.ja(x);
        let b = self.jb(x);
        let f = sub3(a.p, b.p);
        // Columns d/du1, d/dv1, d/du2, d/dv2 of S1 - S2.
        let j: [[f64; 4]; 3] = [
            [a.du[0], a.dv[0], -b.du[0], -b.dv[0]],
            [a.du[1], a.dv[1], -b.du[1], -b.dv[1]],
            [a.du[2], a.dv[2], -b.du[2], -b.dv[2]],
        ];
        match c {
            Constraint::None => {
                let g: [[f64; 3]; 3] = [
                    [dot4(&j[0], &j[0]), dot4(&j[0], &j[1]), dot4(&j[0], &j[2])],
                    [dot4(&j[1], &j[0]), dot4(&j[1], &j[1]), dot4(&j[1], &j[2])],
                    [dot4(&j[2], &j[0]), dot4(&j[2], &j[1]), dot4(&j[2], &j[2])],
                ];
                let y = solve_small(&g, &[-f[0], -f[1], -f[2]])?;
                Some([
                    j[0][0] * y[0] + j[1][0] * y[1] + j[2][0] * y[2],
                    j[0][1] * y[0] + j[1][1] * y[1] + j[2][1] * y[2],
                    j[0][2] * y[0] + j[1][2] * y[1] + j[2][2] * y[2],
                    j[0][3] * y[0] + j[1][3] * y[1] + j[2][3] * y[2],
                ])
            }
            Constraint::Plane { anchor, t } => {
                let extra_row = [dot3(t, a.du), dot3(t, a.dv), 0.0, 0.0];
                let extra_rhs = dot3(sub3(a.p, anchor), t);
                let mat = [j[0], j[1], j[2], extra_row];
                let sol = solve_small(&mat, &[-f[0], -f[1], -f[2], -extra_rhs])?;
                Some([sol[0], sol[1], sol[2], sol[3]])
            }
            Constraint::Param { index, value } => {
                let mut extra_row = [0.0; 4];
                extra_row[index] = 1.0;
                let extra_rhs = x[index] - value;
                let mat = [j[0], j[1], j[2], extra_row];
                let sol = solve_small(&mat, &[-f[0], -f[1], -f[2], -extra_rhs])?;
                Some([sol[0], sol[1], sol[2], sol[3]])
            }
        }
    }
}

impl Problem for NurbsNurbsProblem {
    fn dim(&self) -> usize {
        4
    }

    fn pt_tol(&self) -> f64 {
        self.pt_tol
    }

    fn period(&self) -> &[f64] {
        &self.period
    }

    fn kinks(&self) -> &[Kink] {
        &self.kinks
    }

    fn uv_period(&self) -> [[f64; 2]; 2] {
        [self.a.period, self.b.period]
    }

    fn point(&self, x: &[f64]) -> P3 {
        self.ja(x).p
    }

    fn local(&self, x: &[f64]) -> Option<Local> {
        let a = self.ja(x);
        let b = self.jb(x);
        let n1 = cross3(a.du, a.dv);
        let n2 = cross3(b.du, b.dv);
        let l1 = len3(n1);
        let l2 = len3(n2);
        if !(l1 > 0.0) || !(l2 > 0.0) {
            return None;
        }
        let t0 = cross3(n1, n2);
        let lt = len3(t0);
        if !(lt > 0.0) {
            return Some(Local {
                p: a.p,
                t: [0.0, 0.0, 0.0],
                sin: 0.0,
                dxds: vec![0.0, 0.0, 0.0, 0.0],
            });
        }
        let t = scale3(t0, 1.0 / lt);
        let da = tangent_params(a.du, a.dv, t)?;
        let db = tangent_params(b.du, b.dv, t)?;
        Some(Local {
            p: a.p,
            t,
            sin: lt / (l1 * l2),
            dxds: vec![da[0], da[1], db[0], db[1]],
        })
    }

    fn correct(&self, x0: &[f64], c: Constraint) -> Option<Vec<f64>> {
        let mut x = [x0[0], x0[1], x0[2], x0[3]];
        for _ in 0..NEWTON_ITERATIONS {
            let dx = self.step(&x, c)?;
            if !dx.iter().all(|v| v.is_finite()) {
                return None;
            }
            let mut moved = 0.0_f64;
            for i in 0..4 {
                x[i] += dx[i];
                moved = moved.max(dx[i].abs());
            }
            if moved <= 1e-12 {
                break;
            }
        }
        let pa = self.ja(&x).p;
        let pb = self.jb(&x).p;
        if !(dist3(pa, pb) <= self.pt_tol) {
            return None;
        }
        match c {
            Constraint::None => {}
            Constraint::Plane { anchor, t } => {
                if !(dot3(sub3(pa, anchor), t).abs() <= self.pt_tol) {
                    return None;
                }
            }
            Constraint::Param { index, value } => {
                if !((x[index] - value).abs() <= 1e-9) {
                    return None;
                }
            }
        }
        Some(x.to_vec())
    }

    fn inside(&self, x: &[f64]) -> bool {
        self.a.inside(x[0], x[1]) && self.b.inside(x[2], x[3])
    }

    fn exit_pin(&self, x: &[f64]) -> Option<Kink> {
        if let Some(ea) = self.a.exit(x[0], x[1]) {
            return Some(Kink {
                index: ea.dir,
                value: ea.value,
            });
        }
        self.b.exit(x[2], x[3]).map(|eb| Kink {
            index: eb.dir + 2,
            value: eb.value,
        })
    }

    fn uv(&self, x: &[f64]) -> (P2, P2) {
        ([x[0], x[1]], [x[2], x[3]])
    }

    fn image_a(&self, uv: P2) -> P3 {
        self.a.jet(uv[0], uv[1]).p
    }

    fn image_b(&self, uv: P2) -> P3 {
        self.b.jet(uv[0], uv[1]).p
    }
}

#[inline]
fn overlaps(x: &HullNode, y: &HullNode, margin: f64) -> bool {
    dist3(x.c, y.c) <= x.r + y.r + margin
}

#[inline]
fn centre(n: &HullNode) -> [f64; 2] {
    [
        0.5 * (n.box_[0][0] + n.box_[0][1]),
        0.5 * (n.box_[1][0] + n.box_[1][1]),
    ]
}

/// Subdivide the pair of Bezier pieces while their control balls overlap; a pair whose two leaves
/// are both at most `resolution` gives one minimum-norm Newton seed from the leaf centres.
pub fn nurbs_nurbs_seeds<P: Problem>(
    a: &NurbsSide,
    b: &NurbsSide,
    problem: &P,
    resolution: f64,
) -> SeedSet {
    let Some(ca) = clip_to_box(&a.surface, a.box_) else {
        return SeedSet {
            seeds: Vec::new(),
            leaves: 0,
            truncated: true,
        };
    };
    let Some(cb) = clip_to_box(&b.surface, b.box_) else {
        return SeedSet {
            seeds: Vec::new(),
            leaves: 0,
            truncated: true,
        };
    };
    let mut seeds = Vec::new();
    let margin = 10.0 * problem.pt_tol();
    let pa: Vec<Rc<HullNode>> = bezier_pieces(&ca)
        .into_iter()
        .map(|s| Rc::new(hull_node(s)))
        .collect();
    let pb: Vec<Rc<HullNode>> = bezier_pieces(&cb)
        .into_iter()
        .map(|s| Rc::new(hull_node(s)))
        .collect();
    let mut stack: Vec<(Rc<HullNode>, Rc<HullNode>)> = Vec::new();
    for x in &pa {
        for y in &pb {
            if overlaps(x, y, margin) {
                stack.push((Rc::clone(x), Rc::clone(y)));
            }
        }
    }
    let mut leaves = 0usize;
    let mut visited = 0usize;
    while let Some((x, y)) = stack.pop() {
        visited += 1;
        if visited > MAX_PAIRS {
            return SeedSet {
                seeds,
                leaves,
                truncated: true,
            };
        }
        if !overlaps(&x, &y, margin) {
            continue;
        }
        let order = if x.r >= y.r { [0u8, 1u8] } else { [1u8, 0u8] };
        let mut split = false;
        for side in order {
            let n = if side == 0 { &x } else { &y };
            if !(n.r > resolution) {
                continue;
            }
            if let Some((p0, p1)) = split_node(n) {
                let p0 = Rc::new(p0);
                let p1 = Rc::new(p1);
                if side == 0 {
                    stack.push((p0, Rc::clone(&y)));
                    stack.push((p1, Rc::clone(&y)));
                } else {
                    stack.push((Rc::clone(&x), p0));
                    stack.push((Rc::clone(&x), p1));
                }
                split = true;
                break;
            }
        }
        if split {
            continue;
        }
        leaves += 1;
        let ca_mid = centre(&x);
        let cb_mid = centre(&y);
        let guess = [ca_mid[0], ca_mid[1], cb_mid[0], cb_mid[1]];
        if let Some(seed) = problem.correct(&guess, Constraint::None) {
            if problem.inside(&seed) {
                seeds.push(seed);
            }
        }
    }
    SeedSet {
        seeds,
        leaves,
        truncated: false,
    }
}
