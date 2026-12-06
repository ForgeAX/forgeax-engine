//! NURBS Chapter 5 curve and surface algebra (Piegl & Tiller A5.1, A5.8, A5.9):
//! knot insertion, splitting, refinement, degree elevation, knot removal, clamping,
//! normalization, compatibility, framing, transposition, and G1/G2 surface extension.

use std::cmp::Ordering;
use std::collections::BTreeMap;

use crate::ops::bevel_full::BevelError;

use super::basis::{binomial, check_curve, check_surface, domain, surface_domain};
use super::eval::{surface_derivatives, surface_point};
use super::types::{
    degenerate_geometry, failed_precondition, fmt_json_f64, invalid_arg, Continuity,
    ExtendOptions, H4, NurbsCurve, NurbsSurface, P3, PatchSide, SurfaceDirection,
};

const SIDE_SAMPLES: usize = 16;
const EXTEND_REACH_TOLERANCE: f64 = 1e-4;

#[inline]
fn lerp4(a: H4, b: H4, alpha: f64) -> H4 {
    let one_minus = 1.0 - alpha;
    [
        alpha * a[0] + one_minus * b[0],
        alpha * a[1] + one_minus * b[1],
        alpha * a[2] + one_minus * b[2],
        alpha * a[3] + one_minus * b[3],
    ]
}

#[inline]
fn dist4(a: H4, b: H4) -> f64 {
    let d0 = a[0] - b[0];
    let d1 = a[1] - b[1];
    let d2 = a[2] - b[2];
    let d3 = a[3] - b[3];
    (d0 * d0 + d1 * d1 + d2 * d2 + d3 * d3).sqrt()
}

#[inline]
fn dist3(a: P3, b: P3) -> f64 {
    let dx = a[0] - b[0];
    let dy = a[1] - b[1];
    let dz = a[2] - b[2];
    (dx * dx + dy * dy + dz * dz).sqrt()
}

#[derive(Debug, Clone, Copy)]
struct OrderedF64(f64);

impl OrderedF64 {
    #[inline]
    fn new(v: f64) -> Self {
        Self(if v == 0.0 { 0.0 } else { v })
    }
}

impl PartialEq for OrderedF64 {
    fn eq(&self, other: &Self) -> bool {
        self.0.to_bits() == other.0.to_bits()
    }
}

impl Eq for OrderedF64 {}

impl PartialOrd for OrderedF64 {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl Ord for OrderedF64 {
    fn cmp(&self, other: &Self) -> Ordering {
        self.0.total_cmp(&other.0)
    }
}

// ---- curve Chapter 5 operations ------------------------------------------------------------

/// Insert knot `t` up to `times` times into homogeneous control points `h` (Piegl & Tiller A5.1).
pub fn insert_h(
    p: usize,
    knots: &[f64],
    h: &[H4],
    t: f64,
    times: usize,
) -> (Vec<f64>, Vec<H4>) {
    let np = h.len();
    let mut k = knots.len() - 2;
    while k > p && knots[k] > t {
        k -= 1;
    }
    let s = knots.iter().filter(|&&knot| knot == t).count();
    let r = times.min(p.saturating_sub(s));
    if r == 0 {
        return (knots.to_vec(), h.to_vec());
    }
    let mut uq = Vec::with_capacity(knots.len() + r);
    uq.extend_from_slice(&knots[..=k]);
    uq.resize(uq.len() + r, t);
    uq.extend_from_slice(&knots[k + 1..]);

    let mut q = vec![[0.0; 4]; np + r];
    q[..=(k - p)].copy_from_slice(&h[..=(k - p)]);
    q[(k - s + r)..].copy_from_slice(&h[(k - s)..]);

    let mut work: Vec<H4> = h[(k - p)..=(k - s)].to_vec();
    let mut l_idx = 0usize;
    for j in 1..=r {
        l_idx = k - p + j;
        for i in 0..=(p - j - s) {
            let alpha = (t - knots[l_idx + i]) / (knots[i + k + 1] - knots[l_idx + i]);
            for c in 0..4 {
                work[i][c] = alpha * work[i + 1][c] + (1.0 - alpha) * work[i][c];
            }
        }
        q[l_idx] = work[0];
        q[k + r - j - s] = work[p - j - s];
    }
    if k - s > l_idx + 1 {
        let end_w = k - s - l_idx;
        q[(l_idx + 1)..(k - s)].copy_from_slice(&work[1..end_w]);
    }
    (uq, q)
}

/// Insert knot `t` up to `times` times into `curve` (multiplicity stops at `degree`).
pub fn insert_knot(curve: &NurbsCurve, t: f64, times: usize) -> NurbsCurve {
    let (knots, h) = insert_h(curve.degree, &curve.knots, &curve.to_homogeneous(), t, times);
    NurbsCurve::from_homogeneous(curve.degree, &h, knots)
}

/// The same homogeneous curve with clamped end knots on its own parameter domain.
pub fn clamp_h(p: usize, knots: &[f64], h: &[H4]) -> (Vec<f64>, Vec<H4>) {
    let np = h.len();
    let a = knots[p];
    let b = knots[np];
    if knots[0] == a
        && knots[knots.len() - 1] == b
        && knots.iter().rposition(|&k| k == a) == Some(p)
        && knots.iter().position(|&k| k == b) == Some(np)
    {
        let mut out_knots = knots.to_vec();
        for k in out_knots.iter_mut().take(p + 1) {
            *k = a;
        }
        for k in out_knots.iter_mut().skip(np) {
            *k = b;
        }
        return (out_knots, h.to_vec());
    }
    let (k1, h1) = insert_h(p, knots, h, a, p);
    let (k2, h2) = insert_h(p, &k1, &h1, b, p);
    let start = k2.iter().rposition(|&k| k == a).unwrap() - p;
    let end = k2.iter().position(|&k| k == b).unwrap() + p;
    let mut clamped = k2[start..=end].to_vec();
    let clen = clamped.len();
    for i in 0..=p {
        clamped[i] = a;
        clamped[clen - 1 - i] = b;
    }
    let count = clen - p - 1;
    (clamped, h2[start..(start + count)].to_vec())
}

/// Split `curve` at `t` (strictly inside its domain) into before/after curves preserving exact shape.
pub fn split_curve(curve: &NurbsCurve, t: f64) -> Result<(NurbsCurve, NurbsCurve), BevelError> {
    check_curve(curve)?;
    let (a, b) = domain(curve);
    if !(t.is_finite() && t > a && t < b) {
        return Err(invalid_arg(
            "the split parameter lies strictly inside the domain",
            format!(
                "{{\"t\":{},\"domain\":[{},{}]}}",
                fmt_json_f64(t),
                fmt_json_f64(a),
                fmt_json_f64(b)
            ),
        ));
    }
    let p = curve.degree;
    let (ck, ch) = clamp_h(p, &curve.knots, &curve.to_homogeneous());
    let (ok_knots, ok_h) = insert_h(p, &ck, &ch, t, p);
    let first = ok_knots.iter().position(|&k| k == t).unwrap();
    let last = ok_knots.iter().rposition(|&k| k == t).unwrap();

    let mut before_knots = Vec::with_capacity(first + p + 1);
    before_knots.extend_from_slice(&ok_knots[..first]);
    before_knots.resize(first + p + 1, t);

    let mut after_knots = Vec::with_capacity(p + 1 + ok_knots.len() - last - 1);
    after_knots.resize(p + 1, t);
    after_knots.extend_from_slice(&ok_knots[(last + 1)..]);

    Ok((
        NurbsCurve::from_homogeneous(p, &ok_h[..first], before_knots),
        NurbsCurve::from_homogeneous(p, &ok_h[(last - p)..], after_knots),
    ))
}

/// Insert every knot in `target` that is missing from `knots` (refinement).
pub fn refine_h(p: usize, knots: &[f64], h: &[H4], target: &[f64]) -> (Vec<f64>, Vec<H4>) {
    let mut unique = Vec::new();
    for &t in target {
        if !unique.contains(&t) {
            unique.push(t);
        }
    }
    let mut cur_knots = knots.to_vec();
    let mut cur_h = h.to_vec();
    for t in unique {
        let want = target.iter().filter(|&&k| k == t).count();
        let have = cur_knots.iter().filter(|&&k| k == t).count();
        if want > have {
            let (nk, nh) = insert_h(p, &cur_knots, &cur_h, t, want - have);
            cur_knots = nk;
            cur_h = nh;
        }
    }
    (cur_knots, cur_h)
}

/// Refine `curve` by inserting every knot in `knots` not already present at the requested multiplicity.
pub fn refine_curve(curve: &NurbsCurve, knots: &[f64]) -> NurbsCurve {
    let (nk, nh) = refine_h(curve.degree, &curve.knots, &curve.to_homogeneous(), knots);
    NurbsCurve::from_homogeneous(curve.degree, &nh, nk)
}

/// Raise the degree of a clamped homogeneous curve by `by` exactly (Piegl & Tiller A5.9).
pub fn elevate_h(p: usize, knots: &[f64], h: &[H4], by: usize) -> (Vec<f64>, Vec<H4>) {
    if by == 0 {
        return (knots.to_vec(), h.to_vec());
    }
    let np = h.len();
    let m = np + p;
    let ph = p + by;
    let ph2 = ph >> 1;

    let mut bezalfs = vec![vec![0.0; p + 1]; ph + 1];
    bezalfs[0][0] = 1.0;
    bezalfs[ph][p] = 1.0;
    for i in 1..=ph2 {
        let inv = 1.0 / binomial(ph, i);
        let j_start = i.saturating_sub(by);
        let j_end = p.min(i);
        for j in j_start..=j_end {
            bezalfs[i][j] = inv * binomial(p, j) * binomial(by, i - j);
        }
    }
    for i in (ph2 + 1)..ph {
        let j_start = i.saturating_sub(by);
        let j_end = p.min(i);
        for j in j_start..=j_end {
            bezalfs[i][j] = bezalfs[ph - i][p - j];
        }
    }

    let mut uh = vec![knots[0]; ph + 1];
    let mut q: Vec<H4> = vec![h[0]];
    let mut kind = ph + 1;
    let mut r: isize = -1;
    let mut a = p;
    let mut b = p + 1;
    let mut cind = 1usize;
    let mut ua = knots[0];

    let mut bpts: Vec<H4> = h[0..=p].to_vec();
    let mut next: Vec<H4> = vec![[0.0; 4]; p];
    let mut ebpts: Vec<H4> = vec![[0.0; 4]; ph + 1];
    let mut alfs = vec![0.0; p];

    while b < m {
        let i0 = b;
        while b < m && knots[b] == knots[b + 1] {
            b += 1;
        }
        let mul = b - i0 + 1;
        let ub = knots[b];
        let oldr = r;
        r = p as isize - mul as isize;
        let lbz: usize = if oldr > 0 {
            ((oldr + 2) >> 1) as usize
        } else {
            1
        };
        let rbz: usize = if r > 0 {
            ph - (((r + 1) >> 1) as usize)
        } else {
            ph
        };
        if r > 0 {
            let ru = r as usize;
            for k in ((mul + 1)..=p).rev() {
                alfs[k - mul - 1] = (ub - ua) / (knots[a + k] - ua);
            }
            for j in 1..=ru {
                let s = mul + j;
                for k in (s..=p).rev() {
                    bpts[k] = lerp4(bpts[k], bpts[k - 1], alfs[k - s]);
                }
                next[ru - j] = bpts[p];
            }
        }
        for i in lbz..=ph {
            let mut e = [0.0; 4];
            let j_start = i.saturating_sub(by);
            let j_end = p.min(i);
            for j in j_start..=j_end {
                let f = bezalfs[i][j];
                for c in 0..4 {
                    e[c] += f * bpts[j][c];
                }
            }
            ebpts[i] = e;
        }
        if oldr > 1 {
            let mut first = kind as isize - 2;
            let mut last = kind as isize;
            let den = ub - ua;
            let bet = (ub - uh[kind - 1]) / den;
            for tr in 1..oldr {
                let mut i = first;
                let mut j = last;
                let mut kj = j - kind as isize + 1;
                while j - i > tr {
                    if i < cind as isize {
                        let iu = i as usize;
                        let alf = (ub - uh[iu]) / (ua - uh[iu]);
                        q[iu] = lerp4(q[iu], q[iu - 1], alf);
                    }
                    if j >= lbz as isize {
                        let g = if j - tr <= kind as isize - ph as isize + oldr {
                            (ub - uh[(j - tr) as usize]) / den
                        } else {
                            bet
                        };
                        let kju = kj as usize;
                        ebpts[kju] = lerp4(ebpts[kju], ebpts[kju + 1], g);
                    }
                    i += 1;
                    j -= 1;
                    kj -= 1;
                }
                first -= 1;
                last += 1;
            }
        }
        if a != p {
            let count = (ph as isize - oldr) as usize;
            for _ in 0..count {
                uh.push(ua);
                kind += 1;
            }
        }
        for ebpt in ebpts.iter().take(rbz + 1).skip(lbz) {
            q.push(*ebpt);
            cind += 1;
        }
        if b < m {
            let ru = r.max(0) as usize;
            bpts.clear();
            bpts.extend_from_slice(&next[..ru]);
            bpts.extend_from_slice(&h[(b - p + ru)..=b]);
            a = b;
            b += 1;
            ua = ub;
        } else {
            for _ in 0..=ph {
                uh.push(ub);
            }
        }
    }
    (uh, q)
}

/// Elevate the degree of `curve` by `by` (clamping ends first).
pub fn elevate_curve(curve: &NurbsCurve, by: usize) -> NurbsCurve {
    let (ck, ch) = clamp_h(curve.degree, &curve.knots, &curve.to_homogeneous());
    let (ek, eh) = elevate_h(curve.degree, &ck, &ch, by);
    NurbsCurve::from_homogeneous(curve.degree + by, &eh, ek)
}

/// Remove one copy of interior knot `u` (Piegl & Tiller A5.8) when the homogeneous control
/// deviation is at most `tol`; returns `None` otherwise.
pub fn remove_knot_h(
    p: usize,
    knots: &[f64],
    h: &[H4],
    u: f64,
    tol: f64,
) -> Option<(Vec<f64>, Vec<H4>)> {
    let n = h.len() - 1;
    let r = knots.iter().rposition(|&k| k == u)?;
    let s = knots.iter().filter(|&&k| k == u).count();
    if r <= p || r > n || s < 1 {
        return None;
    }
    let ord = p + 1;
    let first = r - p;
    let last = r - s;
    let off = first - 1;
    let mut temp = vec![[0.0; 4]; last + 2 - off];
    temp[0] = h[off];
    temp[last + 1 - off] = h[last + 1];

    let mut i = first as isize;
    let mut j = last as isize;
    let mut ii = 1usize;
    let mut jj = last - off;
    while j - i > 0 {
        let iu = i as usize;
        let ju = j as usize;
        let ai = (u - knots[iu]) / (knots[iu + ord] - knots[iu]);
        let aj = (u - knots[ju]) / (knots[ju + ord] - knots[ju]);
        let mut ti = [0.0; 4];
        let mut tj = [0.0; 4];
        for c in 0..4 {
            ti[c] = (h[iu][c] - (1.0 - ai) * temp[ii - 1][c]) / ai;
            tj[c] = (h[ju][c] - aj * temp[jj + 1][c]) / (1.0 - aj);
        }
        temp[ii] = ti;
        temp[jj] = tj;
        i += 1;
        ii += 1;
        j -= 1;
        jj -= 1;
    }
    if j - i < 0 {
        if !(dist4(temp[ii - 1], temp[jj + 1]) <= tol) {
            return None;
        }
    } else {
        let iu = i as usize;
        let ai = (u - knots[iu]) / (knots[iu + ord] - knots[iu]);
        if !(dist4(h[iu], lerp4(temp[ii + 1], temp[ii - 1], ai)) <= tol) {
            return None;
        }
    }
    let mut q = h.to_vec();
    let mut i = first as isize;
    let mut j = last as isize;
    while j - i > 0 {
        let iu = i as usize;
        let ju = j as usize;
        q[iu] = temp[iu - off];
        q[ju] = temp[ju - off];
        i += 1;
        j -= 1;
    }
    let fout = (2 * r - s - p) >> 1;
    q.remove(fout);
    let mut new_knots = knots.to_vec();
    new_knots.remove(r);
    Some((new_knots, q))
}

/// Remove one copy of interior knot `u` from `curve` when homogeneous movement is at most `tol`.
pub fn remove_knot(curve: &NurbsCurve, u: f64, tol: f64) -> Option<NurbsCurve> {
    let (knots, h) = remove_knot_h(curve.degree, &curve.knots, &curve.to_homogeneous(), u, tol)?;
    Some(NurbsCurve::from_homogeneous(curve.degree, &h, knots))
}

/// The same curve reparametrized to clamped domain `[0, 1]`.
pub fn normalize_curve(curve: &NurbsCurve) -> NurbsCurve {
    let (ck, ch) = clamp_h(curve.degree, &curve.knots, &curve.to_homogeneous());
    let a = ck[0];
    let b = ck[ck.len() - 1];
    let norm_knots = ck
        .iter()
        .map(|&t| if t == b { 1.0 } else { (t - a) / (b - a) })
        .collect();
    NurbsCurve::from_homogeneous(curve.degree, &ch, norm_knots)
}

/// Union of knot vectors keeping the maximum multiplicity of every knot value (sorted ascending).
pub fn merge_knots<T: AsRef<[f64]>>(vectors: &[T]) -> Vec<f64> {
    let mut counts: BTreeMap<OrderedF64, usize> = BTreeMap::new();
    for knots in vectors {
        let mut local: BTreeMap<OrderedF64, usize> = BTreeMap::new();
        for &t in knots.as_ref() {
            *local.entry(OrderedF64::new(t)).or_insert(0) += 1;
        }
        for (k, n) in local {
            let entry = counts.entry(k).or_insert(0);
            if n > *entry {
                *entry = n;
            }
        }
    }
    let mut out = Vec::new();
    for (k, n) in counts {
        for _ in 0..n {
            out.push(k.0);
        }
    }
    out
}

/// Make curves compatible: same highest degree, clamped `[0, 1]` domain, and shared knot vector.
pub fn compatible_curves(curves: &[NurbsCurve]) -> Vec<NurbsCurve> {
    if curves.is_empty() {
        return Vec::new();
    }
    let degree = curves.iter().map(|c| c.degree).max().unwrap_or(1);
    let raised: Vec<NurbsCurve> = curves
        .iter()
        .map(|c| {
            let n = normalize_curve(c);
            if n.degree < degree {
                elevate_curve(&n, degree - n.degree)
            } else {
                n
            }
        })
        .collect();
    let knot_refs: Vec<&[f64]> = raised.iter().map(|c| c.knots.as_slice()).collect();
    let union = merge_knots(&knot_refs);
    raised.iter().map(|c| refine_curve(c, &union)).collect()
}

/// Swap the `u` and `v` parametric directions of a surface.
pub fn transpose_surface(s: &NurbsSurface) -> NurbsSurface {
    let nu = s.nu;
    let nv = s.nv;
    let mut points = Vec::with_capacity(nu * nv);
    for j in 0..nv {
        for i in 0..nu {
            points.push(s.points[i * nv + j]);
        }
    }
    let weights = s.weights.as_ref().map(|ws| {
        let mut out = Vec::with_capacity(nu * nv);
        for j in 0..nv {
            for i in 0..nu {
                out.push(ws[i * nv + j]);
            }
        }
        out
    });
    NurbsSurface {
        degree_u: s.degree_v,
        degree_v: s.degree_u,
        nu: nv,
        nv: nu,
        points,
        weights,
        knots_u: s.knots_v.clone(),
        knots_v: s.knots_u.clone(),
    }
}

/// Lift a surface to degrees `(p, q)` and refine to optional target knot vectors `(u_knots, v_knots)`.
pub fn conform_surface(
    s: &NurbsSurface,
    p: usize,
    q: usize,
    u_knots: Option<&[f64]>,
    v_knots: Option<&[f64]>,
) -> NurbsSurface {
    let lift = |surface: &NurbsSurface, degree: usize, knots: Option<&[f64]>| -> NurbsSurface {
        let mut curves = Vec::with_capacity(surface.nu);
        for i in 0..surface.nu {
            let row_pts = surface.points[(i * surface.nv)..((i + 1) * surface.nv)].to_vec();
            let row_weights = surface
                .weights
                .as_ref()
                .map(|ws| ws[(i * surface.nv)..((i + 1) * surface.nv)].to_vec());
            let row = NurbsCurve {
                degree: surface.degree_v,
                points: row_pts,
                weights: row_weights,
                knots: surface.knots_v.clone(),
            };
            let lifted = if row.degree < degree {
                elevate_curve(&row, degree - row.degree)
            } else {
                normalize_curve(&row)
            };
            let refined = match knots {
                Some(ks) => refine_curve(&lifted, ks),
                None => lifted,
            };
            curves.push(refined);
        }
        let nu = curves.len();
        let nv = curves[0].points.len();
        let degree_v = curves[0].degree;
        let knots_v = curves[0].knots.clone();
        let rational = curves.iter().any(|c| c.weights.is_some());
        let mut points = Vec::with_capacity(nu * nv);
        let mut weights = if rational {
            Some(Vec::with_capacity(nu * nv))
        } else {
            None
        };
        for c in &curves {
            points.extend_from_slice(&c.points);
            if let Some(ws) = weights.as_mut() {
                match &c.weights {
                    Some(cw) => ws.extend_from_slice(cw),
                    None => ws.resize(ws.len() + nv, 1.0),
                }
            }
        }
        NurbsSurface {
            degree_u: surface.degree_u,
            degree_v,
            nu,
            nv,
            points,
            weights,
            knots_u: surface.knots_u.clone(),
            knots_v,
        }
    };
    let in_v = lift(s, q, v_knots);
    let transposed = transpose_surface(&in_v);
    transpose_surface(&lift(&transposed, p, u_knots))
}

// ---- surface Chapter 5 operations (nurbs-surface.ts) ---------------------------------------

struct Lines {
    p: usize,
    knots: Vec<f64>,
    hs: Vec<Vec<H4>>,
}

fn lines_of(s: &NurbsSurface, dir: SurfaceDirection) -> Lines {
    let h = s.to_homogeneous();
    let mut hs = Vec::new();
    match dir {
        SurfaceDirection::U => {
            hs.reserve(s.nv);
            for v in 0..s.nv {
                let mut line = Vec::with_capacity(s.nu);
                for u in 0..s.nu {
                    line.push(h[u * s.nv + v]);
                }
                hs.push(line);
            }
            Lines {
                p: s.degree_u,
                knots: s.knots_u.clone(),
                hs,
            }
        }
        SurfaceDirection::V => {
            hs.reserve(s.nu);
            for u in 0..s.nu {
                hs.push(h[(u * s.nv)..((u + 1) * s.nv)].to_vec());
            }
            Lines {
                p: s.degree_v,
                knots: s.knots_v.clone(),
                hs,
            }
        }
    }
}

fn with_lines(s: &NurbsSurface, dir: SurfaceDirection, lines: Lines) -> NurbsSurface {
    let count = lines.hs[0].len();
    let n = lines.hs.len();
    match dir {
        SurfaceDirection::U => NurbsSurface::from_homogeneous_lines(
            lines.p,
            s.degree_v,
            count,
            n,
            &lines.hs,
            lines.knots,
            s.knots_v.clone(),
            true,
        ),
        SurfaceDirection::V => NurbsSurface::from_homogeneous_lines(
            s.degree_u,
            lines.p,
            n,
            count,
            &lines.hs,
            s.knots_u.clone(),
            lines.knots,
            false,
        ),
    }
}

fn transform_lines<F>(
    s: &NurbsSurface,
    dir: SurfaceDirection,
    degree: usize,
    mut op: F,
) -> Lines
where
    F: FnMut(usize, &[f64], &[H4]) -> (Vec<f64>, Vec<H4>),
{
    let lines = lines_of(s, dir);
    let mut knots = lines.knots.clone();
    let hs = lines
        .hs
        .iter()
        .map(|h| {
            let (nk, nh) = op(lines.p, &lines.knots, h);
            knots = nk;
            nh
        })
        .collect();
    Lines {
        p: degree,
        knots,
        hs,
    }
}

/// Apply one homogeneous curve operation to every control line along `dir`.
pub fn map_lines<F>(s: &NurbsSurface, dir: SurfaceDirection, degree: usize, op: F) -> NurbsSurface
where
    F: FnMut(usize, &[f64], &[H4]) -> (Vec<f64>, Vec<H4>),
{
    with_lines(s, dir, transform_lines(s, dir, degree, op))
}

#[inline]
fn dir_domain(s: &NurbsSurface, dir: SurfaceDirection) -> (f64, f64) {
    let (du, dv) = surface_domain(s);
    match dir {
        SurfaceDirection::U => du,
        SurfaceDirection::V => dv,
    }
}

fn reverse_knots(knots: &[f64]) -> Vec<f64> {
    let a = knots[0];
    let b = knots[knots.len() - 1];
    knots.iter().rev().map(|&k| a + b - k).collect()
}

/// Reverse the surface along `dir`, keeping the parameter domain interval unchanged.
pub fn surface_reverse(s: &NurbsSurface, dir: SurfaceDirection) -> NurbsSurface {
    let nu = s.nu;
    let nv = s.nv;
    match dir {
        SurfaceDirection::U => {
            let mut points = Vec::with_capacity(nu * nv);
            for i in (0..nu).rev() {
                points.extend_from_slice(&s.points[(i * nv)..((i + 1) * nv)]);
            }
            let weights = s.weights.as_ref().map(|ws| {
                let mut out = Vec::with_capacity(nu * nv);
                for i in (0..nu).rev() {
                    out.extend_from_slice(&ws[(i * nv)..((i + 1) * nv)]);
                }
                out
            });
            NurbsSurface {
                degree_u: s.degree_u,
                degree_v: s.degree_v,
                nu,
                nv,
                points,
                weights,
                knots_u: reverse_knots(&s.knots_u),
                knots_v: s.knots_v.clone(),
            }
        }
        SurfaceDirection::V => {
            let mut points = Vec::with_capacity(nu * nv);
            for i in 0..nu {
                for j in (0..nv).rev() {
                    points.push(s.points[i * nv + j]);
                }
            }
            let weights = s.weights.as_ref().map(|ws| {
                let mut out = Vec::with_capacity(nu * nv);
                for i in 0..nu {
                    for j in (0..nv).rev() {
                        out.push(ws[i * nv + j]);
                    }
                }
                out
            });
            NurbsSurface {
                degree_u: s.degree_u,
                degree_v: s.degree_v,
                nu,
                nv,
                points,
                weights,
                knots_u: s.knots_u.clone(),
                knots_v: reverse_knots(&s.knots_v),
            }
        }
    }
}

/// Bring `side` to the start of `axis`, or undo that framing when `inverse` is `true`.
pub fn frame_surface(
    s: &NurbsSurface,
    side: PatchSide,
    axis: SurfaceDirection,
    inverse: bool,
) -> NurbsSurface {
    let swap = side.axis() != axis;
    let mut out = if swap && !inverse {
        transpose_surface(s)
    } else {
        s.clone()
    };
    if side.is_end() {
        out = surface_reverse(&out, axis);
    }
    if swap && inverse {
        transpose_surface(&out)
    } else {
        out
    }
}

/// Parameters `(u, v)` at normalized position `f` along `side`.
pub fn side_parameters(s: &NurbsSurface, side: PatchSide, f: f64) -> (f64, f64) {
    let ((u0, u1), (v0, v1)) = surface_domain(s);
    let u = u0 + (u1 - u0) * f;
    let v = v0 + (v1 - v0) * f;
    match side {
        PatchSide::U0 => (u0, v),
        PatchSide::U1 => (u1, v),
        PatchSide::V0 => (u, v0),
        PatchSide::V1 => (u, v1),
    }
}

/// Surface point at normalized position `f` along `side`.
pub fn side_point(s: &NurbsSurface, side: PatchSide, f: f64) -> P3 {
    let (u, v) = side_parameters(s, side, f);
    surface_point(s, u, v)
}

/// Insert knot `t` along `dir` up to `times` times (multiplicity stops at degree).
pub fn surface_insert_knot(
    s: &NurbsSurface,
    dir: SurfaceDirection,
    t: f64,
    times: usize,
) -> Result<NurbsSurface, BevelError> {
    check_surface(s)?;
    let (a, b) = dir_domain(s, dir);
    if !(t.is_finite() && t >= a && t <= b) {
        return Err(invalid_arg(
            "the knot lies in the parameter domain",
            format!(
                "{{\"dir\":\"{}\",\"t\":{},\"domain\":[{},{}]}}",
                dir.as_str(),
                fmt_json_f64(t),
                fmt_json_f64(a),
                fmt_json_f64(b)
            ),
        ));
    }
    if times < 1 {
        return Err(invalid_arg(
            "times is an integer >= 1",
            format!("{{\"times\":{times}}}"),
        ));
    }
    let p = match dir {
        SurfaceDirection::U => s.degree_u,
        SurfaceDirection::V => s.degree_v,
    };
    Ok(map_lines(s, dir, p, |q, knots, h| {
        insert_h(q, knots, h, t, times)
    }))
}

/// Insert every missing knot of the non-decreasing list `knots` along `dir`.
pub fn surface_refine(
    s: &NurbsSurface,
    dir: SurfaceDirection,
    knots: &[f64],
) -> Result<NurbsSurface, BevelError> {
    check_surface(s)?;
    let (a, b) = dir_domain(s, dir);
    for (i, &t) in knots.iter().enumerate() {
        if !t.is_finite() || t < a || t > b || (i > 0 && t < knots[i - 1]) {
            return Err(invalid_arg(
                "knots is a non-decreasing list inside the domain",
                format!(
                    "{{\"dir\":\"{}\",\"domain\":[{},{}]}}",
                    dir.as_str(),
                    fmt_json_f64(a),
                    fmt_json_f64(b)
                ),
            ));
        }
    }
    let p = match dir {
        SurfaceDirection::U => s.degree_u,
        SurfaceDirection::V => s.degree_v,
    };
    Ok(map_lines(s, dir, p, |q, current, h| {
        refine_h(q, current, h, knots)
    }))
}

/// Raise the degree along `dir` by `by` exactly (clamping end knots first).
pub fn surface_elevate(
    s: &NurbsSurface,
    dir: SurfaceDirection,
    by: usize,
) -> Result<NurbsSurface, BevelError> {
    check_surface(s)?;
    let p = match dir {
        SurfaceDirection::U => s.degree_u,
        SurfaceDirection::V => s.degree_v,
    };
    Ok(map_lines(s, dir, p + by, |q, knots, h| {
        let (ck, ch) = clamp_h(q, knots, h);
        elevate_h(q, &ck, &ch, by)
    }))
}

/// Split at isoparm `dir = t` (strictly inside domain) into before/after surfaces.
pub fn surface_split(
    s: &NurbsSurface,
    dir: SurfaceDirection,
    t: f64,
) -> Result<(NurbsSurface, NurbsSurface), BevelError> {
    check_surface(s)?;
    let (a, b) = dir_domain(s, dir);
    if !(t.is_finite() && t > a && t < b) {
        return Err(invalid_arg(
            "the split parameter lies strictly inside the domain",
            format!(
                "{{\"dir\":\"{}\",\"t\":{},\"domain\":[{},{}]}}",
                dir.as_str(),
                fmt_json_f64(t),
                fmt_json_f64(a),
                fmt_json_f64(b)
            ),
        ));
    }
    let p = match dir {
        SurfaceDirection::U => s.degree_u,
        SurfaceDirection::V => s.degree_v,
    };
    let mut lines = transform_lines(s, dir, p, |q, knots, h| {
        let (ck, ch) = clamp_h(q, knots, h);
        insert_h(q, &ck, &ch, t, q)
    });
    // Preserve exact Cartesian weight round-trip rounding matching nurbs-surface.ts.
    for line in &mut lines.hs {
        for pt in line.iter_mut() {
            let w = pt[3];
            if w != 1.0 {
                for coord in pt.iter_mut().take(3) {
                    *coord = (*coord / w) * w;
                }
            }
        }
    }
    let first = lines.knots.iter().position(|&k| k == t).unwrap();
    let last = lines.knots.iter().rposition(|&k| k == t).unwrap();

    let mut before_knots = Vec::with_capacity(first + p + 1);
    before_knots.extend_from_slice(&lines.knots[..first]);
    before_knots.resize(first + p + 1, t);
    let before = Lines {
        p,
        knots: before_knots,
        hs: lines.hs.iter().map(|h| h[..first].to_vec()).collect(),
    };

    let mut after_knots = Vec::with_capacity(p + 1 + lines.knots.len() - last - 1);
    after_knots.resize(p + 1, t);
    after_knots.extend_from_slice(&lines.knots[(last + 1)..]);
    let after = Lines {
        p,
        knots: after_knots,
        hs: lines.hs.iter().map(|h| h[(last - p)..].to_vec()).collect(),
    };

    Ok((with_lines(s, dir, before), with_lines(s, dir, after)))
}

/// Normalize `s` along `dir` to clamped knots on `[0, 1]`.
pub fn surface_normalize(s: &NurbsSurface, dir: SurfaceDirection) -> NurbsSurface {
    let p = match dir {
        SurfaceDirection::U => s.degree_u,
        SurfaceDirection::V => s.degree_v,
    };
    map_lines(s, dir, p, |q, knots, h| {
        let (ck, ch) = clamp_h(q, knots, h);
        let a = ck[0];
        let b = ck[ck.len() - 1];
        let nk = ck
            .iter()
            .map(|&t| if t == b { 1.0 } else { (t - a) / (b - a) })
            .collect();
        (nk, ch)
    })
}

/// Make surfaces compatible along `dir`: domain `[0, 1]`, highest degree, and union knot vector.
pub fn surface_compatible(
    surfaces: &[NurbsSurface],
    dir: SurfaceDirection,
) -> Result<Vec<NurbsSurface>, BevelError> {
    if surfaces.is_empty() {
        return Err(invalid_arg(
            "compatible takes at least one surface",
            "{}".to_string(),
        ));
    }
    for s in surfaces {
        check_surface(s)?;
    }
    let degree = surfaces
        .iter()
        .map(|s| match dir {
            SurfaceDirection::U => s.degree_u,
            SurfaceDirection::V => s.degree_v,
        })
        .max()
        .unwrap_or(1);
    let mut raised = Vec::with_capacity(surfaces.len());
    for s in surfaces {
        let n = surface_normalize(s, dir);
        let p = match dir {
            SurfaceDirection::U => n.degree_u,
            SurfaceDirection::V => n.degree_v,
        };
        raised.push(surface_elevate(&n, dir, degree - p)?);
    }
    let knot_refs: Vec<&[f64]> = raised
        .iter()
        .map(|s| match dir {
            SurfaceDirection::U => s.knots_u.as_slice(),
            SurfaceDirection::V => s.knots_v.as_slice(),
        })
        .collect();
    let union = merge_knots(&knot_refs);
    let mut out = Vec::with_capacity(raised.len());
    for s in &raised {
        out.push(surface_refine(s, dir, &union)?);
    }
    Ok(out)
}

/// Extrapolated Bezier control points of the same polynomial on `[0, lambda]` (de Casteljau).
fn extrapolate_bezier(bezier: &[H4], lambda: f64) -> Vec<H4> {
    let mut q = bezier.to_vec();
    let mut out = Vec::with_capacity(q.len());
    out.push(q[0]);
    for k in 1..q.len() {
        for i in 0..(q.len() - k) {
            let a = q[i];
            let b = q[i + 1];
            for c in 0..4 {
                q[i][c] = (1.0 - lambda) * a[c] + lambda * b[c];
            }
        }
        out.push(q[0]);
    }
    out
}

fn net_scale(s: &NurbsSurface) -> f64 {
    let mut m = 1.0_f64;
    for &p in &s.points {
        m = m.max(p[0].abs()).max(p[1].abs()).max(p[2].abs());
    }
    m
}

fn remove_knot_surface(
    s: &NurbsSurface,
    dir: SurfaceDirection,
    u: f64,
    times: usize,
    tol: f64,
) -> NurbsSurface {
    let mut lines = lines_of(s, dir);
    for _ in 0..times {
        let mut next_knots: Option<Vec<f64>> = None;
        let mut next_hs = Vec::with_capacity(lines.hs.len());
        let mut all_ok = true;
        for h in &lines.hs {
            match remove_knot_h(lines.p, &lines.knots, h, u, tol) {
                Some((nk, nh)) => {
                    if next_knots.is_none() {
                        next_knots = Some(nk);
                    }
                    next_hs.push(nh);
                }
                None => {
                    all_ok = false;
                    break;
                }
            }
        }
        if !all_ok {
            break;
        }
        lines = Lines {
            p: lines.p,
            knots: next_knots.unwrap(),
            hs: next_hs,
        };
    }
    with_lines(s, dir, lines)
}

fn surface_insert_knot_raw(
    s: &NurbsSurface,
    dir: SurfaceDirection,
    t: f64,
    times: usize,
) -> NurbsSurface {
    let p = match dir {
        SurfaceDirection::U => s.degree_u,
        SurfaceDirection::V => s.degree_v,
    };
    map_lines(s, dir, p, |q, knots, h| insert_h(q, knots, h, t, times))
}

fn extend_end(
    raw: &NurbsSurface,
    dir: SurfaceDirection,
    d: f64,
    continuity: Continuity,
) -> NurbsSurface {
    let p = match dir {
        SurfaceDirection::U => raw.degree_u,
        SurfaceDirection::V => raw.degree_v,
    };
    let s = map_lines(raw, dir, p, |q, knots, h| clamp_h(q, knots, h));
    let lines = lines_of(&s, dir);
    let knots = &lines.knots;
    let n = lines.hs[0].len();
    let b = knots[n];
    let tol = 1e-12 * net_scale(&s);

    if continuity == Continuity::G1 {
        let factor = (p as f64) / (b - knots[n - 1]);
        let hs = lines
            .hs
            .iter()
            .map(|h| {
                let last = h[n - 1];
                let prev = h[n - 2];
                let mut out = Vec::with_capacity(n + p);
                out.extend_from_slice(h);
                for k in 1..=p {
                    let scale = ((k as f64) / (p as f64)) * d * factor;
                    out.push([
                        last[0] + scale * (last[0] - prev[0]),
                        last[1] + scale * (last[1] - prev[1]),
                        last[2] + scale * (last[2] - prev[2]),
                        last[3] + scale * (last[3] - prev[3]),
                    ]);
                }
                out
            })
            .collect();
        let mut ext_knots = Vec::with_capacity(n + 2 * p + 1);
        ext_knots.extend_from_slice(&knots[..n]);
        ext_knots.resize(n + p, b);
        ext_knots.resize(n + 2 * p + 1, b + d);
        let extended = with_lines(
            &s,
            dir,
            Lines {
                p,
                knots: ext_knots,
                hs,
            },
        );
        return remove_knot_surface(&extended, dir, b, p, tol);
    }

    // G2: continue the last Bezier span [c, b] to [c, b + d].
    let c = *knots.iter().rev().find(|&&t| t < b).unwrap();
    let start = knots[p];
    let mc = knots.iter().filter(|&&t| t == c).count();
    let bez = if c > start {
        lines_of(&surface_insert_knot_raw(&s, dir, c, p - mc), dir)
    } else {
        lines
    };
    let m = bez.hs[0].len();
    let lambda = (b + d - c) / (b - c);
    let hs = bez
        .hs
        .iter()
        .map(|h| {
            let segment = &h[(m - 1 - p)..m];
            let extrap = extrapolate_bezier(segment, lambda);
            let mut out = h.clone();
            out[(m - 1 - p)..m].copy_from_slice(&extrap);
            out
        })
        .collect();
    let mut ext_knots = Vec::with_capacity(m + p + 1);
    ext_knots.extend_from_slice(&bez.knots[..m]);
    ext_knots.resize(m + p + 1, b + d);
    let extended = with_lines(
        &s,
        dir,
        Lines {
            p,
            knots: ext_knots,
            hs,
        },
    );
    if c > start {
        remove_knot_surface(&extended, dir, c, p - mc, tol)
    } else {
        extended
    }
}

fn reach(s: &NurbsSurface, e: &NurbsSurface, side: PatchSide) -> f64 {
    let pick = |x: &NurbsSurface, f: f64| -> P3 {
        let ((u0, u1), (v0, v1)) = surface_domain(x);
        match side {
            PatchSide::U0 => surface_point(x, u0, v0 + (v1 - v0) * f),
            PatchSide::U1 => surface_point(x, u1, v0 + (v1 - v0) * f),
            PatchSide::V0 => surface_point(x, u0 + (u1 - u0) * f, v0),
            PatchSide::V1 => surface_point(x, u0 + (u1 - u0) * f, v1),
        }
    };
    let mut sum = 0.0;
    for k in 0..=SIDE_SAMPLES {
        let f = (k as f64) / (SIDE_SAMPLES as f64);
        sum += dist3(pick(s, f), pick(e, f));
    }
    sum / ((SIDE_SAMPLES + 1) as f64)
}

/// Extend `s` past `side` by approximately `length` meters (mean distance between old and new side).
pub fn surface_extend(
    s: &NurbsSurface,
    side: PatchSide,
    length: f64,
    options: ExtendOptions,
) -> Result<NurbsSurface, BevelError> {
    check_surface(s)?;
    if !(length.is_finite() && length > 0.0) {
        return Err(invalid_arg(
            "length is a finite number > 0",
            format!("{{\"length\":{}}}", fmt_json_f64(length)),
        ));
    }
    let continuity = options.continuity;
    if continuity != Continuity::G1 && continuity != Continuity::G2 {
        return Err(invalid_arg(
            "continuity is 'G1' or 'G2'",
            format!("{{\"continuity\":\"{}\"}}", continuity.as_str()),
        ));
    }
    let dir = side.axis();
    let at_start = !side.is_end();
    let base = if at_start {
        surface_reverse(s, dir)
    } else {
        s.clone()
    };
    let end_side = match dir {
        SurfaceDirection::U => PatchSide::U1,
        SurfaceDirection::V => PatchSide::V1,
    };

    let b = dir_domain(&base, dir).1;
    let ((u0, u1), (v0, v1)) = surface_domain(&base);
    let mut speed = 0.0;
    for k in 0..=SIDE_SAMPLES {
        let f = (k as f64) / (SIDE_SAMPLES as f64);
        let (u, v) = match dir {
            SurfaceDirection::U => (b, v0 + (v1 - v0) * f),
            SurfaceDirection::V => (u0 + (u1 - u0) * f, b),
        };
        let d = surface_derivatives(&base, u, v, 1);
        let w = match dir {
            SurfaceDirection::U => d[1][0],
            SurfaceDirection::V => d[0][1],
        };
        speed += (w[0] * w[0] + w[1] * w[1] + w[2] * w[2]).sqrt();
    }
    speed /= (SIDE_SAMPLES + 1) as f64;
    if !(speed > 0.0) {
        return Err(degenerate_geometry(
            "the patch has a cross-boundary tangent at the side",
            format!("{{\"side\":\"{}\"}}", side.as_str()),
            None,
        ));
    }

    let mut d0 = length / speed;
    let mut extended = extend_end(&base, dir, d0, continuity);
    let mut g0 = reach(&base, &extended, end_side) - length;
    let mut d1 = d0 * (length / (g0 + length));
    for _ in 0..24 {
        if !(g0.abs() > 1e-10 * length) {
            break;
        }
        let next = extend_end(&base, dir, d1, continuity);
        let g1 = reach(&base, &next, end_side) - length;
        extended = next;
        if g1.abs() <= 1e-10 * length || g1 == g0 {
            break;
        }
        let d2 = d1 - (g1 * (d1 - d0)) / (g1 - g0);
        d0 = d1;
        g0 = g1;
        d1 = if d2 > 0.0 { d2 } else { d1 / 2.0 };
    }

    let valid = check_surface(&extended).is_ok();
    let got = reach(&base, &extended, end_side);
    if !valid || !((got - length).abs() <= EXTEND_REACH_TOLERANCE * length) {
        return Err(failed_precondition(
            "the extension cannot reach the requested length with a valid patch",
            format!(
                "{{\"side\":\"{}\",\"requested\":{},\"reached\":{},\"valid\":{},\"hint\":\"extend by a shorter length or extend in several steps\"}}",
                side.as_str(),
                fmt_json_f64(length),
                fmt_json_f64(got),
                valid
            ),
            None,
        ));
    }

    if !at_start {
        return Ok(extended);
    }
    let mut back = surface_reverse(&extended, dir);
    let shift = dir_domain(&back, dir).1 - dir_domain(s, dir).1;
    match dir {
        SurfaceDirection::U => {
            for t in &mut back.knots_u {
                *t -= shift;
            }
        }
        SurfaceDirection::V => {
            for t in &mut back.knots_v {
                *t -= shift;
            }
        }
    }
    Ok(back)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::nurbs::basis::check_curve;
    use crate::nurbs::eval::curve_point;
    use std::f64::consts::FRAC_1_SQRT_2;

    struct ParkMiller {
        state: u64,
    }

    impl ParkMiller {
        fn new(seed: u64) -> Self {
            let mut r = Self { state: seed };
            for _ in 0..4 {
                r.next();
            }
            r
        }

        fn next(&mut self) -> f64 {
            self.state = (self.state * 16807) % 2147483647;
            (self.state as f64) / 2147483647.0
        }
    }

    fn knot_vector(rand: &mut ParkMiller, p: usize, count: usize) -> Vec<f64> {
        let mut interior = Vec::new();
        for _ in 0..(count - p - 1) {
            interior.push(0.05 + 0.9 * rand.next());
        }
        interior.sort_by(|a, b| a.total_cmp(b));
        if interior.len() >= 2 && p >= 2 && rand.next() < 0.4 {
            interior[1] = interior[0];
        }
        let mut out = vec![0.0; p + 1];
        out.extend(interior);
        out.resize(count + p + 1, 1.0);
        out
    }

    fn random_surface(seed: u64, rational: bool) -> NurbsSurface {
        let mut rand = ParkMiller::new(seed);
        let p = 1 + (rand.next() * 4.0).floor() as usize;
        let q = 1 + (rand.next() * 4.0).floor() as usize;
        let nu = p + 1 + (rand.next() * 4.0).floor() as usize;
        let nv = q + 1 + (rand.next() * 4.0).floor() as usize;
        let mut points = Vec::with_capacity(nu * nv);
        for i in 0..nu {
            for j in 0..nv {
                points.push([
                    i as f64 + rand.next() * 0.5,
                    j as f64 + rand.next() * 0.5,
                    rand.next(),
                ]);
            }
        }
        let knots_u = knot_vector(&mut rand, p, nu);
        let knots_v = knot_vector(&mut rand, q, nv);
        let weights = if rational {
            Some((0..(nu * nv)).map(|_| 0.5 + rand.next()).collect())
        } else {
            None
        };
        NurbsSurface {
            degree_u: p,
            degree_v: q,
            nu,
            nv,
            points,
            weights,
            knots_u,
            knots_v,
        }
    }

    fn deviation(a: &NurbsSurface, b: &NurbsSurface, seed: u64, on: &NurbsSurface) -> f64 {
        let mut rand = ParkMiller::new(seed);
        let ((u0, u1), (v0, v1)) = surface_domain(on);
        let mut worst = 0.0_f64;
        for _ in 0..2048 {
            let u = u0 + (u1 - u0) * rand.next();
            let v = v0 + (v1 - v0) * rand.next();
            worst = worst.max(dist3(surface_point(a, u, v), surface_point(b, u, v)));
        }
        worst
    }

    fn seeds() -> Vec<u64> {
        (0..12).map(|k| 101 + 37 * k).collect()
    }

    fn unit_circle() -> NurbsCurve {
        let h = FRAC_1_SQRT_2;
        NurbsCurve {
            degree: 2,
            points: vec![
                [1.0, 0.0, 0.0],
                [1.0, 1.0, 0.0],
                [0.0, 1.0, 0.0],
                [-1.0, 1.0, 0.0],
                [-1.0, 0.0, 0.0],
                [-1.0, -1.0, 0.0],
                [0.0, -1.0, 0.0],
                [1.0, -1.0, 0.0],
                [1.0, 0.0, 0.0],
            ],
            weights: Some(vec![1.0, h, 1.0, h, 1.0, h, 1.0, h, 1.0]),
            knots: vec![
                0.0, 0.0, 0.0, 0.25, 0.25, 0.5, 0.5, 0.75, 0.75, 1.0, 1.0, 1.0,
            ],
        }
    }

    #[test]
    fn curve_insert_refine_elevate_split_and_remove_preserve_shape() {
        let circle = unit_circle();
        let inserted = insert_knot(&circle, 0.3, 2);
        let refined = refine_curve(&circle, &[0.1, 0.6, 0.6]);
        let raised = elevate_curve(&circle, 2);
        assert_eq!(raised.degree, 4);
        assert_eq!(inserted.points.len(), 11);
        for c in [&inserted, &refined, &raised] {
            assert!(check_curve(c).is_ok());
            for i in 0..=29 {
                let t = i as f64 / 29.0;
                assert!(dist3(curve_point(c, t), curve_point(&circle, t)) < 1e-12);
            }
        }

        let (left, right) = split_curve(&circle, 0.4).unwrap();
        assert!(check_curve(&left).is_ok());
        assert!(check_curve(&right).is_ok());
        for i in 0..=10 {
            let t = 0.4 * (i as f64) / 10.0;
            assert!(dist3(curve_point(&left, t), curve_point(&circle, t)) < 1e-12);
            let tr = 0.4 + 0.6 * (i as f64) / 10.0;
            assert!(dist3(curve_point(&right, tr), curve_point(&circle, tr)) < 1e-12);
        }

        let removed = remove_knot(&inserted, 0.3, 1e-11).unwrap();
        assert_eq!(removed.points.len(), 10);
        for i in 0..=20 {
            let t = i as f64 / 20.0;
            assert!(dist3(curve_point(&removed, t), curve_point(&circle, t)) < 1e-11);
        }
    }

    #[test]
    fn surface_insert_refine_and_elevate_keep_shape_across_degrees_1_to_4() {
        let all_seeds = seeds();
        for (k, &seed) in all_seeds.iter().enumerate() {
            let s = random_surface(seed, k % 3 == 0);
            for dir in [SurfaceDirection::U, SurfaceDirection::V] {
                let inserted = surface_insert_knot(&s, dir, 0.37, 2).unwrap();
                let refined = surface_refine(&s, dir, &[0.2, 0.5, 0.5, 0.81]).unwrap();
                for out in [&inserted, &refined] {
                    assert!(check_surface(out).is_ok());
                    assert!(deviation(&s, out, seed, &s) <= 1e-12);
                }
                let before = match dir {
                    SurfaceDirection::U => s.nu,
                    SurfaceDirection::V => s.nv,
                };
                let after = match dir {
                    SurfaceDirection::U => inserted.nu,
                    SurfaceDirection::V => inserted.nv,
                };
                assert!(after > before);
            }
        }

        for (k, &seed) in all_seeds.iter().enumerate() {
            let s = random_surface(seed, k % 4 == 1);
            for dir in [SurfaceDirection::U, SurfaceDirection::V] {
                for by in [1usize, 2usize] {
                    let e = surface_elevate(&s, dir, by).unwrap();
                    assert!(check_surface(&e).is_ok());
                    assert!(deviation(&s, &e, seed + by as u64, &s) <= 1e-12);
                    let (knots, p, before, after, deg_after) = match dir {
                        SurfaceDirection::U => (&s.knots_u, s.degree_u, s.nu, e.nu, e.degree_u),
                        SurfaceDirection::V => (&s.knots_v, s.degree_v, s.nv, e.nv, e.degree_v),
                    };
                    let mut interior = knots[(p + 1)..(knots.len() - p - 1)].to_vec();
                    interior.dedup();
                    let spans = interior.len() + 1;
                    assert_eq!(after, before + by * spans);
                    assert_eq!(deg_after, p + by);
                }
            }
        }
    }

    #[test]
    fn falsifier_elevation_missing_row_fails_shape_test() {
        let base = (1..=64)
            .map(|k| random_surface(k, false))
            .find(|x| x.degree_u >= 3)
            .unwrap();
        let s = surface_refine(&base, SurfaceDirection::U, &[0.5]).unwrap();
        let e = surface_elevate(&s, SurfaceDirection::U, 1).unwrap();
        let mid = e.nu >> 1;
        let mut knots_u = e.knots_u.clone();
        let pos = knots_u.iter().position(|&k| k == 0.5).unwrap();
        knots_u.remove(pos);
        let mut points = Vec::with_capacity((e.nu - 1) * e.nv);
        for i in 0..e.nu {
            if i != mid {
                points.extend_from_slice(&e.points[(i * e.nv)..((i + 1) * e.nv)]);
            }
        }
        let broken = NurbsSurface {
            degree_u: e.degree_u,
            degree_v: e.degree_v,
            nu: e.nu - 1,
            nv: e.nv,
            points,
            weights: None,
            knots_u,
            knots_v: e.knots_v.clone(),
        };
        assert!(check_surface(&broken).is_ok());
        assert!(deviation(&s, &broken, 1, &s) > 1e-6);
    }

    #[test]
    fn surface_split_is_g2_exact_and_rejects_bad_params() {
        let all_seeds = seeds();
        for (k, &seed) in all_seeds.iter().enumerate() {
            let s = random_surface(seed, k % 3 == 2);
            for dir in [SurfaceDirection::U, SurfaceDirection::V] {
                let (a, b) = surface_split(&s, dir, 0.43).unwrap();
                assert!(deviation(&s, &a, seed, &a) <= 1e-12);
                assert!(deviation(&s, &b, seed, &b) <= 1e-12);
                let ((_, au1), (_, av1)) = surface_domain(&a);
                let ((bu0, _), (bv0, _)) = surface_domain(&b);
                match dir {
                    SurfaceDirection::U => assert_eq!((au1, bu0), (0.43, 0.43)),
                    SurfaceDirection::V => assert_eq!((av1, bv0), (0.43, 0.43)),
                }
                let ((u0, u1), (v0, v1)) = surface_domain(&s);
                for f in [0.1, 0.5, 0.9] {
                    let (u, v) = match dir {
                        SurfaceDirection::U => (0.43, v0 + (v1 - v0) * f),
                        SurfaceDirection::V => (u0 + (u1 - u0) * f, 0.43),
                    };
                    let da = surface_derivatives(&a, u, v, 2);
                    let db = surface_derivatives(&b, u, v, 2);
                    let ds = surface_derivatives(&s, u, v, 2);
                    for &(i, j) in &[(0, 0), (1, 0), (0, 1), (2, 0), (1, 1), (0, 2)] {
                        let ref_v = ds[i][j];
                        let scale = 1.0 + (ref_v[0] * ref_v[0] + ref_v[1] * ref_v[1] + ref_v[2] * ref_v[2]).sqrt();
                        assert!(dist3(da[i][j], db[i][j]) / scale < 1e-9);
                    }
                }
            }
        }

        let s = random_surface(all_seeds[0], false);
        for t in [-0.1, 0.0, 1.0, 1.5, f64::NAN] {
            let err = surface_split(&s, SurfaceDirection::U, t).unwrap_err();
            assert_eq!(err.code, "model-invalid-argument");
        }
    }

    #[test]
    fn surface_extend_preserves_original_reach_and_continuity() {
        let all_seeds = seeds();
        for (k, &seed) in all_seeds[..8].iter().enumerate() {
            let s = random_surface(seed, k % 4 == 3);
            for side in [PatchSide::U0, PatchSide::U1, PatchSide::V0, PatchSide::V1] {
                for continuity in [Continuity::G1, Continuity::G2] {
                    let e = surface_extend(&s, side, 0.3, ExtendOptions { continuity }).unwrap();
                    assert!(check_surface(&e).is_ok());
                    assert!(deviation(&e, &s, seed, &s) < 1e-9);

                    let dir = side.axis();
                    let ((su0, su1), (sv0, sv1)) = surface_domain(&s);
                    let ((eu0, eu1), (ev0, ev1)) = surface_domain(&e);
                    let old = match side {
                        PatchSide::U0 => su0,
                        PatchSide::U1 => su1,
                        PatchSide::V0 => sv0,
                        PatchSide::V1 => sv1,
                    };
                    let now = match side {
                        PatchSide::U0 => eu0,
                        PatchSide::U1 => eu1,
                        PatchSide::V0 => ev0,
                        PatchSide::V1 => ev1,
                    };
                    if !side.is_end() {
                        assert!(now < old);
                    } else {
                        assert!(now > old);
                    }

                    let mut sum = 0.0;
                    for i in 0..=16 {
                        let f = i as f64 / 16.0;
                        let (p, q) = match dir {
                            SurfaceDirection::U => {
                                let along = sv0 + (sv1 - sv0) * f;
                                (surface_point(&s, old, along), surface_point(&e, now, along))
                            }
                            SurfaceDirection::V => {
                                let along = su0 + (su1 - su0) * f;
                                (surface_point(&s, along, old), surface_point(&e, along, now))
                            }
                        };
                        sum += dist3(p, q);
                    }
                    assert!((sum / 17.0 - 0.3).abs() < 1e-6);

                    let order = continuity.order();
                    let h = 1e-7;
                    let along = match dir {
                        SurfaceDirection::U => (sv0 + sv1) * 0.5,
                        SurfaceDirection::V => (su0 + su1) * 0.5,
                    };
                    let inside = if !side.is_end() { old + h } else { old - h };
                    let outside = if !side.is_end() { old - h } else { old + h };
                    let pick = |surf: &NurbsSurface, x: f64| -> P3 {
                        let (u, v) = match dir {
                            SurfaceDirection::U => (x, along),
                            SurfaceDirection::V => (along, x),
                        };
                        let d = surface_derivatives(surf, u, v, order);
                        match dir {
                            SurfaceDirection::U => d[order][0],
                            SurfaceDirection::V => d[0][order],
                        }
                    };
                    let di = pick(&e, inside);
                    let doo = pick(&e, outside);
                    let ref_v = pick(&s, old);
                    let scale = 1.0 + (ref_v[0] * ref_v[0] + ref_v[1] * ref_v[1] + ref_v[2] * ref_v[2]).sqrt();
                    assert!(dist3(di, doo) / scale < 1e-4);
                }
            }
        }

        let s = random_surface(all_seeds[5], false);
        let g2 = surface_extend(&s, PatchSide::U1, 0.2, ExtendOptions::default()).unwrap();
        assert_eq!(g2.nu, s.nu);
        let g1 = surface_extend(
            &s,
            PatchSide::U1,
            0.2,
            ExtendOptions {
                continuity: Continuity::G1,
            },
        )
        .unwrap();
        assert_eq!(g1.nu, s.nu + s.degree_u - 1);
        assert!(surface_extend(&s, PatchSide::U1, -1.0, ExtendOptions::default()).is_err());
    }

    #[test]
    fn surface_compatible_and_frame_surface() {
        let all_seeds = seeds();
        let surfaces: Vec<NurbsSurface> = all_seeds[..4]
            .iter()
            .enumerate()
            .map(|(k, &seed)| random_surface(seed, k == 1))
            .collect();
        for dir in [SurfaceDirection::U, SurfaceDirection::V] {
            let out = surface_compatible(&surfaces, dir).unwrap();
            let first = &out[0];
            for (k, s) in out.iter().enumerate() {
                match dir {
                    SurfaceDirection::U => {
                        assert_eq!(s.degree_u, first.degree_u);
                        assert_eq!(s.knots_u, first.knots_u);
                    }
                    SurfaceDirection::V => {
                        assert_eq!(s.degree_v, first.degree_v);
                        assert_eq!(s.knots_v, first.knots_v);
                    }
                }
                assert!(deviation(&surfaces[k], s, (k + 3) as u64, &surfaces[k]) <= 1e-12);
            }
        }

        let s = &surfaces[0];
        for side in [PatchSide::U0, PatchSide::U1, PatchSide::V0, PatchSide::V1] {
            let framed = frame_surface(s, side, SurfaceDirection::U, false);
            let unframed = frame_surface(&framed, side, SurfaceDirection::U, true);
            assert!(deviation(s, &unframed, 7, s) <= 1e-12);
            let p_orig = side_point(s, side, 0.35);
            let p_framed = side_point(&framed, PatchSide::U0, 0.35);
            assert!(dist3(p_orig, p_framed) <= 1e-12);
        }
    }

    #[test]
    fn rational_quarter_cylinder_extend_validity_and_reach() {
        let w = FRAC_1_SQRT_2;
        let quarter = NurbsSurface {
            degree_u: 2,
            degree_v: 1,
            nu: 3,
            nv: 2,
            points: vec![
                [1.0, 0.0, 0.0],
                [1.0, 0.0, 1.0],
                [1.0, 1.0, 0.0],
                [1.0, 1.0, 1.0],
                [0.0, 1.0, 0.0],
                [0.0, 1.0, 1.0],
            ],
            weights: Some(vec![1.0, 1.0, w, w, 1.0, 1.0]),
            knots_u: vec![0.0, 0.0, 0.0, 1.0, 1.0, 1.0],
            knots_v: vec![0.0, 0.0, 1.0, 1.0],
        };
        let reach_of = |e: &NurbsSurface| -> f64 {
            let ((_, u1_q), (v0_q, _)) = surface_domain(&quarter);
            let ((_, u1_e), (v0_e, _)) = surface_domain(e);
            dist3(surface_point(&quarter, u1_q, v0_q), surface_point(e, u1_e, v0_e))
        };

        for len in [3.0, 6.0, 12.0] {
            match surface_extend(
                &quarter,
                PatchSide::U1,
                len,
                ExtendOptions {
                    continuity: Continuity::G2,
                },
            ) {
                Ok(surf) => {
                    assert!(check_surface(&surf).is_ok());
                    if let Some(ws) = &surf.weights {
                        assert!(ws.iter().copied().fold(f64::INFINITY, f64::min) > 0.0);
                    }
                }
                Err(e) => assert_eq!(e.code, "model-precondition"),
            }
            match surface_extend(
                &quarter,
                PatchSide::U1,
                len,
                ExtendOptions {
                    continuity: Continuity::G1,
                },
            ) {
                Ok(surf) => assert!((reach_of(&surf) - len).abs() < 1e-3 * len),
                Err(e) => assert_eq!(e.code, "model-precondition"),
            }
        }

        let over_long = surface_extend(
            &quarter,
            PatchSide::U1,
            3.0,
            ExtendOptions {
                continuity: Continuity::G1,
            },
        );
        assert!(over_long.is_err());

        let reachable = surface_extend(
            &quarter,
            PatchSide::U1,
            0.2,
            ExtendOptions {
                continuity: Continuity::G2,
            },
        )
        .unwrap();
        assert!((reach_of(&reachable) - 0.2).abs() < 1e-3);
    }

    #[test]
    fn unclamped_curve_and_surface_clamping_normalization_and_extend_errors() {
        // Uniform unclamped cubic B-spline on domain [3, 5]
        let unclamped = NurbsCurve {
            degree: 3,
            points: vec![
                [0.0, 0.0, 0.0],
                [1.0, 2.0, 0.0],
                [2.0, 2.0, 1.0],
                [3.0, 0.0, 1.0],
                [4.0, 1.0, 0.0],
            ],
            weights: None,
            knots: vec![0.0, 1.0, 2.0, 3.0, 4.0, 5.0, 6.0, 7.0, 8.0],
        };
        assert!(check_curve(&unclamped).is_ok());
        assert_eq!(domain(&unclamped), (3.0, 5.0));

        let norm = normalize_curve(&unclamped);
        assert!(check_curve(&norm).is_ok());
        assert_eq!(domain(&norm), (0.0, 1.0));
        assert!(norm.weights.is_none());
        for i in 0..=20 {
            let f = i as f64 / 20.0;
            let p_orig = curve_point(&unclamped, 3.0 + 2.0 * f);
            let p_norm = curve_point(&norm, f);
            assert!(dist3(p_orig, p_norm) < 1e-12);
        }

        let (left, right) = split_curve(&unclamped, 4.2).unwrap();
        assert_eq!(domain(&left), (3.0, 4.2));
        assert_eq!(domain(&right), (4.2, 5.0));
        assert!(dist3(curve_point(&left, 3.6), curve_point(&unclamped, 3.6)) < 1e-12);
        assert!(dist3(curve_point(&right, 4.6), curve_point(&unclamped, 4.6)) < 1e-12);

        // Non-unit domain surface extend at u0 shifts knots so original part keeps [-2, 4]
        let plane = NurbsSurface {
            degree_u: 1,
            degree_v: 1,
            nu: 2,
            nv: 2,
            points: vec![
                [0.0, 0.0, 0.0],
                [0.0, 1.0, 0.0],
                [6.0, 0.0, 0.0],
                [6.0, 1.0, 0.0],
            ],
            weights: None,
            knots_u: vec![-2.0, -2.0, 4.0, 4.0],
            knots_v: vec![0.0, 0.0, 1.0, 1.0],
        };
        let ext = surface_extend(&plane, PatchSide::U0, 1.5, ExtendOptions::default()).unwrap();
        let ((eu0, eu1), _) = surface_domain(&ext);
        assert!((eu1 - 4.0).abs() < 1e-12);
        assert!((eu0 - (-3.5)).abs() < 1e-9);
        assert!(dist3(surface_point(&ext, -2.0, 0.5), [0.0, 0.5, 0.0]) < 1e-12);
        assert!(dist3(surface_point(&ext, eu0, 0.5), [-1.5, 0.5, 0.0]) < 1e-9);

        // Invalid continuity and degenerate zero cross-boundary tangent
        let bad_cont = surface_extend(
            &plane,
            PatchSide::U1,
            0.5,
            ExtendOptions {
                continuity: Continuity::G3,
            },
        )
        .unwrap_err();
        assert_eq!(bad_cont.code, "model-invalid-argument");

        let collapsed = NurbsSurface {
            degree_u: 1,
            degree_v: 1,
            nu: 2,
            nv: 2,
            points: vec![
                [0.0, 0.0, 0.0],
                [0.0, 1.0, 0.0],
                [0.0, 0.0, 0.0],
                [0.0, 1.0, 0.0],
            ],
            weights: None,
            knots_u: vec![0.0, 0.0, 1.0, 1.0],
            knots_v: vec![0.0, 0.0, 1.0, 1.0],
        };
        let deg = surface_extend(&collapsed, PatchSide::U1, 0.5, ExtendOptions::default())
            .unwrap_err();
        assert_eq!(deg.code, "model-degenerate");

        // Verify seed sweep covers degrees 1..=4 in both directions
        let mut degrees = std::collections::BTreeSet::new();
        for seed in seeds() {
            let s = random_surface(seed, false);
            degrees.insert((0u8, s.degree_u));
            degrees.insert((1u8, s.degree_v));
        }
        assert!(degrees.len() >= 6);
    }
}
