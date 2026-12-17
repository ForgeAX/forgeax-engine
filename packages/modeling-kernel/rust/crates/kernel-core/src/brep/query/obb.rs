//! Oriented bounding boxes and separating-axis lower bounds,
//! matching `@forgeax/engine-modeling`'s `src/brep/query/obb.ts`.

use crate::brep::vec::{cross3, dot3, len3, scale3, sub3, P3};

/// Oriented bounding box: centre, orthonormal axes, and half-extents along them.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Obb {
    pub c: P3,
    pub e: [P3; 3],
    pub r: [f64; 3],
}

const WORLD: [P3; 3] = [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]];

pub const SLACK: f64 = 1e-12;

#[inline]
fn normalized(v: P3) -> Option<P3> {
    let n = len3(v);
    if n > 1e-14 {
        Some(scale3(v, 1.0 / n))
    } else {
        None
    }
}

fn perpendicular(e: P3) -> P3 {
    let k = if e[0].abs() <= e[1].abs() && e[0].abs() <= e[2].abs() {
        0
    } else if e[1].abs() <= e[2].abs() {
        1
    } else {
        2
    };
    let w = WORLD[k];
    let q = sub3(w, scale3(e, dot3(w, e)));
    scale3(q, 1.0 / len3(q))
}

/// An orthonormal frame whose first axis follows the longer of `a`, `b` and whose second spans
/// the other. Any orthonormal frame gives a valid box, so a degenerate pair (a pole) only loses tightness.
pub fn ortho_frame(a: P3, b: P3) -> [P3; 3] {
    let (long, short) = if len3(a) >= len3(b) { (a, b) } else { (b, a) };
    let e1 = normalized(long).unwrap_or(WORLD[0]);
    let mut q = sub3(short, scale3(e1, dot3(short, e1)));
    q = sub3(q, scale3(e1, dot3(q, e1)));
    let lq = len3(q);
    let e2 = if lq > 1e-9 * len3(short).max(1e-300) {
        scale3(q, 1.0 / lq)
    } else {
        perpendicular(e1)
    };
    [e1, e2, cross3(e1, e2)]
}

/// Exact distance from oriented bounding box `b` to point `p`.
pub fn obb_point_distance(b: &Obb, p: P3) -> f64 {
    let d = sub3(p, b.c);
    let mut s = 0.0;
    for i in 0..3 {
        let q = dot3(d, b.e[i]).abs() - b.r[i];
        if q > 0.0 {
            s += q * q;
        }
    }
    s.sqrt()
}

#[inline]
fn support(b: &Obb, n: P3) -> f64 {
    b.r[0] * dot3(b.e[0], n).abs()
        + b.r[1] * dot3(b.e[1], n).abs()
        + b.r[2] * dot3(b.e[2], n).abs()
}

#[inline]
fn is_point(b: &Obb) -> bool {
    b.r[0] == 0.0 && b.r[1] == 0.0 && b.r[2] == 0.0
}

/// A lower bound on the distance between any point of `a` and any point of `b`: the best gap over
/// separating axes (the face normals of both boxes, their pairwise cross products, and the centre
/// line). Every unit axis gives a valid bound; thin boxes make the normal axes nearly tight.
pub fn obb_distance(a: &Obb, b: &Obb) -> f64 {
    if is_point(b) {
        return obb_point_distance(a, b.c);
    }
    if is_point(a) {
        return obb_point_distance(b, a.c);
    }
    let d = sub3(b.c, a.c);
    let mut axes: [P3; 16] = [[0.0; 3]; 16];
    axes[0] = a.e[0];
    axes[1] = a.e[1];
    axes[2] = a.e[2];
    axes[3] = b.e[0];
    axes[4] = b.e[1];
    axes[5] = b.e[2];
    let mut idx = 6;
    for x in &a.e {
        for y in &b.e {
            axes[idx] = cross3(*x, *y);
            idx += 1;
        }
    }
    axes[15] = d;

    let mut best = 0.0_f64;
    for axis in axes {
        let n = len3(axis);
        if n < 1e-8 {
            continue;
        }
        let u = scale3(axis, 1.0 / n);
        let gap = dot3(d, u).abs() - support(a, u) - support(b, u);
        if gap > best {
            best = gap;
        }
    }
    let mag = len3(d)
        + a.r[0].max(a.r[1]).max(a.r[2])
        + b.r[0].max(b.r[1]).max(b.r[2]);
    (best - SLACK * (1.0 + mag)).max(0.0)
}

/// The box with the given frame that holds every point of `points`.
pub fn obb_of_points<I>(frame: [P3; 3], origin: P3, points: I) -> Obb
where
    I: IntoIterator<Item = P3>,
{
    let mut lo = [f64::INFINITY; 3];
    let mut hi = [f64::NEG_INFINITY; 3];
    for p in points {
        let d = sub3(p, origin);
        for i in 0..3 {
            let s = dot3(d, frame[i]);
            if s < lo[i] {
                lo[i] = s;
            }
            if s > hi[i] {
                hi[i] = s;
            }
        }
    }
    let mid = [
        (lo[0] + hi[0]) * 0.5,
        (lo[1] + hi[1]) * 0.5,
        (lo[2] + hi[2]) * 0.5,
    ];
    let c: P3 = [
        origin[0] + mid[0] * frame[0][0] + mid[1] * frame[1][0] + mid[2] * frame[2][0],
        origin[1] + mid[0] * frame[0][1] + mid[1] * frame[1][1] + mid[2] * frame[2][1],
        origin[2] + mid[0] * frame[0][2] + mid[1] * frame[1][2] + mid[2] * frame[2][2],
    ];
    Obb {
        c,
        e: frame,
        r: [
            (hi[0] - lo[0]) * 0.5,
            (hi[1] - lo[1]) * 0.5,
            (hi[2] - lo[2]) * 0.5,
        ],
    }
}

#[inline]
pub fn obb_size(b: &Obb) -> f64 {
    b.r[0].max(b.r[1]).max(b.r[2])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ortho_frame_and_obb_distances_are_sound_lower_bounds() {
        let f = ortho_frame([2.0, 1.0, 0.0], [0.0, 3.0, 1.0]);
        for i in 0..3 {
            assert!((len3(f[i]) - 1.0).abs() < 1e-14);
        }
        assert!(dot3(f[0], f[1]).abs() < 1e-14);
        assert!(dot3(f[1], f[2]).abs() < 1e-14);
        assert!(dot3(f[2], f[0]).abs() < 1e-14);
        assert!((dot3(cross3(f[0], f[1]), f[2]) - 1.0).abs() < 1e-14);

        // Degenerate zero-vector pair still produces valid orthonormal basis
        let deg = ortho_frame([0.0; 3], [0.0; 3]);
        assert!((dot3(cross3(deg[0], deg[1]), deg[2]) - 1.0).abs() < 1e-14);

        let a = Obb {
            c: [0.0, 0.0, 0.0],
            e: WORLD,
            r: [1.0, 1.0, 1.0],
        };
        let b = Obb {
            c: [4.0, 0.0, 0.0],
            e: WORLD,
            r: [1.0, 1.0, 1.0],
        };
        assert!((obb_distance(&a, &b) - 2.0).abs() < 1e-10);
        assert!((obb_point_distance(&a, [4.0, 5.0, 0.0]) - 5.0).abs() < 1e-14);
        assert_eq!(obb_size(&a), 1.0);

        // Point OBB delegates to exact obb_point_distance
        let pt = Obb {
            c: [4.0, 5.0, 0.0],
            e: WORLD,
            r: [0.0, 0.0, 0.0],
        };
        assert!((obb_distance(&a, &pt) - 5.0).abs() < 1e-14);
        assert!((obb_distance(&pt, &a) - 5.0).abs() < 1e-14);

        // Overlapping boxes have distance 0
        let c = Obb {
            c: [1.5, 0.0, 0.0],
            e: WORLD,
            r: [1.0, 1.0, 1.0],
        };
        assert_eq!(obb_distance(&a, &c), 0.0);

        // obb_of_points contains all input points
        let pts = [[1.0, 2.0, 3.0], [4.0, -1.0, 5.0], [-2.0, 0.5, 2.0]];
        let box_pts = obb_of_points(f, pts[0], pts);
        for p in pts {
            assert!(obb_point_distance(&box_pts, p) < 1e-12);
        }
    }
}
