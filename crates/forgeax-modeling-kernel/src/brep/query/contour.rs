//! Marching-squares scalar level-set extraction over the trimmed `(u, v)` domain of one face,
//! matching `@forgeax/engine-modeling`'s `src/brep/query/contour.ts`.

use std::collections::BTreeMap;

use crate::brep::query::trim_index::TrimIndex;
use crate::brep::surfaces::surface_point;
use crate::brep::types::Surface;
use crate::brep::vec::{P2, P3};

pub const BISECT: usize = 44;

/// A polyline traced on one face: `uv` and the surface points at those parameters.
#[derive(Debug, Clone, PartialEq)]
pub struct FaceCurve {
    pub face: usize,
    pub uv: Vec<P2>,
    pub points: Vec<P3>,
    pub closed: bool,
}

/// Level-set contours extracted on one face together with flatness and residual metrics.
#[derive(Debug, Clone, PartialEq)]
pub struct FaceContours {
    pub curves: Vec<FaceCurve>,
    /// True when the scalar field is within `flat_tol` of zero at every examined node.
    pub flat: bool,
    /// Largest `|value|` over the emitted vertices (bisected onto the level set, so near rounding).
    pub residual: f64,
    /// Largest `|value|` at the parameter midpoint of every chord: a sag indicator of the polyline
    /// between vertices (not a proven bound); it shrinks with `res`.
    pub chord_residual: f64,
}

#[inline]
fn lerp(a: P2, b: P2, t: f64) -> P2 {
    [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]
}

/// The zero level set of `value(u, v)` over the trimmed region of one face, by marching squares on a
/// `res x res` grid of the trim's parameter box. Every crossing vertex is bisected onto the level set
/// along its grid edge; the polylines are cut where they leave the trim (the cut is bisected too).
/// Cells that the trim cannot touch are never evaluated.
pub fn contour_face<F>(
    face: usize,
    surface: &Surface,
    trim: &TrimIndex,
    mut value: F,
    res: usize,
    flat_tol: f64,
) -> FaceContours
where
    F: FnMut(f64, f64) -> f64,
{
    let [u0, v0] = trim.lo;
    let [u1, v1] = trim.hi;
    let nu = res;
    let nv = res;
    let du = (u1 - u0) / (nu as f64);
    let dv = (v1 - v0) / (nv as f64);
    let mut nodes = vec![f64::NAN; (nu + 1) * (nv + 1)];

    let mut at = |i: usize, j: usize, value: &mut F| -> f64 {
        let k = j * (nu + 1) + i;
        let mut x = nodes[k];
        if x.is_nan() {
            x = value(u0 + (i as f64) * du, v0 + (j as f64) * dv);
            nodes[k] = x;
        }
        x
    };

    let mut edge_points: BTreeMap<usize, P2> = BTreeMap::new();
    let h_key = |i: usize, j: usize| -> usize { j * nu + i };
    let v_base = (nv + 1) * nu;
    let v_key = |i: usize, j: usize| -> usize { v_base + i * nv + j };

    let mut cross = |key: usize, a: P2, b: P2, fa: f64, value: &mut F| -> usize {
        if !edge_points.contains_key(&key) {
            let mut lo = 0.0_f64;
            let mut hi = 1.0_f64;
            let mut flo = fa;
            for _ in 0..BISECT {
                let mid = (lo + hi) * 0.5;
                let p = lerp(a, b, mid);
                let fm = value(p[0], p[1]);
                if (fm > 0.0) == (flo > 0.0) {
                    lo = mid;
                    flo = fm;
                } else {
                    hi = mid;
                }
            }
            edge_points.insert(key, lerp(a, b, (lo + hi) * 0.5));
        }
        key
    };

    let mut segments: Vec<[usize; 2]> = Vec::new();
    let mut flat = true;
    let mut examined = 0usize;

    for j in 0..nv {
        for i in 0..nu {
            if !trim.may_touch(
                [u0 + (i as f64) * du, v0 + (j as f64) * dv],
                [u0 + ((i + 1) as f64) * du, v0 + ((j + 1) as f64) * dv],
            ) {
                continue;
            }
            let f0 = at(i, j, &mut value);
            let f1 = at(i + 1, j, &mut value);
            let f2 = at(i + 1, j + 1, &mut value);
            let f3 = at(i, j + 1, &mut value);
            examined += 1;
            if f0.abs().max(f1.abs()).max(f2.abs()).max(f3.abs()) > flat_tol {
                flat = false;
            }
            let s = [f0 > 0.0, f1 > 0.0, f2 > 0.0, f3 > 0.0];
            let p0: P2 = [u0 + (i as f64) * du, v0 + (j as f64) * dv];
            let p1: P2 = [u0 + ((i + 1) as f64) * du, v0 + (j as f64) * dv];
            let p2: P2 = [u0 + ((i + 1) as f64) * du, v0 + ((j + 1) as f64) * dv];
            let p3: P2 = [u0 + (i as f64) * du, v0 + ((j + 1) as f64) * dv];
            let e: [Option<usize>; 4] = [
                if s[0] != s[1] {
                    Some(cross(h_key(i, j), p0, p1, f0, &mut value))
                } else {
                    None
                },
                if s[1] != s[2] {
                    Some(cross(v_key(i + 1, j), p1, p2, f1, &mut value))
                } else {
                    None
                },
                if s[3] != s[2] {
                    Some(cross(h_key(i, j + 1), p3, p2, f3, &mut value))
                } else {
                    None
                },
                if s[0] != s[3] {
                    Some(cross(v_key(i, j), p0, p3, f0, &mut value))
                } else {
                    None
                },
            ];
            let mut hit = [0usize; 4];
            let mut hit_len = 0usize;
            for item in e.into_iter().flatten() {
                hit[hit_len] = item;
                hit_len += 1;
            }
            if hit_len == 2 {
                segments.push([hit[0], hit[1]]);
            } else if hit_len == 4 {
                let centre = (f0 + f1 + f2 + f3) * 0.25 > 0.0;
                if centre == s[0] {
                    segments.push([e[0].unwrap(), e[1].unwrap()]);
                    segments.push([e[2].unwrap(), e[3].unwrap()]);
                } else {
                    segments.push([e[3].unwrap(), e[0].unwrap()]);
                    segments.push([e[1].unwrap(), e[2].unwrap()]);
                }
            }
        }
    }
    if examined == 0 {
        flat = false;
    }

    let mut curves: Vec<FaceCurve> = Vec::new();
    let mut residual = 0.0_f64;
    let mut chord_residual = 0.0_f64;
    for chain in join_segments(&segments) {
        let uv: Vec<P2> = chain.keys.iter().map(|k| edge_points[k]).collect();
        for run in trim_runs(&uv, chain.closed, trim) {
            let n = run.uv.len();
            for i in 0..n {
                let p = run.uv[i];
                let r = value(p[0], p[1]).abs();
                if r > residual {
                    residual = r;
                }
                if i + 1 < n || run.closed {
                    let m = lerp(p, run.uv[(i + 1) % n], 0.5);
                    let cr = value(m[0], m[1]).abs();
                    if cr > chord_residual {
                        chord_residual = cr;
                    }
                }
            }
            let points: Vec<P3> = run
                .uv
                .iter()
                .map(|&p| surface_point(surface, p[0], p[1]))
                .collect();
            curves.push(FaceCurve {
                face,
                uv: run.uv,
                points,
                closed: run.closed,
            });
        }
    }
    FaceContours {
        curves,
        flat,
        residual,
        chord_residual,
    }
}

struct Chain {
    keys: Vec<usize>,
    closed: bool,
}

fn join_segments(segments: &[[usize; 2]]) -> Vec<Chain> {
    let mut at: BTreeMap<usize, Vec<usize>> = BTreeMap::new();
    let mut insertion_order: Vec<usize> = Vec::new();
    for (k, &s) in segments.iter().enumerate() {
        for key in s {
            match at.get_mut(&key) {
                Some(list) => list.push(k),
                None => {
                    insertion_order.push(key);
                    at.insert(key, vec![k]);
                }
            }
        }
    }
    let mut used = vec![0u8; segments.len()];
    let walk = |start: usize, from: usize, used: &mut [u8]| -> Vec<usize> {
        let mut keys = vec![from];
        let mut key = from;
        let mut k = start;
        loop {
            used[k] = 1;
            let s = segments[k];
            key = if s[0] == key { s[1] } else { s[0] };
            keys.push(key);
            let next = at[&key].iter().copied().find(|&x| used[x] == 0);
            match next {
                Some(nx) => k = nx,
                None => break,
            }
        }
        keys
    };

    let mut out = Vec::new();
    for &key in &insertion_order {
        let list = &at[&key];
        if list.len() == 1 && used[list[0]] == 0 {
            out.push(Chain {
                keys: walk(list[0], key, &mut used),
                closed: false,
            });
        }
    }
    for (k, &s) in segments.iter().enumerate() {
        if used[k] == 0 {
            let mut keys = walk(k, s[0], &mut used);
            keys.pop();
            out.push(Chain { keys, closed: true });
        }
    }
    out
}

struct Run {
    uv: Vec<P2>,
    closed: bool,
}

/// Split a polyline at its trim crossings; an entirely interior closed polyline stays closed.
fn trim_runs(uv: &[P2], closed: bool, trim: &TrimIndex) -> Vec<Run> {
    let inside: Vec<bool> = uv.iter().map(|&p| trim.contains(p[0], p[1])).collect();
    if inside.iter().all(|&x| x) {
        return vec![Run {
            uv: uv.to_vec(),
            closed,
        }];
    }
    if !inside.iter().any(|&x| x) {
        return Vec::new();
    }
    let edge = |a: P2, b: P2, a_in: bool| -> P2 {
        let mut lo = 0.0_f64;
        let mut hi = 1.0_f64;
        for _ in 0..BISECT {
            let mid = (lo + hi) * 0.5;
            let p = lerp(a, b, mid);
            if trim.contains(p[0], p[1]) == a_in {
                lo = mid;
            } else {
                hi = mid;
            }
        }
        lerp(a, b, if a_in { lo } else { hi })
    };
    let n = uv.len();
    let start = if closed {
        inside.iter().position(|&x| !x).unwrap_or(0)
    } else {
        0
    };
    let order: Vec<usize> = if closed {
        (0..=n).map(|k| (start + k) % n).collect()
    } else {
        (0..n).collect()
    };
    let mut runs = Vec::new();
    let mut cur: Vec<P2> = Vec::new();
    for k in 0..order.len() {
        let i = order[k];
        let p = uv[i];
        let here = inside[i];
        if k > 0 {
            let prev = order[k - 1];
            let was = inside[prev];
            if was != here {
                let a = uv[prev];
                if was {
                    cur.push(edge(a, p, true));
                } else {
                    cur = vec![edge(p, a, true)];
                }
            }
        }
        if here {
            cur.push(p);
        } else {
            if cur.len() > 1 {
                runs.push(Run {
                    uv: cur,
                    closed: false,
                });
            }
            cur = Vec::new();
        }
    }
    if cur.len() > 1 {
        runs.push(Run {
            uv: cur,
            closed: false,
        });
    }
    runs
}
