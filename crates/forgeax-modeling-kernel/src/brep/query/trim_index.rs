//! Accelerated 2D `(u, v)` trim membership and conservative rectangle overlap index for one face,
//! matching `@forgeax/engine-modeling`'s `src/brep/query/trim-index.ts`.

use crate::brep::curves::pcurve_point;
use crate::brep::faces::face_loops;
use crate::brep::surfaces::surface_domain;
use crate::brep::trim::{in_trim_cover, winding_crossing, TrimLoop, TrimPeriods};
use crate::brep::types::{brep_fail, BrepDetailCode, BrepShape, PCurve};
use crate::brep::vec::P2;
use crate::ops::bevel_full::BevelError;

/// Largest deviation of a trim polyline from its pcurve, in `(u, v)` units.
pub const TRIM_SAGITTA: f64 = 1e-8;
const MAX_DEPTH: usize = 16;
const GRID: usize = 16;

/// Points of the pcurve from `t0` to `t1`, bisected until every chord is within `TRIM_SAGITTA` of the curve.
fn sample_coedge(pc: &PCurve, t0: f64, t1: f64) -> Vec<P2> {
    let a = pcurve_point(pc, t0);
    let b = pcurve_point(pc, t1);
    if matches!(pc, PCurve::Line { .. }) {
        return vec![a, b];
    }
    let mut out = vec![a];
    fn walk(pc: &PCurve, ta: f64, tb: f64, pa: P2, pb: P2, depth: usize, out: &mut Vec<P2>) {
        let tm = (ta + tb) * 0.5;
        let pm = pcurve_point(pc, tm);
        let dev = (pm[0] - (pa[0] + pb[0]) * 0.5).abs() + (pm[1] - (pa[1] + pb[1]) * 0.5).abs();
        if dev <= TRIM_SAGITTA || depth >= MAX_DEPTH {
            out.push(pb);
            return;
        }
        walk(pc, ta, tm, pa, pm, depth + 1, out);
        walk(pc, tm, tb, pm, pb, depth + 1, out);
    }
    let seeds = 16usize;
    let mut prev = a;
    let mut t_prev = t0;
    for k in 1..=seeds {
        let t = if k == seeds {
            t1
        } else {
            t0 + ((t1 - t0) * (k as f64)) / (seeds as f64)
        };
        let p = if k == seeds { b } else { pcurve_point(pc, t) };
        walk(pc, t_prev, t, prev, p, 0, &mut out);
        prev = p;
        t_prev = t;
    }
    out
}

fn ring_points(shape: &BrepShape, coedges: &[usize]) -> Vec<P2> {
    let mut pts = Vec::new();
    for &c in coedges {
        let co = &shape.coedges[c];
        let e = &shape.edges[co.edge];
        let mut s = sample_coedge(&co.pcurve, e.t0, e.t1);
        if co.reversed {
            s.reverse();
        }
        let start = if pts.is_empty() { 0 } else { 1 };
        pts.extend_from_slice(&s[start..]);
    }
    pts.pop();
    pts
}

/// Whether the segment `a-b` meets the closed rectangle (Liang-Barsky clip).
fn segment_meets_rect(a: P2, b: P2, lo: P2, hi: P2) -> bool {
    let mut t0 = 0.0_f64;
    let mut t1 = 1.0_f64;
    for k in 0..2 {
        let d = b[k] - a[k];
        for (p, q) in [(-d, a[k] - lo[k]), (d, hi[k] - a[k])] {
            if p == 0.0 {
                if q < 0.0 {
                    return false;
                }
            } else {
                let r = q / p;
                if p < 0.0 {
                    if r > t0 {
                        t0 = r;
                    }
                } else if r < t1 {
                    t1 = r;
                }
                if t0 > t1 {
                    return false;
                }
            }
        }
    }
    true
}

#[inline]
fn cell(x: f64, lo: f64, d: f64) -> usize {
    let idx = ((x - lo) / d).floor();
    if idx <= 0.0 {
        0
    } else if idx >= (GRID - 1) as f64 {
        GRID - 1
    } else {
        idx as usize
    }
}

fn interval_shifts(a0: f64, a1: f64, lo: f64, hi: f64, per: f64) -> Vec<f64> {
    if per <= 0.0 {
        return vec![0.0];
    }
    let mut out = Vec::new();
    let mut k = ((lo - a1) / per).ceil();
    while k.is_finite() && k * per + a0 <= hi {
        out.push(k * per);
        k += 1.0;
    }
    out
}

#[derive(Debug, Clone)]
struct IndexedLoop {
    outer: bool,
    rows: [Vec<[P2; 2]>; GRID],
}

/// The trimmed `(u, v)` region of one face: membership, and a conservative test of a rectangle.
#[derive(Debug, Clone)]
pub struct TrimIndex {
    pub lo: P2,
    pub hi: P2,
    du: f64,
    dv: f64,
    period: TrimPeriods,
    /// `0` outside, `1` inside, `2` crossed by a trim segment.
    state: [u8; GRID * GRID],
    indexed_loops: Vec<IndexedLoop>,
}

impl TrimIndex {
    fn contains_image(&self, q: P2) -> bool {
        let row = cell(q[1], self.lo[1], self.dv);
        let mut outer = false;
        for loop_item in &self.indexed_loops {
            let mut winding = 0;
            for &[a, b] in &loop_item.rows[row] {
                winding += winding_crossing(a, b, q);
            }
            if winding == 0 {
                continue;
            }
            if !loop_item.outer {
                return false;
            }
            outer = true;
        }
        outer
    }

    /// True when `(u, v)` (on the periodic cover) lies inside the trimmed face domain.
    pub fn contains(&self, u: f64, v: f64) -> bool {
        in_trim_cover([u, v], self.period, self.lo, self.hi, |q| {
            self.contains_image(q)
        })
    }

    fn settled(&self, a0: f64, a1: f64, b0: f64, b1: f64) -> bool {
        let pad = 4.0 * TRIM_SAGITTA;
        let sus = interval_shifts(a0, a1, self.lo[0], self.hi[0], self.period.u);
        let svs = interval_shifts(b0, b1, self.lo[1], self.hi[1], self.period.v);
        for &su in &sus {
            for &sv in &svs {
                let lo: P2 = [a0 + su - pad, b0 + sv - pad];
                let hi: P2 = [a1 + su + pad, b1 + sv + pad];
                let first = cell(lo[1], self.lo[1], self.dv);
                let last = cell(hi[1], self.lo[1], self.dv);
                for loop_item in &self.indexed_loops {
                    for row in first..=last {
                        for &[a, b] in &loop_item.rows[row] {
                            if a[0].max(b[0]) < lo[0] || a[0].min(b[0]) > hi[0] {
                                continue;
                            }
                            if segment_meets_rect(a, b, lo, hi) {
                                return false;
                            }
                        }
                    }
                }
            }
        }
        !self.contains((a0 + a1) * 0.5, (b0 + b1) * 0.5)
    }

    /// False only when the rectangle `[lo, hi]` certainly holds no point of the face.
    pub fn may_touch(&self, lo: P2, hi: P2) -> bool {
        let a0 = lo[0];
        let a1 = hi[0];
        let b0 = lo[1];
        let b1 = hi[1];
        if a1 < self.lo[0] || a0 > self.hi[0] || b1 < self.lo[1] || b0 > self.hi[1] {
            return false;
        }
        let i0 = cell(a0, self.lo[0], self.du);
        let i1 = cell(a1, self.lo[0], self.du);
        let j0 = cell(b0, self.lo[1], self.dv);
        let j1 = cell(b1, self.lo[1], self.dv);
        let mut crossed = false;
        for x in i0..=i1 {
            for y in j0..=j1 {
                let st = self.state[x * GRID + y];
                if st == 1 {
                    return true;
                }
                if st == 2 {
                    crossed = true;
                }
            }
        }
        crossed && !self.settled(a0, a1, b0, b1)
    }
}

/// Build the 2D trim index for face `f` of `shape`.
pub fn trim_index_of(shape: &BrepShape, f: usize) -> Result<TrimIndex, BevelError> {
    let face = &shape.faces[f];
    let fl = face_loops(shape, f);
    if fl.outer.is_empty() {
        return brep_fail(
            BrepDetailCode::LoopOpen,
            "a face with an outer loop",
            Some(&format!("\"face\":{f}")),
        );
    }
    let mut loops: Vec<TrimLoop> = Vec::with_capacity(1 + fl.holes.len());
    loops.push(TrimLoop {
        points: ring_points(shape, &fl.outer),
        outer: true,
    });
    for h in &fl.holes {
        loops.push(TrimLoop {
            points: ring_points(shape, h),
            outer: false,
        });
    }
    let periods = surface_domain(&shape.surfaces[face.surface]);
    let period = TrimPeriods {
        u: periods.u_period,
        v: periods.v_period,
    };

    let mut u0 = f64::INFINITY;
    let mut u1 = f64::NEG_INFINITY;
    let mut v0 = f64::INFINITY;
    let mut v1 = f64::NEG_INFINITY;
    for l in &loops {
        for &p in &l.points {
            if p[0] < u0 {
                u0 = p[0];
            }
            if p[0] > u1 {
                u1 = p[0];
            }
            if p[1] < v0 {
                v0 = p[1];
            }
            if p[1] > v1 {
                v1 = p[1];
            }
        }
    }
    if !(u1 >= u0 && v1 >= v0 && (u0 + u1 + v0 + v1).is_finite()) {
        return brep_fail(
            BrepDetailCode::LoopOpen,
            "a face with finite trim loops",
            Some(&format!("\"face\":{f}")),
        );
    }
    let raw_du = (u1 - u0) / (GRID as f64);
    let raw_dv = (v1 - v0) / (GRID as f64);
    let du = if raw_du == 0.0 || !raw_du.is_finite() {
        1.0
    } else {
        raw_du
    };
    let dv = if raw_dv == 0.0 || !raw_dv.is_finite() {
        1.0
    } else {
        raw_dv
    };

    let mut state = [0u8; GRID * GRID];
    let mut indexed_loops: Vec<IndexedLoop> = Vec::with_capacity(loops.len());
    for l in &loops {
        let mut rows: [Vec<[P2; 2]>; GRID] = std::array::from_fn(|_| Vec::new());
        let n = l.points.len();
        for i in 0..n {
            let a = l.points[i];
            let b = l.points[(i + 1) % n];
            let i0 = cell(a[0].min(b[0]), u0, du);
            let i1 = cell(a[0].max(b[0]), u0, du);
            let j0 = cell(a[1].min(b[1]), v0, dv);
            let j1 = cell(a[1].max(b[1]), v0, dv);
            for y in j0..=j1 {
                rows[y].push([a, b]);
                for x in i0..=i1 {
                    state[x * GRID + y] = 2;
                }
            }
        }
        indexed_loops.push(IndexedLoop {
            outer: l.outer,
            rows,
        });
    }

    let mut index = TrimIndex {
        lo: [u0, v0],
        hi: [u1, v1],
        du,
        dv,
        period,
        state,
        indexed_loops,
    };
    for x in 0..GRID {
        for y in 0..GRID {
            if index.state[x * GRID + y] != 2 {
                let cx = u0 + ((x as f64) + 0.5) * du;
                let cy = v0 + ((y as f64) + 0.5) * dv;
                index.state[x * GRID + y] = u8::from(index.contains(cx, cy));
            }
        }
    }
    Ok(index)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::brep::surfaces::make_frame;
    use crate::brep::types::{Coedge, Curve, Edge, Face, Loop, Shell, Surface, Vertex};
    use crate::brep::vec::TWO_PI;

    #[test]
    fn trim_index_prunes_deep_holes_and_outside_rects() {
        let frame = make_frame([0.0; 3], [0.0, 0.0, 1.0], Some([1.0, 0.0, 0.0]));
        let shape = BrepShape {
            tol: 1e-6,
            max_tol: 1e-4,
            vertices: vec![
                Vertex { p: [4.0, 0.0, 0.0], tol: 1e-6 },
                Vertex { p: [2.0, 0.0, 0.0], tol: 1e-6 },
            ],
            curves: vec![
                Curve::Circle { frame, radius: 4.0 },
                Curve::Circle { frame, radius: 2.0 },
            ],
            surfaces: vec![Surface::Plane { frame }],
            edges: vec![
                Edge { curve: 0, t0: 0.0, t1: TWO_PI, v0: 0, v1: 0, tol: 1e-6 },
                Edge { curve: 1, t0: 0.0, t1: TWO_PI, v0: 1, v1: 1, tol: 1e-6 },
            ],
            coedges: vec![
                Coedge {
                    edge: 0,
                    reversed: false,
                    pcurve: PCurve::Circle { c: [0.0, 0.0], r: 4.0, phase: 0.0, dir: 1 },
                },
                Coedge {
                    edge: 1,
                    reversed: true,
                    pcurve: PCurve::Circle { c: [0.0, 0.0], r: 2.0, phase: 0.0, dir: 1 },
                },
            ],
            loops: vec![
                Loop { coedges: vec![0], outer: true },
                Loop { coedges: vec![1], outer: false },
            ],
            faces: vec![Face {
                surface: 0,
                loops: vec![0, 1],
                reversed: false,
                label: "annulus".to_string(),
                role: "cap".to_string(),
            }],
            shells: vec![Shell { faces: vec![0] }],
        };
        let idx = trim_index_of(&shape, 0).expect("valid trim index");
        assert!(idx.contains(3.0, 0.0));
        assert!(!idx.contains(0.0, 0.0));
        assert!(!idx.contains(5.0, 0.0));

        // Rectangle strictly inside the hole is pruned
        assert!(!idx.may_touch([-0.5, -0.5], [0.5, 0.5]));
        // Rectangle outside outer box is pruned
        assert!(!idx.may_touch([5.0, 5.0], [6.0, 6.0]));
        // Rectangle in annulus touches
        assert!(idx.may_touch([2.5, -0.5], [3.5, 0.5]));
        // Rectangle straddling hole boundary touches
        assert!(idx.may_touch([1.5, -0.2], [2.5, 0.2]));
    }
}
