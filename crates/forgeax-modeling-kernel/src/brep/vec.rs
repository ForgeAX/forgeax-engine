//! Deterministic 2D/3D vector primitives and geometric helpers for the exact B-Rep stage,
//! matching `@forgeax/engine-modeling`'s `src/brep/vec.ts`.

pub use crate::dmath::{acos, exp, log, tan};

pub type P3 = [f64; 3];
pub type P2 = [f64; 2];

pub const PI: f64 = std::f64::consts::PI;
pub const TWO_PI: f64 = 2.0 * std::f64::consts::PI;
pub const HALF_PI: f64 = std::f64::consts::PI / 2.0;

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Bounds3 {
    pub lo: P3,
    pub hi: P3,
}

#[inline]
pub fn clamp(x: f64, lo: f64, hi: f64) -> f64 {
    if x.is_nan() || lo.is_nan() || hi.is_nan() {
        f64::NAN
    } else if x < lo {
        lo
    } else if x > hi {
        hi
    } else {
        x
    }
}

#[inline]
pub fn add3(a: P3, b: P3) -> P3 {
    [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
}

#[inline]
pub fn sub3(a: P3, b: P3) -> P3 {
    [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}

#[inline]
pub fn scale3(a: P3, s: f64) -> P3 {
    [a[0] * s, a[1] * s, a[2] * s]
}

#[inline]
pub fn dot3(a: P3, b: P3) -> f64 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

#[inline]
pub fn cross3(a: P3, b: P3) -> P3 {
    [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    ]
}

#[inline]
pub fn len3(a: P3) -> f64 {
    crate::dmath::hypot3(a[0], a[1], a[2])
}

/// Arithmetic mean in source order.
pub fn centroid(points: &[P3]) -> P3 {
    let mut x = 0.0;
    let mut y = 0.0;
    let mut z = 0.0;
    for p in points {
        x += p[0];
        y += p[1];
        z += p[2];
    }
    let n = points.len() as f64;
    [x / n, y / n, z / n]
}

/// `a + b * s`.
#[inline]
pub fn madd3(a: P3, b: P3, s: f64) -> P3 {
    [a[0] + b[0] * s, a[1] + b[1] * s, a[2] + b[2] * s]
}

#[inline]
pub fn unit3(a: P3) -> P3 {
    let l = len3(a);
    if l == 0.0 {
        a
    } else {
        [a[0] / l, a[1] / l, a[2] / l]
    }
}

#[inline]
pub fn dist3(a: P3, b: P3) -> f64 {
    let x = a[0] - b[0];
    let y = a[1] - b[1];
    let z = a[2] - b[2];
    crate::dmath::hypot3(x, y, z)
}

#[inline]
pub fn neg3(a: P3) -> P3 {
    [-a[0], -a[1], -a[2]]
}

#[inline]
pub fn lerp3(a: P3, b: P3, t: f64) -> P3 {
    [
        a[0] + (b[0] - a[0]) * t,
        a[1] + (b[1] - a[1]) * t,
        a[2] + (b[2] - a[2]) * t,
    ]
}

#[inline]
pub fn add2(a: P2, b: P2) -> P2 {
    [a[0] + b[0], a[1] + b[1]]
}

#[inline]
pub fn sub2(a: P2, b: P2) -> P2 {
    [a[0] - b[0], a[1] - b[1]]
}

#[inline]
pub fn scale2(a: P2, s: f64) -> P2 {
    [a[0] * s, a[1] * s]
}

#[inline]
pub fn madd2(a: P2, b: P2, s: f64) -> P2 {
    [a[0] + b[0] * s, a[1] + b[1] * s]
}

#[inline]
pub fn dot2(a: P2, b: P2) -> f64 {
    a[0] * b[0] + a[1] * b[1]
}

#[inline]
pub fn cross2(a: P2, b: P2) -> f64 {
    a[0] * b[1] - a[1] * b[0]
}

#[inline]
pub fn len2(a: P2) -> f64 {
    crate::dmath::hypot2(a[0], a[1])
}

#[inline]
pub fn dist2(a: P2, b: P2) -> f64 {
    crate::dmath::hypot2(a[0] - b[0], a[1] - b[1])
}

#[inline]
pub fn unit2(a: P2) -> P2 {
    let l = len2(a);
    if l == 0.0 {
        a
    } else {
        [a[0] / l, a[1] / l]
    }
}

#[inline]
pub fn neg2(a: P2) -> P2 {
    [-a[0], -a[1]]
}

#[inline]
pub fn lerp2(a: P2, b: P2, t: f64) -> P2 {
    [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]
}

pub fn bounds_of(pts: &[P3]) -> Bounds3 {
    let mut lx = f64::INFINITY;
    let mut ly = f64::INFINITY;
    let mut lz = f64::INFINITY;
    let mut hx = f64::NEG_INFINITY;
    let mut hy = f64::NEG_INFINITY;
    let mut hz = f64::NEG_INFINITY;
    for &[x, y, z] in pts {
        if x < lx {
            lx = x;
        }
        if y < ly {
            ly = y;
        }
        if z < lz {
            lz = z;
        }
        if x > hx {
            hx = x;
        }
        if y > hy {
            hy = y;
        }
        if z > hz {
            hz = z;
        }
    }
    Bounds3 {
        lo: [lx, ly, lz],
        hi: [hx, hy, hz],
    }
}

#[inline]
pub fn bounds_diag(bounds: &Bounds3) -> f64 {
    dist3(bounds.hi, bounds.lo)
}

/// Crossing-number containment in the polygon's plane. Drop the dominant normal axis.
pub fn contains_projected<T, F>(ring: &[T], point: P3, normal: P3, position: F) -> bool
where
    F: Fn(&T) -> P3,
{
    if ring.is_empty() {
        return false;
    }
    let nx = normal[0].abs();
    let ny = normal[1].abs();
    let nz = normal[2].abs();
    let axis = if nx >= ny && nx >= nz {
        0
    } else if ny >= nz {
        1
    } else {
        2
    };
    let u = (axis + 1) % 3;
    let v = (axis + 2) % 3;
    let pu = point[u];
    let pv = point[v];
    let mut last = position(&ring[ring.len() - 1]);
    let mut inside = false;
    for element in ring {
        let p = position(element);
        let au = p[u];
        let av = p[v];
        let bu = last[u];
        let bv = last[v];
        if (av > pv) != (bv > pv) && pu < ((bu - au) * (pv - av)) / (bv - av) + au {
            inside = !inside;
        }
        last = p;
    }
    inside
}

/// Right-handed orthonormal pair `(u, v)` perpendicular to unit normal `n` (`n x u = v`).
pub fn ortho_basis(n: P3) -> (P3, P3) {
    let seed: P3 = if n[0].abs() < 0.9 {
        [1.0, 0.0, 0.0]
    } else {
        [0.0, 1.0, 0.0]
    };
    let u = unit3(cross3(n, seed));
    (u, cross3(n, u))
}

/// Distance from `p` to the closed segment `[a, b]`.
pub fn point_segment_dist3(p: P3, a: P3, b: P3) -> f64 {
    let e = sub3(b, a);
    let l2 = dot3(e, e);
    let t = if l2 == 0.0 {
        0.0
    } else {
        clamp(dot3(sub3(p, a), e) / l2, 0.0, 1.0)
    };
    dist3(p, madd3(a, e, t))
}

/// Distance from `p` to the nearest boundary segment of a closed 3D polygon ring.
pub fn ring_boundary_dist3(ring: &[P3], p: P3) -> f64 {
    let n = ring.len();
    let mut best = f64::INFINITY;
    for i in 0..n {
        let d = point_segment_dist3(p, ring[i], ring[(i + 1) % n]);
        if d.is_nan() {
            return f64::NAN;
        }
        if d < best {
            best = d;
        }
    }
    best
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn vec3_and_vec2_algebra_identities() {
        let a = [1.0, 2.0, 3.0];
        let b = [4.0, -5.0, 6.0];
        assert_eq!(add3(a, b), [5.0, -3.0, 9.0]);
        assert_eq!(sub3(a, b), [-3.0, 7.0, -3.0]);
        assert_eq!(scale3(a, 2.0), [2.0, 4.0, 6.0]);
        assert_eq!(madd3(a, b, 0.5), [3.0, -0.5, 6.0]);
        assert_eq!(neg3(a), [-1.0, -2.0, -3.0]);
        assert_eq!(dot3(a, b), 12.0);
        assert_eq!(cross3([1.0, 0.0, 0.0], [0.0, 1.0, 0.0]), [0.0, 0.0, 1.0]);
        assert_eq!(len3([3.0, 4.0, 0.0]), 5.0);
        assert_eq!(dist3([1.0, 2.0, 3.0], [4.0, 6.0, 3.0]), 5.0);
        assert_eq!(unit3([0.0, 0.0, 0.0]), [0.0, 0.0, 0.0]);
        assert!((len3(unit3([3.0, 4.0, 12.0])) - 1.0).abs() < 1e-15);
        assert_eq!(lerp3([0.0, 0.0, 0.0], [2.0, 4.0, 6.0], 0.25), [0.5, 1.0, 1.5]);
        assert_eq!(
            centroid(&[[0.0, 0.0, 0.0], [3.0, 6.0, 9.0]]),
            [1.5, 3.0, 4.5]
        );

        let u = [3.0, 4.0];
        let v = [1.0, -2.0];
        assert_eq!(add2(u, v), [4.0, 2.0]);
        assert_eq!(sub2(u, v), [2.0, 6.0]);
        assert_eq!(scale2(u, 0.5), [1.5, 2.0]);
        assert_eq!(madd2(u, v, 2.0), [5.0, 0.0]);
        assert_eq!(dot2(u, v), -5.0);
        assert_eq!(cross2(u, v), -10.0);
        assert_eq!(len2(u), 5.0);
        assert_eq!(dist2([1.0, 1.0], [4.0, 5.0]), 5.0);
        assert_eq!(unit2([0.0, 0.0]), [0.0, 0.0]);
        assert_eq!(unit2([3.0, 4.0]), [0.6, 0.8]);
        assert_eq!(neg2(u), [-3.0, -4.0]);
        assert_eq!(lerp2([0.0, 2.0], [4.0, 6.0], 0.5), [2.0, 4.0]);

        assert_eq!(clamp(5.0, 0.0, 1.0), 1.0);
        assert_eq!(clamp(-2.0, 0.0, 1.0), 0.0);
        assert_eq!(clamp(0.4, 0.0, 1.0), 0.4);
        assert!(clamp(f64::NAN, 0.0, 1.0).is_nan());
    }

    #[test]
    fn ortho_basis_is_right_handed_for_all_axes() {
        for n in [
            [1.0, 0.0, 0.0],
            [-1.0, 0.0, 0.0],
            [0.0, 1.0, 0.0],
            [0.0, 0.0, 1.0],
            unit3([1.0, 2.0, 3.0]),
            unit3([0.95, 0.2, 0.2]),
        ] {
            let (u, v) = ortho_basis(n);
            assert!((len3(u) - 1.0).abs() < 1e-14);
            assert!((len3(v) - 1.0).abs() < 1e-14);
            assert!(dot3(n, u).abs() < 1e-14);
            assert!(dot3(n, v).abs() < 1e-14);
            assert!(dot3(u, v).abs() < 1e-14);
            // Right-handed: n x u = v => (u x v) . n = 1
            assert!((dot3(cross3(u, v), n) - 1.0).abs() < 1e-14);
        }
    }

    #[test]
    fn bounds_and_projected_containment_and_ring_distance() {
        let ring = [
            [0.0, 0.0, 5.0],
            [4.0, 0.0, 5.0],
            [4.0, 4.0, 5.0],
            [0.0, 4.0, 5.0],
        ];
        let b = bounds_of(&ring);
        assert_eq!(b.lo, [0.0, 0.0, 5.0]);
        assert_eq!(b.hi, [4.0, 4.0, 5.0]);
        assert!((bounds_diag(&b) - (32.0_f64).sqrt()).abs() < 1e-15);

        assert!(contains_projected(&ring, [2.0, 2.0, 5.0], [0.0, 0.0, 1.0], |p| *p));
        assert!(!contains_projected(&ring, [5.0, 2.0, 5.0], [0.0, 0.0, 1.0], |p| *p));
        assert!(!contains_projected::<P3, _>(&[], [0.0, 0.0, 0.0], [0.0, 0.0, 1.0], |p| *p));

        assert_eq!(point_segment_dist3([2.0, 3.0, 0.0], [0.0, 0.0, 0.0], [4.0, 0.0, 0.0]), 3.0);
        assert_eq!(point_segment_dist3([0.0, 3.0, 0.0], [0.0, 0.0, 0.0], [0.0, 0.0, 0.0]), 3.0);
        assert_eq!(ring_boundary_dist3(&ring, [1.0, 2.0, 5.0]), 1.0);
        assert_eq!(ring_boundary_dist3(&[], [0.0, 0.0, 0.0]), f64::INFINITY);
    }
}
