//! Shared geometric queries for remesh, simplify, tiling, and shell:
//! exact orientation predicates (`orient2d`, `orient3d`), triangle contact & distance,
//! `PrimitiveGrid`, `ClearanceGrid`, `solve_symmetric`, Hausdorff & volume metrics,
//! and 2-RoSy `LineField`.

use std::collections::{BTreeSet, HashMap, HashSet};

use crate::mesh::geom::{cross, dot, length, sub, Vec3};

// ---- Exact orientation predicates (Shewchuk filter + exact BigInt fallback) ----------------

const EPSILON: f64 = 1.1102230246251565e-16; // 2^-53
const CCW_ERR_BOUND: f64 = (3.0 + 16.0 * EPSILON) * EPSILON;
const O3D_ERR_BOUND: f64 = (7.0 + 56.0 * EPSILON) * EPSILON;

#[derive(Clone, Debug, Default)]
struct BigInt {
    neg: bool,
    limbs: Vec<u32>, // little-endian base 2^32, no trailing zeros
}

impl BigInt {
    fn zero() -> Self {
        Self {
            neg: false,
            limbs: Vec::new(),
        }
    }

    fn from_i128(v: i128) -> Self {
        if v == 0 {
            return Self::zero();
        }
        let neg = v < 0;
        let mut mag = v.unsigned_abs();
        let mut limbs = Vec::new();
        while mag > 0 {
            limbs.push((mag & 0xffff_ffff) as u32);
            mag >>= 32;
        }
        Self { neg, limbs }
    }

    fn normalize(&mut self) {
        while self.limbs.last() == Some(&0) {
            self.limbs.pop();
        }
        if self.limbs.is_empty() {
            self.neg = false;
        }
    }

    fn sign(&self) -> i32 {
        if self.limbs.is_empty() {
            0
        } else if self.neg {
            -1
        } else {
            1
        }
    }

    fn shl(&self, bits: usize) -> Self {
        if self.limbs.is_empty() || bits == 0 {
            return self.clone();
        }
        let word_shift = bits / 32;
        let bit_shift = bits % 32;
        let mut out = vec![0u32; word_shift + self.limbs.len() + 1];
        let mut carry = 0u64;
        for (i, &w) in self.limbs.iter().enumerate() {
            let v = ((w as u64) << bit_shift) | carry;
            out[i + word_shift] = (v & 0xffff_ffff) as u32;
            carry = v >> 32;
        }
        if carry > 0 {
            out[word_shift + self.limbs.len()] = carry as u32;
        }
        let mut res = Self {
            neg: self.neg,
            limbs: out,
        };
        res.normalize();
        res
    }

    fn cmp_abs(a: &[u32], b: &[u32]) -> std::cmp::Ordering {
        a.len()
            .cmp(&b.len())
            .then_with(|| a.iter().rev().cmp(b.iter().rev()))
    }

    fn add_abs(a: &[u32], b: &[u32]) -> Vec<u32> {
        let n = a.len().max(b.len());
        let mut out = Vec::with_capacity(n + 1);
        let mut carry = 0u64;
        for i in 0..n {
            let av = *a.get(i).unwrap_or(&0) as u64;
            let bv = *b.get(i).unwrap_or(&0) as u64;
            let s = av + bv + carry;
            out.push((s & 0xffff_ffff) as u32);
            carry = s >> 32;
        }
        if carry > 0 {
            out.push(carry as u32);
        }
        out
    }

    fn sub_abs(a: &[u32], b: &[u32]) -> Vec<u32> {
        // assumes |a| >= |b|
        let mut out = Vec::with_capacity(a.len());
        let mut borrow = 0i64;
        for i in 0..a.len() {
            let av = a[i] as i64;
            let bv = *b.get(i).unwrap_or(&0) as i64;
            let mut d = av - bv - borrow;
            if d < 0 {
                d += 1i64 << 32;
                borrow = 1;
            } else {
                borrow = 0;
            }
            out.push(d as u32);
        }
        out
    }

    fn add(&self, other: &Self) -> Self {
        if self.neg == other.neg {
            let mut res = Self {
                neg: self.neg,
                limbs: Self::add_abs(&self.limbs, &other.limbs),
            };
            res.normalize();
            return res;
        }
        match Self::cmp_abs(&self.limbs, &other.limbs) {
            std::cmp::Ordering::Equal => Self::zero(),
            std::cmp::Ordering::Greater => {
                let mut res = Self {
                    neg: self.neg,
                    limbs: Self::sub_abs(&self.limbs, &other.limbs),
                };
                res.normalize();
                res
            }
            std::cmp::Ordering::Less => {
                let mut res = Self {
                    neg: other.neg,
                    limbs: Self::sub_abs(&other.limbs, &self.limbs),
                };
                res.normalize();
                res
            }
        }
    }

    fn sub(&self, other: &Self) -> Self {
        let mut neg_other = other.clone();
        if !neg_other.limbs.is_empty() {
            neg_other.neg = !neg_other.neg;
        }
        self.add(&neg_other)
    }

    fn mul(&self, other: &Self) -> Self {
        if self.limbs.is_empty() || other.limbs.is_empty() {
            return Self::zero();
        }
        let mut out = vec![0u32; self.limbs.len() + other.limbs.len()];
        for (i, &a) in self.limbs.iter().enumerate() {
            let mut carry = 0u64;
            for (j, &b) in other.limbs.iter().enumerate() {
                let v = (a as u64) * (b as u64) + (out[i + j] as u64) + carry;
                out[i + j] = (v & 0xffff_ffff) as u32;
                carry = v >> 32;
            }
            out[i + other.limbs.len()] = carry as u32;
        }
        let mut res = Self {
            neg: self.neg != other.neg,
            limbs: out,
        };
        res.normalize();
        res
    }
}

fn dyadic(x: f64) -> (i128, i32) {
    if x == 0.0 {
        return (0, 0);
    }
    let bits = x.to_bits();
    let neg = (bits >> 63) != 0;
    let exp = ((bits >> 52) & 0x7ff) as i32;
    let frac = bits & ((1u64 << 52) - 1);
    let (m, e) = if exp != 0 {
        ((frac | (1u64 << 52)) as i128, exp - 1075)
    } else {
        (frac as i128, -1074)
    };
    (if neg { -m } else { m }, e)
}

fn scaled_bigints(values: &[f64]) -> Vec<BigInt> {
    let parts: Vec<(i128, i32)> = values.iter().map(|&v| dyadic(v)).collect();
    let mut base = 0i32;
    for &(m, e) in &parts {
        if m != 0 && e < base {
            base = e;
        }
    }
    parts
        .into_iter()
        .map(|(m, e)| {
            if m == 0 {
                BigInt::zero()
            } else {
                BigInt::from_i128(m).shl((e - base) as usize)
            }
        })
        .collect()
}

/// Positive when a, b, c turn counter-clockwise, negative clockwise, zero when collinear.
pub fn orient2d(ax: f64, ay: f64, bx: f64, by: f64, cx: f64, cy: f64) -> f64 {
    let left = (ax - cx) * (by - cy);
    let right = (ay - cy) * (bx - cx);
    let det = left - right;
    if det.abs() > CCW_ERR_BOUND * (left.abs() + right.abs()) {
        return det;
    }
    if (ax == cx && bx == cx) || (ay == cy && by == cy) {
        return 0.0;
    }
    if (ax == cx && ay == cy) || (bx == cx && by == cy) || (ax == bx && ay == by) {
        return 0.0;
    }
    let v = scaled_bigints(&[ax, ay, bx, by, cx, cy]);
    let l = v[0].sub(&v[4]).mul(&v[3].sub(&v[5]));
    let r = v[1].sub(&v[5]).mul(&v[2].sub(&v[4]));
    let exact = l.sub(&r).sign();
    if exact == 0 {
        0.0
    } else {
        (exact as f64) * det.abs().max(f64::MIN_POSITIVE)
    }
}

fn exactly_coplanar(a: Vec3, b: Vec3, c: Vec3, d: Vec3) -> bool {
    for k in 0..3 {
        let x = d[k];
        if a[k] == x && b[k] == x && c[k] == x {
            return true;
        }
    }
    a == d || b == d || c == d || a == b || b == c || a == c
}

/// Positive when d lies below the plane through a, b, c (CCW seen from above), negative above, 0 coplanar.
pub fn orient3d(a: Vec3, b: Vec3, c: Vec3, d: Vec3) -> f64 {
    let adx = a[0] - d[0];
    let ady = a[1] - d[1];
    let adz = a[2] - d[2];
    let bdx = b[0] - d[0];
    let bdy = b[1] - d[1];
    let bdz = b[2] - d[2];
    let cdx = c[0] - d[0];
    let cdy = c[1] - d[1];
    let cdz = c[2] - d[2];
    let bc = bdx * cdy - cdx * bdy;
    let ca = cdx * ady - adx * cdy;
    let ab = adx * bdy - bdx * ady;
    let det = adz * bc + bdz * ca + cdz * ab;
    let permanent = ((bdx * cdy).abs() + (cdx * bdy).abs()) * adz.abs()
        + ((cdx * ady).abs() + (adx * cdy).abs()) * bdz.abs()
        + ((adx * bdy).abs() + (bdx * ady).abs()) * cdz.abs();
    if det.abs() > O3D_ERR_BOUND * permanent {
        return det;
    }
    if exactly_coplanar(a, b, c, d) {
        return 0.0;
    }
    let v = scaled_bigints(&[
        a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2], d[0], d[1], d[2],
    ]);
    let ex = v[0].sub(&v[9]);
    let ey = v[1].sub(&v[10]);
    let ez = v[2].sub(&v[11]);
    let fx = v[3].sub(&v[9]);
    let fy = v[4].sub(&v[10]);
    let fz = v[5].sub(&v[11]);
    let gx = v[6].sub(&v[9]);
    let gy = v[7].sub(&v[10]);
    let gz = v[8].sub(&v[11]);
    let term1 = ez.mul(&fx.mul(&gy).sub(&gx.mul(&fy)));
    let term2 = fz.mul(&gx.mul(&ey).sub(&ex.mul(&gy)));
    let term3 = gz.mul(&ex.mul(&fy).sub(&fx.mul(&ey)));
    let exact = term1.add(&term2).add(&term3).sign();
    if exact == 0 {
        0.0
    } else {
        (exact as f64) * det.abs().max(f64::MIN_POSITIVE)
    }
}

// ---- Triangle contact & distance -----------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Contact {
    None,
    Touch,
    Cross,
}

#[inline]
fn strongest(a: Contact, b: Contact) -> Contact {
    match (a, b) {
        (Contact::Cross, _) | (_, Contact::Cross) => Contact::Cross,
        (Contact::Touch, _) | (_, Contact::Touch) => Contact::Touch,
        _ => Contact::None,
    }
}

#[inline]
fn sign_f64(x: f64) -> i32 {
    if x > 0.0 {
        1
    } else if x < 0.0 {
        -1
    } else {
        0
    }
}

fn drop_axis(t: &[Vec3; 3]) -> (usize, usize) {
    let u = sub(t[1], t[0]);
    let v = sub(t[2], t[0]);
    let n = [
        (u[1] * v[2] - u[2] * v[1]).abs(),
        (u[2] * v[0] - u[0] * v[2]).abs(),
        (u[0] * v[1] - u[1] * v[0]).abs(),
    ];
    let drop = if n[0] >= n[1] && n[0] >= n[2] {
        0
    } else if n[1] >= n[2] {
        1
    } else {
        2
    };
    ((drop + 1) % 3, (drop + 2) % 3)
}

fn segments_contact_2d(a: [f64; 2], b: [f64; 2], c: [f64; 2], d: [f64; 2]) -> Contact {
    let o = |p: [f64; 2], q: [f64; 2], r: [f64; 2]| sign_f64(orient2d(p[0], p[1], q[0], q[1], r[0], r[1]));
    let d1 = o(a, b, c);
    let d2 = o(a, b, d);
    let d3 = o(c, d, a);
    let d4 = o(c, d, b);
    if d1 * d2 < 0 && d3 * d4 < 0 {
        return Contact::Cross;
    }
    let within = |p: [f64; 2], q: [f64; 2], r: [f64; 2]| {
        p[0].min(q[0]) <= r[0]
            && r[0] <= p[0].max(q[0])
            && p[1].min(q[1]) <= r[1]
            && r[1] <= p[1].max(q[1])
    };
    if (d1 == 0 && within(a, b, c))
        || (d2 == 0 && within(a, b, d))
        || (d3 == 0 && within(c, d, a))
        || (d4 == 0 && within(c, d, b))
    {
        return Contact::Touch;
    }
    Contact::None
}

fn point_in_triangle_2d(p: [f64; 2], t: &[[f64; 2]; 3]) -> Contact {
    let mut signs = [0i32; 3];
    for i in 0..3 {
        let a = t[i];
        let b = t[(i + 1) % 3];
        signs[i] = sign_f64(orient2d(a[0], a[1], b[0], b[1], p[0], p[1]));
    }
    let orient = sign_f64(orient2d(t[0][0], t[0][1], t[1][0], t[1][1], t[2][0], t[2][1]));
    if signs.iter().all(|&s| s == orient) {
        return Contact::Cross;
    }
    if signs.iter().all(|&s| s == orient || s == 0) {
        return Contact::Touch;
    }
    Contact::None
}

fn coplanar_contact(t1: &[Vec3; 3], t2: &[Vec3; 3]) -> Contact {
    let (i, j) = drop_axis(t1);
    let a = [
        [t1[0][i], t1[0][j]],
        [t1[1][i], t1[1][j]],
        [t1[2][i], t1[2][j]],
    ];
    let b = [
        [t2[0][i], t2[0][j]],
        [t2[1][i], t2[1][j]],
        [t2[2][i], t2[2][j]],
    ];
    let ca = [
        (a[0][0] + a[1][0] + a[2][0]) / 3.0,
        (a[0][1] + a[1][1] + a[2][1]) / 3.0,
    ];
    let cb = [
        (b[0][0] + b[1][0] + b[2][0]) / 3.0,
        (b[0][1] + b[1][1] + b[2][1]) / 3.0,
    ];
    let mut edge = Contact::None;
    let mut overlap = point_in_triangle_2d(ca, &b) == Contact::Cross
        || point_in_triangle_2d(cb, &a) == Contact::Cross;
    for k in 0..3 {
        if overlap {
            break;
        }
        for l in 0..3 {
            let e = segments_contact_2d(a[k], a[(k + 1) % 3], b[l], b[(l + 1) % 3]);
            if e == Contact::Cross {
                overlap = true;
            }
            edge = strongest(edge, e);
        }
        let in_a = point_in_triangle_2d(b[k], &a);
        let in_b = point_in_triangle_2d(a[k], &b);
        if in_a == Contact::Cross || in_b == Contact::Cross {
            overlap = true;
        }
        edge = strongest(edge, strongest(in_a, in_b));
    }
    if overlap {
        let n1 = cross(sub(t1[1], t1[0]), sub(t1[2], t1[0]));
        let n2 = cross(sub(t2[1], t2[0]), sub(t2[2], t2[0]));
        return if dot(n1, n2) <= 0.0 {
            Contact::Touch
        } else {
            Contact::Cross
        };
    }
    if edge != Contact::None {
        Contact::Touch
    } else {
        Contact::None
    }
}

fn segment_triangle_sides(p: Vec3, q: Vec3, t: &[Vec3; 3], sp: i32, sq: i32) -> Contact {
    if sp * sq > 0 {
        return Contact::None;
    }
    if sp == 0 && sq == 0 {
        let (i, j) = drop_axis(t);
        let s = [[p[i], p[j]], [q[i], q[j]]];
        let tri = [
            [t[0][i], t[0][j]],
            [t[1][i], t[1][j]],
            [t[2][i], t[2][j]],
        ];
        let mut out = Contact::None;
        for k in 0..3 {
            out = strongest(out, segments_contact_2d(s[0], s[1], tri[k], tri[(k + 1) % 3]));
        }
        let inside = strongest(
            point_in_triangle_2d(s[0], &tri),
            point_in_triangle_2d(s[1], &tri),
        );
        return if out == Contact::None && inside == Contact::None {
            Contact::None
        } else {
            Contact::Touch
        };
    }
    let e0 = sign_f64(orient3d(p, q, t[0], t[1]));
    let e1 = sign_f64(orient3d(p, q, t[1], t[2]));
    let e2 = sign_f64(orient3d(p, q, t[2], t[0]));
    let pierces = (e0 > 0 && e1 > 0 && e2 > 0) || (e0 < 0 && e1 < 0 && e2 < 0);
    let grazes = !pierces && ((e0 >= 0 && e1 >= 0 && e2 >= 0) || (e0 <= 0 && e1 <= 0 && e2 <= 0));
    if !pierces && !grazes {
        return Contact::None;
    }
    if pierces && sp != 0 && sq != 0 {
        Contact::Cross
    } else {
        Contact::Touch
    }
}

pub fn triangle_contact(t1: &[Vec3; 3], t2: &[Vec3; 3]) -> Contact {
    let s20 = sign_f64(orient3d(t1[0], t1[1], t1[2], t2[0]));
    let s21 = sign_f64(orient3d(t1[0], t1[1], t1[2], t2[1]));
    let s22 = sign_f64(orient3d(t1[0], t1[1], t1[2], t2[2]));
    if (s20 > 0 && s21 > 0 && s22 > 0) || (s20 < 0 && s21 < 0 && s22 < 0) {
        return Contact::None;
    }
    let s10 = sign_f64(orient3d(t2[0], t2[1], t2[2], t1[0]));
    let s11 = sign_f64(orient3d(t2[0], t2[1], t2[2], t1[1]));
    let s12 = sign_f64(orient3d(t2[0], t2[1], t2[2], t1[2]));
    if (s10 > 0 && s11 > 0 && s12 > 0) || (s10 < 0 && s11 < 0 && s12 < 0) {
        return Contact::None;
    }
    if s20 == 0 && s21 == 0 && s22 == 0 {
        return coplanar_contact(t1, t2);
    }
    let s1 = [s10, s11, s12];
    let s2 = [s20, s21, s22];
    let mut out = Contact::None;
    for k in 0..3 {
        let next = (k + 1) % 3;
        out = strongest(
            out,
            segment_triangle_sides(t1[k], t1[next], t2, s1[k], s1[next]),
        );
        out = strongest(
            out,
            segment_triangle_sides(t2[k], t2[next], t1, s2[k], s2[next]),
        );
    }
    out
}

fn segment_distance(p: Vec3, q: Vec3, r: Vec3, s: Vec3) -> f64 {
    let d1 = sub(q, p);
    let d2 = sub(s, r);
    let w = sub(p, r);
    let a = dot(d1, d1);
    let e = dot(d2, d2);
    let f = dot(d2, w);
    let (mut sc, mut tc) = (0.0, 0.0);
    if a <= 0.0 && e <= 0.0 {
        // both degenerate
    } else if a <= 0.0 {
        tc = (f / e).clamp(0.0, 1.0);
    } else {
        let c = dot(d1, w);
        if e <= 0.0 {
            sc = (-c / a).clamp(0.0, 1.0);
        } else {
            let b = dot(d1, d2);
            let denom = a * e - b * b;
            sc = if denom > 0.0 {
                ((b * f - c * e) / denom).clamp(0.0, 1.0)
            } else {
                0.0
            };
            tc = (b * sc + f) / e;
            if tc < 0.0 {
                tc = 0.0;
                sc = (-c / a).clamp(0.0, 1.0);
            } else if tc > 1.0 {
                tc = 1.0;
                sc = ((b - c) / a).clamp(0.0, 1.0);
            }
        }
    }
    let x = w[0] + d1[0] * sc - d2[0] * tc;
    let y = w[1] + d1[1] * sc - d2[1] * tc;
    let z = w[2] + d1[2] * sc - d2[2] * tc;
    (x * x + y * y + z * z).sqrt()
}

pub fn triangle_distance(t1: &[Vec3; 3], t2: &[Vec3; 3]) -> f64 {
    if triangle_contact(t1, t2) != Contact::None {
        return 0.0;
    }
    let mut d = f64::INFINITY;
    let mut scratch = [0.0; 6];
    for i in 0..3 {
        let d1 = triangle_distance2(t1[i], t2[0], t2[1], t2[2], &mut scratch).sqrt();
        let d2 = triangle_distance2(t2[i], t1[0], t1[1], t1[2], &mut scratch).sqrt();
        d = d.min(d1).min(d2);
        for j in 0..3 {
            d = d.min(segment_distance(
                t1[i],
                t1[(i + 1) % 3],
                t2[j],
                t2[(j + 1) % 3],
            ));
        }
    }
    d
}

// ---- Closest point & PrimitiveGrid (Ericson 5.1.5) -----------------------------------------

#[inline]
fn settle_closest(
    p: Vec3,
    a: Vec3,
    b: Vec3,
    c: Vec3,
    u: f64,
    v: f64,
    w: f64,
    out: &mut [f64; 6],
) -> f64 {
    let qx = a[0] * u + b[0] * v + c[0] * w;
    let qy = a[1] * u + b[1] * v + c[1] * w;
    let qz = a[2] * u + b[2] * v + c[2] * w;
    out[0] = qx;
    out[1] = qy;
    out[2] = qz;
    out[3] = u;
    out[4] = v;
    out[5] = w;
    let dx = p[0] - qx;
    let dy = p[1] - qy;
    let dz = p[2] - qz;
    dx * dx + dy * dy + dz * dz
}

pub fn segment_distance2(p: Vec3, e: Vec3, f: Vec3, out: &mut [f64; 6]) -> f64 {
    let d0 = f[0] - e[0];
    let d1 = f[1] - e[1];
    let d2 = f[2] - e[2];
    let len2 = d0 * d0 + d1 * d1 + d2 * d2;
    let t = if len2 > 0.0 {
        (((p[0] - e[0]) * d0 + (p[1] - e[1]) * d1 + (p[2] - e[2]) * d2) / len2).clamp(0.0, 1.0)
    } else {
        0.0
    };
    settle_closest(p, e, f, [0.0; 3], 1.0 - t, t, 0.0, out)
}

pub fn triangle_distance2(p: Vec3, a: Vec3, b: Vec3, c: Vec3, out: &mut [f64; 6]) -> f64 {
    let ab = sub(b, a);
    let ac = sub(c, a);
    let ap = sub(p, a);
    let d1 = dot(ab, ap);
    let d2 = dot(ac, ap);
    if d1 <= 0.0 && d2 <= 0.0 {
        return settle_closest(p, a, b, c, 1.0, 0.0, 0.0, out);
    }
    let bp = sub(p, b);
    let d3 = dot(ab, bp);
    let d4 = dot(ac, bp);
    if d3 >= 0.0 && d4 <= d3 {
        return settle_closest(p, a, b, c, 0.0, 1.0, 0.0, out);
    }
    let vc = d1 * d4 - d3 * d2;
    if vc <= 0.0 && d1 >= 0.0 && d3 <= 0.0 {
        let v = d1 / (d1 - d3);
        return settle_closest(p, a, b, c, 1.0 - v, v, 0.0, out);
    }
    let cp = sub(p, c);
    let d5 = dot(ab, cp);
    let d6 = dot(ac, cp);
    if d6 >= 0.0 && d5 <= d6 {
        return settle_closest(p, a, b, c, 0.0, 0.0, 1.0, out);
    }
    let vb = d5 * d2 - d1 * d6;
    if vb <= 0.0 && d2 >= 0.0 && d6 <= 0.0 {
        let w = d2 / (d2 - d6);
        return settle_closest(p, a, b, c, 1.0 - w, 0.0, w, out);
    }
    let va = d3 * d6 - d5 * d4;
    if va <= 0.0 && (d4 - d3) >= 0.0 && (d5 - d6) >= 0.0 {
        let w = (d4 - d3) / ((d4 - d3) + (d5 - d6));
        return settle_closest(p, a, b, c, 0.0, 1.0 - w, w, out);
    }
    let denom = 1.0 / (va + vb + vc);
    let v = vb * denom;
    let w = vc * denom;
    if v.is_finite() && w.is_finite() {
        return settle_closest(p, a, b, c, 1.0 - v - w, v, w, out);
    }
    let mut scratch = [0.0; 6];
    let mut best = f64::INFINITY;
    let edges = [(a, b, 0usize), (b, c, 1usize), (c, a, 2usize)];
    for (e, f, k) in edges {
        let d = segment_distance2(p, e, f, &mut scratch);
        if d < best {
            best = d;
            let t = scratch[4];
            let mut weights = [0.0; 3];
            weights[k] = 1.0 - t;
            weights[(k + 1) % 3] = t;
            out[0] = scratch[0];
            out[1] = scratch[1];
            out[2] = scratch[2];
            out[3] = weights[0];
            out[4] = weights[1];
            out[5] = weights[2];
        }
    }
    best
}

pub struct IndexHit {
    pub distance2: f64,
    pub point: Vec3,
    pub weights: Vec3,
    pub index: usize,
}

pub struct PrimitiveGrid {
    points: Vec<f64>,
    corners: Vec<i32>,
    cells: HashMap<usize, Vec<usize>>,
    min: Vec3,
    cell: f64,
    dims: [usize; 3],
    mark: Vec<i32>,
    query: i32,
    count: usize,
}

impl PrimitiveGrid {
    pub fn new(points: Vec<f64>, corners: Vec<i32>, cell_size: Option<f64>) -> Self {
        let count = corners.len() / 3;
        let mark = vec![0i32; count];
        if count == 0 {
            return Self {
                points,
                corners,
                cells: HashMap::new(),
                min: [0.0; 3],
                cell: 1.0,
                dims: [1, 1, 1],
                mark,
                query: 0,
                count: 0,
            };
        }
        let mut min = [f64::INFINITY; 3];
        let mut max = [f64::NEG_INFINITY; 3];
        let mut extent = 0.0;
        for t in 0..count {
            let mut lo = [f64::INFINITY; 3];
            let mut hi = [f64::NEG_INFINITY; 3];
            for k in 0..3 {
                let v = corners[t * 3 + k] as usize;
                for d in 0..3 {
                    let x = points[v * 3 + d];
                    if x < lo[d] {
                        lo[d] = x;
                    }
                    if x > hi[d] {
                        hi[d] = x;
                    }
                }
            }
            extent += (hi[0] - lo[0]).max(hi[1] - lo[1]).max(hi[2] - lo[2]);
            for d in 0..3 {
                if lo[d] < min[d] {
                    min[d] = lo[d];
                }
                if hi[d] > max[d] {
                    max[d] = hi[d];
                }
            }
        }
        let span = (max[0] - min[0])
            .max(max[1] - min[1])
            .max(max[2] - min[2])
            .max(1e-12);
        let cell = cell_size
            .unwrap_or(extent / (count as f64))
            .max(span / 160.0)
            .max(1e-12);
        let dims = [
            (((max[0] - min[0]) / cell).floor() as isize + 1).max(1) as usize,
            (((max[1] - min[1]) / cell).floor() as isize + 1).max(1) as usize,
            (((max[2] - min[2]) / cell).floor() as isize + 1).max(1) as usize,
        ];
        let mut cells: HashMap<usize, Vec<usize>> = HashMap::new();
        for t in 0..count {
            let mut lo = [0usize; 3];
            let mut hi = [0usize; 3];
            for d in 0..3 {
                let mut a = f64::INFINITY;
                let mut b = f64::NEG_INFINITY;
                for k in 0..3 {
                    let x = points[(corners[t * 3 + k] as usize) * 3 + d];
                    if x < a {
                        a = x;
                    }
                    if x > b {
                        b = x;
                    }
                }
                lo[d] = (((a - min[d]) / cell).floor() as isize).clamp(0, dims[d] as isize - 1)
                    as usize;
                hi[d] = (((b - min[d]) / cell).floor() as isize).clamp(0, dims[d] as isize - 1)
                    as usize;
            }
            for z in lo[2]..=hi[2] {
                for y in lo[1]..=hi[1] {
                    for x in lo[0]..=hi[0] {
                        let key = x + dims[0] * (y + dims[1] * z);
                        cells.entry(key).or_default().push(t);
                    }
                }
            }
        }
        Self {
            points,
            corners,
            cells,
            min,
            cell,
            dims,
            mark,
            query: 0,
            count,
        }
    }

    #[inline]
    fn key(&self, x: usize, y: usize, z: usize) -> usize {
        x + self.dims[0] * (y + self.dims[1] * z)
    }

    /// Return all primitive indices whose grid buckets overlap the AABB `[p - radius, p + radius]`.
    pub fn near(&mut self, p: Vec3, radius: f64) -> Vec<usize> {
        if self.count == 0 {
            return Vec::new();
        }
        self.query += 1;
        let query = self.query;
        let h = self.cell;
        let mut lo = [0usize; 3];
        let mut hi = [0usize; 3];
        for d in 0..3 {
            let a = (((p[d] - radius - self.min[d]) / h).floor() as isize)
                .clamp(0, self.dims[d] as isize - 1);
            let b = (((p[d] + radius - self.min[d]) / h).floor() as isize)
                .clamp(0, self.dims[d] as isize - 1);
            if a > b {
                return Vec::new();
            }
            lo[d] = a as usize;
            hi[d] = b as usize;
        }
        let mut out = Vec::new();
        for z in lo[2]..=hi[2] {
            for y in lo[1]..=hi[1] {
                for x in lo[0]..=hi[0] {
                    if let Some(list) = self.cells.get(&self.key(x, y, z)) {
                        for &t in list {
                            if self.mark[t] != query {
                                self.mark[t] = query;
                                out.push(t);
                            }
                        }
                    }
                }
            }
        }
        out
    }

    #[inline]
    fn distance2(&self, t: usize, p: Vec3, out: &mut [f64; 6]) -> f64 {
        let a = (self.corners[t * 3] as usize) * 3;
        let b = (self.corners[t * 3 + 1] as usize) * 3;
        let c = (self.corners[t * 3 + 2] as usize) * 3;
        let pa = [self.points[a], self.points[a + 1], self.points[a + 2]];
        let pb = [self.points[b], self.points[b + 1], self.points[b + 2]];
        if b == c {
            return segment_distance2(p, pa, pb, out);
        }
        let pc = [self.points[c], self.points[c + 1], self.points[c + 2]];
        triangle_distance2(p, pa, pb, pc, out)
    }

    pub fn closest<A, V>(&mut self, p: Vec3, mut accept: A, mut visit: V) -> Option<IndexHit>
    where
        A: FnMut(usize) -> bool,
        V: FnMut(usize),
    {
        if self.count == 0 {
            return None;
        }
        self.query += 1;
        let query = self.query;
        let h = self.cell;
        let c = [
            ((p[0] - self.min[0]) / h).floor() as isize,
            ((p[1] - self.min[1]) / h).floor() as isize,
            ((p[2] - self.min[2]) / h).floor() as isize,
        ];
        let mut inner = f64::INFINITY;
        for d in 0..3 {
            let f = p[d] - (self.min[d] + (c[d] as f64) * h);
            inner = inner.min(f).min(h - f);
        }
        let reach = (0..3)
            .map(|d| c[d].abs().max((self.dims[d] as isize - 1 - c[d]).abs()))
            .max()
            .unwrap_or(0);
        let mut best_d2 = f64::INFINITY;
        let mut best_t: Option<usize> = None;
        let mut scratch = [0.0; 6];
        let mut best = [0.0; 6];
        for r in 0..=reach {
            if r > 0 && best_t.is_some() {
                let bound = ((r - 1) as f64) * h + inner;
                if bound * bound > best_d2 {
                    break;
                }
            }
            let mut tested = 0usize;
            for z in (c[2] - r)..=(c[2] + r) {
                if z < 0 || z >= self.dims[2] as isize {
                    continue;
                }
                let zu = z as usize;
                let dz = 0.0f64
                    .max(self.min[2] + (z as f64) * h - p[2])
                    .max(p[2] - (self.min[2] + ((z + 1) as f64) * h));
                for y in (c[1] - r)..=(c[1] + r) {
                    if y < 0 || y >= self.dims[1] as isize {
                        continue;
                    }
                    let yu = y as usize;
                    let dy = 0.0f64
                        .max(self.min[1] + (y as f64) * h - p[1])
                        .max(p[1] - (self.min[1] + ((y + 1) as f64) * h));
                    let shell_yz = (z - c[2]).abs() == r || (y - c[1]).abs() == r;
                    for x in (c[0] - r)..=(c[0] + r) {
                        if x < 0 || x >= self.dims[0] as isize {
                            continue;
                        }
                        if !shell_yz && (x - c[0]).abs() != r {
                            continue;
                        }
                        let xu = x as usize;
                        let key = self.key(xu, yu, zu);
                        let Some(list) = self.cells.get(&key) else {
                            continue;
                        };
                        let dx = 0.0f64
                            .max(self.min[0] + (x as f64) * h - p[0])
                            .max(p[0] - (self.min[0] + ((x + 1) as f64) * h));
                        if dx * dx + dy * dy + dz * dz > best_d2 {
                            continue;
                        }
                        for &t in list {
                            if self.mark[t] == query {
                                continue;
                            }
                            self.mark[t] = query;
                            if !accept(t) {
                                continue;
                            }
                            tested += 1;
                            let d2 = self.distance2(t, p, &mut scratch);
                            if d2 < best_d2 || (d2 == best_d2 && best_t.is_none_or(|bt| t < bt)) {
                                best_d2 = d2;
                                best_t = Some(t);
                                best = scratch;
                            }
                        }
                    }
                }
            }
            visit(tested + 1);
        }
        best_t.map(|index| IndexHit {
            distance2: best_d2,
            point: [best[0], best[1], best[2]],
            weights: [best[3], best[4], best[5]],
            index,
        })
    }
}

// ---- ClearanceGrid -------------------------------------------------------------------------

pub struct ClearanceGrid {
    cells: HashMap<i64, Vec<i32>>,
    at: HashMap<i32, Vec<i64>>,
    boxes: HashMap<i32, (Vec3, Vec3)>,
    cell: f64,
    pub clearance: f64,
}

impl ClearanceGrid {
    pub fn new(cell: f64, clearance: f64) -> Self {
        Self {
            cells: HashMap::new(),
            at: HashMap::new(),
            boxes: HashMap::new(),
            cell,
            clearance,
        }
    }

    fn keys(&self, lo: Vec3, hi: Vec3) -> Vec<i64> {
        let i0 = (lo[0] / self.cell).floor() as i64;
        let j0 = (lo[1] / self.cell).floor() as i64;
        let k0 = (lo[2] / self.cell).floor() as i64;
        let i1 = (hi[0] / self.cell).floor() as i64;
        let j1 = (hi[1] / self.cell).floor() as i64;
        let k1 = (hi[2] / self.cell).floor() as i64;
        let mut out = Vec::new();
        for i in i0..=i1 {
            for j in j0..=j1 {
                for k in k0..=k1 {
                    let key = (((i & 0x1ffff) * 0x20000) + (j & 0x1ffff)) * 0x20000 + (k & 0x1ffff);
                    out.push(key);
                }
            }
        }
        out
    }

    fn bounds(points: &[Vec3], grow: f64) -> (Vec3, Vec3) {
        let mut lo = [f64::INFINITY; 3];
        let mut hi = [f64::NEG_INFINITY; 3];
        for p in points {
            for d in 0..3 {
                lo[d] = lo[d].min(p[d] - grow);
                hi[d] = hi[d].max(p[d] + grow);
            }
        }
        (lo, hi)
    }

    pub fn insert(&mut self, id: i32, pts: [Vec3; 3]) {
        let (lo, hi) = Self::bounds(&pts, 0.0);
        let keys = self.keys(lo, hi);
        self.boxes.insert(id, (lo, hi));
        for &key in &keys {
            let list = self.cells.entry(key).or_default();
            if !list.contains(&id) {
                list.push(id);
            }
        }
        self.at.insert(id, keys);
    }

    pub fn remove(&mut self, id: i32) {
        if let Some(keys) = self.at.remove(&id) {
            for key in keys {
                if let Some(list) = self.cells.get_mut(&key) {
                    if let Some(pos) = list.iter().position(|&x| x == id) {
                        list.swap_remove(pos);
                    }
                }
            }
        }
        self.boxes.remove(&id);
    }

    pub fn allows<C, P>(
        &self,
        before: &[i32],
        after: &[([i32; 3], [Vec3; 3])],
        mut corners_of: C,
        mut pos_of: P,
    ) -> bool
    where
        C: FnMut(i32) -> Option<[i32; 3]>,
        P: FnMut(i32) -> Vec3,
    {
        let own: HashSet<i32> = before.iter().copied().collect();
        let old: Vec<([i32; 3], [Vec3; 3])> = before
            .iter()
            .filter_map(|&id| {
                let c = corners_of(id)?;
                Some((c, [pos_of(c[0]), pos_of(c[1]), pos_of(c[2])]))
            })
            .collect();
        let mut all_after_pts = Vec::with_capacity(after.len() * 3);
        for (_, pts) in after {
            all_after_pts.extend_from_slice(pts);
        }
        if all_after_pts.is_empty() {
            return true;
        }
        let (lo, hi) = Self::bounds(&all_after_pts, self.clearance);
        let mut seen: HashSet<i32> = HashSet::new();
        for key in self.keys(lo, hi) {
            let Some(list) = self.cells.get(&key) else {
                continue;
            };
            for &id in list {
                if own.contains(&id) || !seen.insert(id) {
                    continue;
                }
                let Some(&(blo, bhi)) = self.boxes.get(&id) else {
                    continue;
                };
                if blo[0] > hi[0]
                    || bhi[0] < lo[0]
                    || blo[1] > hi[1]
                    || bhi[1] < lo[1]
                    || blo[2] > hi[2]
                    || bhi[2] < lo[2]
                {
                    continue;
                }
                let Some(c) = corners_of(id) else {
                    continue;
                };
                let pts = [pos_of(c[0]), pos_of(c[1]), pos_of(c[2])];
                let apart = |tc: &[i32; 3]| !tc.iter().any(|v| c.contains(v));
                let mut next = f64::INFINITY;
                for (tc, tp) in after {
                    if apart(tc) {
                        next = next.min(triangle_distance(tp, &pts));
                    }
                }
                if next >= self.clearance {
                    continue;
                }
                let mut prev = f64::INFINITY;
                for (tc, tp) in &old {
                    if apart(tc) {
                        prev = prev.min(triangle_distance(tp, &pts));
                    }
                }
                if next < prev {
                    return false;
                }
            }
        }
        true
    }
}

// ---- Symmetric truncated eigen-solve (cyclic Jacobi) ---------------------------------------

pub fn solve_symmetric(n: usize, matrix: &[f64], rhs: &[f64], relative_cutoff: f64) -> (Vec<f64>, usize) {
    let mut a = matrix.to_vec();
    let mut v = vec![0.0; n * n];
    for i in 0..n {
        v[i * n + i] = 1.0;
    }
    for _sweep in 0..64 {
        let mut off = 0.0;
        let mut diag = 0.0;
        for p in 0..n {
            diag += a[p * n + p].abs();
            for q in (p + 1)..n {
                off += a[p * n + q].abs();
            }
        }
        if off <= 1e-15 * diag || off < 1e-300 {
            break;
        }
        for p in 0..n {
            for q in (p + 1)..n {
                let apq = a[p * n + q];
                if apq.abs() < 1e-300 {
                    continue;
                }
                let theta = (a[q * n + q] - a[p * n + p]) / (2.0 * apq);
                let sgn = if theta < 0.0 { -1.0 } else { 1.0 };
                let t = sgn / (theta.abs() + (theta * theta + 1.0).sqrt());
                let c = 1.0 / (t * t + 1.0).sqrt();
                let s = t * c;
                for k in 0..n {
                    let akp = a[k * n + p];
                    let akq = a[k * n + q];
                    a[k * n + p] = c * akp - s * akq;
                    a[k * n + q] = s * akp + c * akq;
                }
                for k in 0..n {
                    let apk = a[p * n + k];
                    let aqk = a[q * n + k];
                    a[p * n + k] = c * apk - s * aqk;
                    a[q * n + k] = s * apk + c * aqk;
                }
                for k in 0..n {
                    let vkp = v[k * n + p];
                    let vkq = v[k * n + q];
                    v[k * n + p] = c * vkp - s * vkq;
                    v[k * n + q] = s * vkp + c * vkq;
                }
            }
        }
    }
    let mut largest = 0.0f64;
    for k in 0..n {
        largest = largest.max(a[k * n + k].abs());
    }
    let cutoff = largest * relative_cutoff;
    let mut x = vec![0.0; n];
    let mut rank = 0usize;
    for k in 0..n {
        let lambda = a[k * n + k];
        if lambda.abs() <= cutoff || lambda == 0.0 {
            continue;
        }
        rank += 1;
        let mut proj = 0.0;
        for i in 0..n {
            proj += v[i * n + k] * rhs[i];
        }
        let coeff = proj / lambda;
        for i in 0..n {
            x[i] += coeff * v[i * n + k];
        }
    }
    (x, rank)
}

// ---- Hausdorff & soup volume ---------------------------------------------------------------

fn surface_samples(points: &[f64], corners: &[i32]) -> Vec<Vec3> {
    let mut out = Vec::new();
    let mut seen: HashSet<i32> = HashSet::new();
    let at = |i: i32| {
        let u = (i as usize) * 3;
        [points[u], points[u + 1], points[u + 2]]
    };
    for t in 0..(corners.len() / 3) {
        let tri = [corners[t * 3], corners[t * 3 + 1], corners[t * 3 + 2]];
        for &v in &tri {
            if seen.insert(v) {
                out.push(at(v));
            }
        }
        let a = at(tri[0]);
        let b = at(tri[1]);
        let c = at(tri[2]);
        out.push([
            (a[0] + b[0] + c[0]) / 3.0,
            (a[1] + b[1] + c[1]) / 3.0,
            (a[2] + b[2] + c[2]) / 3.0,
        ]);
        for (p, q) in [(a, b), (b, c), (c, a)] {
            out.push([
                (p[0] + q[0]) / 2.0,
                (p[1] + q[1]) / 2.0,
                (p[2] + q[2]) / 2.0,
            ]);
        }
    }
    out
}

pub fn hausdorff<V>(
    a_pts: &[f64],
    a_corners: &[i32],
    b_pts: &[f64],
    b_corners: &[i32],
    mut visit: V,
) -> (f64, f64)
where
    V: FnMut(usize),
{
    let mut max = 0.0f64;
    let mut sum = 0.0f64;
    let mut n = 0usize;
    let pairs = [
        (a_pts, a_corners, b_pts, b_corners),
        (b_pts, b_corners, a_pts, a_corners),
    ];
    for (fp, fc, tp, tc) in pairs {
        let mut grid = PrimitiveGrid::new(tp.to_vec(), tc.to_vec(), None);
        let samples = surface_samples(fp, fc);
        for s in samples {
            if let Some(hit) = grid.closest(s, |_| true, &mut visit) {
                let d = hit.distance2.sqrt();
                if d > max {
                    max = d;
                }
                sum += d;
                n += 1;
            }
        }
    }
    (max, if n == 0 { 0.0 } else { sum / (n as f64) })
}

pub fn soup_volume(points: &[f64], corners: &[i32]) -> f64 {
    let mut volume = 0.0;
    for t in 0..(corners.len() / 3) {
        let a = (corners[t * 3] as usize) * 3;
        let b = (corners[t * 3 + 1] as usize) * 3;
        let c = (corners[t * 3 + 2] as usize) * 3;
        let (ax, ay, az) = (points[a], points[a + 1], points[a + 2]);
        let (bx, by, bz) = (points[b], points[b + 1], points[b + 2]);
        let (cx, cy, cz) = (points[c], points[c + 1], points[c + 2]);
        volume += (ax * (by * cz - bz * cy) + ay * (bz * cx - bx * cz) + az * (bx * cy - by * cx))
            / 6.0;
    }
    volume
}

// ---- 2-RoSy LineField ----------------------------------------------------------------------

#[derive(Debug, Clone)]
pub enum Flow {
    Along(Vec3),
    Around { axis: Vec3, center: Vec3 },
    From(Vec3),
    Curve(Vec<Vec3>),
}

#[derive(Debug, Clone)]
pub struct RemeshGuide {
    pub faces: Option<HashSet<i32>>,
    pub flow: Flow,
    pub anisotropy: Option<f64>,
}

fn tangent(d: Vec3, n: Vec3) -> Option<Vec3> {
    let k = dot(d, n);
    let t = [d[0] - k * n[0], d[1] - k * n[1], d[2] - k * n[2]];
    let l = length(t);
    if l > 1e-12 {
        Some([t[0] / l, t[1] / l, t[2] / l])
    } else {
        None
    }
}

pub fn flow_at(flow: &Flow, p: Vec3, n: Vec3) -> Option<Vec3> {
    match flow {
        Flow::Along(dir) => tangent(*dir, n),
        Flow::Around { axis, center } => tangent(cross(*axis, sub(p, *center)), n),
        Flow::From(origin) => tangent(sub(p, *origin), n),
        Flow::Curve(points) => {
            let mut best: Option<Vec3> = None;
            let mut best_d2 = f64::INFINITY;
            for i in 0..points.len().saturating_sub(1) {
                let a = points[i];
                let b = points[i + 1];
                let ab = sub(b, a);
                let l2 = dot(ab, ab);
                if l2 == 0.0 {
                    continue;
                }
                let t = (dot(sub(p, a), ab) / l2).clamp(0.0, 1.0);
                let q = [a[0] + ab[0] * t, a[1] + ab[1] * t, a[2] + ab[2] * t];
                let dq = sub(p, q);
                let d2 = dot(dq, dq);
                if d2 < best_d2 {
                    best_d2 = d2;
                    best = Some(ab);
                }
            }
            best.and_then(|ab| tangent(ab, n))
        }
    }
}

fn line_angle(a: Vec3, b: Vec3) -> f64 {
    let denom = length(a) * length(b);
    let c = if denom > 0.0 {
        dot(a, b).abs() / denom
    } else {
        0.0
    };
    let k = c.min(1.0);
    (1.0 - k * k).max(0.0).sqrt().atan2(k) * 180.0 / std::f64::consts::PI
}

fn solve3(a_in: &[f64; 9], r_in: &[f64; 3]) -> Option<[f64; 3]> {
    let mut m = *a_in;
    let mut b = *r_in;
    for c in 0..3 {
        let mut pivot = c;
        for i in (c + 1)..3 {
            if m[i * 3 + c].abs() > m[pivot * 3 + c].abs() {
                pivot = i;
            }
        }
        if m[pivot * 3 + c].abs() < 1e-12 {
            return None;
        }
        for k in 0..3 {
            m.swap(c * 3 + k, pivot * 3 + k);
        }
        b.swap(c, pivot);
        for i in 0..3 {
            if i == c {
                continue;
            }
            let q = m[i * 3 + c] / m[c * 3 + c];
            for k in 0..3 {
                m[i * 3 + k] -= q * m[c * 3 + k];
            }
            b[i] -= q * b[c];
        }
    }
    Some([b[0] / m[0], b[1] / m[4], b[2] / m[8]])
}

fn tangent_frame(n: Vec3) -> (Vec3, Vec3) {
    let helper = if n[0].abs() < 0.9 {
        [1.0, 0.0, 0.0]
    } else {
        [0.0, 1.0, 0.0]
    };
    let t1 = tangent(helper, n).unwrap_or([1.0, 0.0, 0.0]);
    (t1, cross(n, t1))
}

fn doubled(d: Vec3, frame: (Vec3, Vec3)) -> Option<[f64; 2]> {
    let c = dot(d, frame.0);
    let s = dot(d, frame.1);
    let l2 = c * c + s * s;
    if !(l2 > 1e-24) {
        return None;
    }
    Some([(c * c - s * s) / l2, (2.0 * c * s) / l2])
}

fn halved(xy: [f64; 2], frame: (Vec3, Vec3)) -> Vec3 {
    let theta = xy[1].atan2(xy[0]) / 2.0;
    let c = theta.cos();
    let s = theta.sin();
    [
        c * frame.0[0] + s * frame.1[0],
        c * frame.0[1] + s * frame.1[1],
        c * frame.0[2] + s * frame.1[2],
    ]
}

pub struct LineField {
    pub field: Vec<f64>,
    pub constrained: usize,
    pub roughness: f64,
}

pub fn build_line_field<F>(
    positions: &[f64],
    triangles: &[i32],
    principal: bool,
    constraints: &[(usize, usize)],
    mut data_fn: Option<F>,
) -> LineField
where
    F: FnMut(usize, Vec3, Vec3) -> Option<Vec3>,
{
    let n = positions.len() / 3;
    let p = |v: usize| [positions[v * 3], positions[v * 3 + 1], positions[v * 3 + 2]];
    let mut normals = vec![0.0; n * 3];
    let mut neighbours: Vec<BTreeSet<usize>> = vec![BTreeSet::new(); n];
    let mut data: Vec<Option<[f64; 2]>> = vec![None; n];
    let mut data_sum = vec![[0.0, 0.0]; n];
    let tri_count = triangles.len() / 3;
    let mut tri_data: Vec<Option<Vec3>> = Vec::with_capacity(tri_count);

    for t in 0..tri_count {
        let ids = [
            triangles[t * 3] as usize,
            triangles[t * 3 + 1] as usize,
            triangles[t * 3 + 2] as usize,
        ];
        let a = p(ids[0]);
        let b = p(ids[1]);
        let c = p(ids[2]);
        let face = cross(sub(b, a), sub(c, a));
        for &v in &ids {
            normals[v * 3] += face[0];
            normals[v * 3 + 1] += face[1];
            normals[v * 3 + 2] += face[2];
            for &u in &ids {
                if u != v {
                    neighbours[v].insert(u);
                }
            }
        }
        let l = length(face);
        let unit = if l > 0.0 {
            [face[0] / l, face[1] / l, face[2] / l]
        } else {
            [0.0, 0.0, 1.0]
        };
        let centroid = [
            (a[0] + b[0] + c[0]) / 3.0,
            (a[1] + b[1] + c[1]) / 3.0,
            (a[2] + b[2] + c[2]) / 3.0,
        ];
        tri_data.push(data_fn.as_mut().and_then(|f| f(t, centroid, unit)));
    }

    for v in 0..n {
        let m = [normals[v * 3], normals[v * 3 + 1], normals[v * 3 + 2]];
        let l = length(m);
        let unit = if l > 0.0 {
            [m[0] / l, m[1] / l, m[2] / l]
        } else {
            [0.0, 0.0, 1.0]
        };
        normals[v * 3] = unit[0];
        normals[v * 3 + 1] = unit[1];
        normals[v * 3 + 2] = unit[2];
    }
    let n_of = |v: usize| [normals[v * 3], normals[v * 3 + 1], normals[v * 3 + 2]];
    let frames: Vec<(Vec3, Vec3)> = (0..n).map(|v| tangent_frame(n_of(v))).collect();

    for t in 0..tri_count {
        let Some(d) = tri_data[t] else { continue };
        for k in 0..3 {
            let v = triangles[t * 3 + k] as usize;
            if let Some(w) = doubled(d, frames[v]) {
                data_sum[v][0] += w[0];
                data_sum[v][1] += w[1];
            }
        }
    }

    if principal {
        for v in 0..n {
            let nv = n_of(v);
            let f = frames[v];
            let mut a = [0.0; 9];
            let mut r = [0.0; 3];
            for &u in &neighbours[v] {
                let e = sub(p(u), p(v));
                let l2 = dot(e, e);
                let Some(w) = doubled(e, f) else { continue };
                if l2 == 0.0 {
                    continue;
                }
                let kappa = dot(sub(n_of(u), nv), e) / l2;
                let row = [1.0, w[0], w[1]];
                for i in 0..3 {
                    r[i] += row[i] * kappa;
                    for k in 0..3 {
                        a[i * 3 + k] += row[i] * row[k];
                    }
                }
            }
            if let Some(x) = solve3(&a, &r) {
                data_sum[v][0] -= x[1];
                data_sum[v][1] -= x[2];
            }
        }
    }

    for v in 0..n {
        let s = data_sum[v];
        let l = (s[0] * s[0] + s[1] * s[1]).sqrt();
        if l > 1e-12 {
            data[v] = Some([s[0] / l, s[1] / l]);
        }
    }

    let mut fixed_sum: HashMap<usize, [f64; 2]> = HashMap::new();
    for &(a, b) in constraints {
        if a >= n || b >= n {
            continue;
        }
        let e = sub(p(b), p(a));
        for v in [a, b] {
            if let Some(w) = doubled(e, frames[v]) {
                let s = fixed_sum.entry(v).or_insert([0.0, 0.0]);
                s[0] += w[0];
                s[1] += w[1];
            }
        }
    }

    let mut fixed: HashSet<usize> = HashSet::new();
    let mut current: Vec<Option<[f64; 2]>> = data.clone();
    for (v, s) in fixed_sum {
        let l = (s[0] * s[0] + s[1] * s[1]).sqrt();
        if !(l > 1e-6) {
            continue;
        }
        fixed.insert(v);
        let along = [s[0] / l, s[1] / l];
        let across = data[v].is_some_and(|d| along[0] * d[0] + along[1] * d[1] < 0.0);
        current[v] = Some(if across {
            [-along[0], -along[1]]
        } else {
            along
        });
    }

    let weight = 4.0;
    let passes = 30;
    for _pass in 0..passes {
        for v in 0..n {
            if fixed.contains(&v) {
                continue;
            }
            let f = frames[v];
            let (mut x, mut y) = match data[v] {
                Some(d) => (weight * d[0], weight * d[1]),
                None => (0.0, 0.0),
            };
            for &u in &neighbours[v] {
                let Some(cu) = current[u] else { continue };
                let wu = halved(cu, frames[u]);
                let Some(w) = doubled(wu, f) else { continue };
                x += w[0];
                y += w[1];
            }
            let l = (x * x + y * y).sqrt();
            if l > 1e-12 {
                current[v] = Some([x / l, y / l]);
            }
        }
    }

    let mut field = vec![0.0; n * 3];
    for v in 0..n {
        if let Some(cv) = current[v] {
            let w = halved(cv, frames[v]);
            field[v * 3] = w[0];
            field[v * 3 + 1] = w[1];
            field[v * 3 + 2] = w[2];
        }
    }

    let mut total = 0.0;
    let mut edges = 0usize;
    for v in 0..n {
        let a = [field[v * 3], field[v * 3 + 1], field[v * 3 + 2]];
        for &u in &neighbours[v] {
            if u < v {
                continue;
            }
            let b = [field[u * 3], field[u * 3 + 1], field[u * 3 + 2]];
            let carried = if length(a) == 0.0 || length(b) == 0.0 {
                None
            } else {
                tangent(b, n_of(v))
            };
            if let Some(c) = carried {
                total += line_angle(a, c);
                edges += 1;
            }
        }
    }

    LineField {
        field,
        constrained: fixed.len(),
        roughness: if edges == 0 {
            0.0
        } else {
            total / (edges as f64)
        },
    }
}
