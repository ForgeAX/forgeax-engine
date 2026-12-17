//! NURBS control-hull subdivision nodes and spatial polyline cover index,
//! matching `src/brep/ssi/hull.ts` and `src/brep/ssi/cover.ts`.

use std::collections::BTreeMap;

use crate::brep::ssi::types::ParamBox;
use crate::brep::vec::{dist3, point_segment_dist3, P3};
use crate::nurbs::algebra::surface_split;
use crate::nurbs::basis::surface_domain;
use crate::nurbs::types::{NurbsSurface, SurfaceDirection};

pub use crate::brep::vec::point_segment_dist3 as segment_distance;

/// A piece of a NURBS face with its parameter box and the bounds of its control net (which contains it).
#[derive(Debug, Clone)]
pub struct HullNode {
    pub s: NurbsSurface,
    pub box_: ParamBox,
    pub lo: P3,
    pub hi: P3,
    /// Centre and radius of a ball holding the control net.
    pub c: P3,
    pub r: f64,
}

#[inline]
fn surface_box(s: &NurbsSurface) -> ParamBox {
    let ((u0, u1), (v0, v1)) = surface_domain(s);
    [[u0, u1], [v0, v1]]
}

pub fn hull_node(s: NurbsSurface) -> HullNode {
    let mut lo = [f64::INFINITY; 3];
    let mut hi = [f64::NEG_INFINITY; 3];
    for &p in &s.points {
        for k in 0..3 {
            if p[k] < lo[k] {
                lo[k] = p[k];
            }
            if p[k] > hi[k] {
                hi[k] = p[k];
            }
        }
    }
    let c: P3 = [
        0.5 * (lo[0] + hi[0]),
        0.5 * (lo[1] + hi[1]),
        0.5 * (lo[2] + hi[2]),
    ];
    let mut r = 0.0_f64;
    for &p in &s.points {
        let d = dist3(c, p);
        if d > r {
            r = d;
        }
    }
    let box_ = surface_box(&s);
    HullNode {
        s,
        box_,
        lo,
        hi,
        c,
        r,
    }
}

fn split_at(s: &NurbsSurface, dir: SurfaceDirection, t: f64) -> Option<(NurbsSurface, NurbsSurface)> {
    surface_split(s, dir, t).ok()
}

/// The part of `s` over `box_` (a sub-rectangle of its domain), or `None` if a split fails.
pub fn clip_to_box(s: &NurbsSurface, box_: ParamBox) -> Option<NurbsSurface> {
    let mut cur = s.clone();
    for (k, dir) in [(0usize, SurfaceDirection::U), (1usize, SurfaceDirection::V)] {
        let [lo, hi] = box_[k];
        let d = surface_box(&cur)[k];
        if lo > d[0] {
            cur = split_at(&cur, dir, lo)?.1;
        }
        let d2 = surface_box(&cur)[k];
        if hi < d2[1] {
            cur = split_at(&cur, dir, hi)?.0;
        }
    }
    Some(cur)
}

/// Bezier pieces of `s`: split at every distinct interior knot.
pub fn bezier_pieces(s: &NurbsSurface) -> Vec<NurbsSurface> {
    let mut pieces = vec![s.clone()];
    let full_box = surface_box(s);
    for (k, dir) in [(0usize, SurfaceDirection::U), (1usize, SurfaceDirection::V)] {
        let knots = if k == 0 { &s.knots_u } else { &s.knots_v };
        let [lo, hi] = full_box[k];
        let mut inner: Vec<f64> = knots
            .iter()
            .copied()
            .filter(|&t| t > lo && t < hi)
            .collect();
        inner.sort_by(|a, b| a.total_cmp(b));
        inner.dedup();
        let mut next = Vec::with_capacity(pieces.len() * (inner.len() + 1));
        for piece in pieces {
            let mut rest = piece;
            for &t in &inner {
                let d = surface_box(&rest)[k];
                if !(t > d[0] && t < d[1]) {
                    continue;
                }
                match split_at(&rest, dir, t) {
                    Some((before, after)) => {
                        next.push(before);
                        rest = after;
                    }
                    None => break,
                }
            }
            next.push(rest);
        }
        pieces = next;
    }
    pieces
}

/// Halve a node across its longer side in space (measured along the parameter isolines through the net).
pub fn split_node(n: &HullNode) -> Option<(HullNode, HullNode)> {
    let nu = n.s.nu;
    let nv = n.s.nv;
    let lu = dist3(n.s.point_at(0, 0), n.s.point_at(nu - 1, 0))
        + dist3(n.s.point_at(0, nv - 1), n.s.point_at(nu - 1, nv - 1));
    let lv = dist3(n.s.point_at(0, 0), n.s.point_at(0, nv - 1))
        + dist3(n.s.point_at(nu - 1, 0), n.s.point_at(nu - 1, nv - 1));
    let (k, dir) = if lu >= lv {
        (0usize, SurfaceDirection::U)
    } else {
        (1usize, SurfaceDirection::V)
    };
    let [lo, hi] = n.box_[k];
    let (a, b) = split_at(&n.s, dir, 0.5 * (lo + hi))?;
    Some((hull_node(a), hull_node(b)))
}

/// Traced polylines indexed on a uniform spatial hash, to tell whether a new seed lies on a branch
/// already marched (within `radius`).
#[derive(Debug, Clone)]
pub struct Cover {
    cells: BTreeMap<(i64, i64, i64), Vec<(P3, P3)>>,
    cell: f64,
    radius: f64,
}

impl Cover {
    pub fn new(cell: f64, radius: f64) -> Self {
        Self {
            cells: BTreeMap::new(),
            cell,
            radius,
        }
    }

    pub fn add(&mut self, points: &[P3], closed: bool) {
        let n = points.len();
        if n == 1 {
            self.segment(points[0], points[0]);
        }
        for i in 0..n.saturating_sub(1) {
            self.segment(points[i], points[i + 1]);
        }
        if closed && n > 2 {
            self.segment(points[n - 1], points[0]);
        }
    }

    fn segment(&mut self, a: P3, b: P3) {
        let r = self.radius;
        let lo = [
            ((a[0].min(b[0]) - r) / self.cell).floor() as i64,
            ((a[1].min(b[1]) - r) / self.cell).floor() as i64,
            ((a[2].min(b[2]) - r) / self.cell).floor() as i64,
        ];
        let hi = [
            ((a[0].max(b[0]) + r) / self.cell).floor() as i64,
            ((a[1].max(b[1]) + r) / self.cell).floor() as i64,
            ((a[2].max(b[2]) + r) / self.cell).floor() as i64,
        ];
        for i in lo[0]..=hi[0] {
            for j in lo[1]..=hi[1] {
                for k in lo[2]..=hi[2] {
                    self.cells.entry((i, j, k)).or_default().push((a, b));
                }
            }
        }
    }

    pub fn covers(&self, p: P3) -> bool {
        let key = (
            (p[0] / self.cell).floor() as i64,
            (p[1] / self.cell).floor() as i64,
            (p[2] / self.cell).floor() as i64,
        );
        let Some(list) = self.cells.get(&key) else {
            return false;
        };
        for &(a, b) in list {
            if point_segment_dist3(p, a, b) <= self.radius {
                return true;
            }
        }
        false
    }
}
