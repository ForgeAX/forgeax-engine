//! Data-only fit of a B-Rep shape by simple collider primitives (box, sphere, capsule, convex
//! hull), matching `@forgeax/engine-modeling`'s `src/brep/collider-fit.ts` verbatim.
//!
//! Nothing here creates a physics collider; consumers decide whether a candidate is usable.
//! Volumes are exact ([`measure`]); deviations are measured over tessellated surface samples, so
//! they carry the tessellation error of `angle`.

use std::collections::BTreeSet;

use crate::brep::measure::measure;
use crate::brep::tessellate::{tessellate_sampled, TessellateOptions};
use crate::brep::types::{brep_fail, BrepDetailCode, BrepShape};
use crate::brep::vec::{bounds_of, cross3, dot3, len3, neg3, sub3, P3, PI};
use crate::mesh::EditMesh;
use crate::ops::bevel_full::BevelError;

const FOUR_THIRDS_PI: f64 = (4.0 / 3.0) * PI;

/// Barycentric grid points over every mesh triangle, vertices included.
const TRIANGLE_DIVISIONS: usize = 4;

/// Controls for [`collider_fit`].
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct ColliderFitOptions {
    /// Tessellation angle in radians; default `pi / 64` (the normals-contract step).
    pub angle: Option<f64>,
    pub chord: Option<f64>,
}

/// One fitted collider primitive candidate.
///
/// `max_deviation` is measured over the tessellated surface samples only. It is a sampled
/// diagnostic, not a Hausdorff bound: surface between samples is not measured, and it never
/// bounds the distance from the shape to the primitive. A box reports the largest distance from a
/// sample to its nearest box face, one-sided because the samples lie inside the box they define.
/// A sphere or capsule reports the largest absolute radial error.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum ColliderCandidate {
    Box {
        center: P3,
        half: P3,
        volume_ratio: f64,
        max_deviation: f64,
    },
    Sphere {
        center: P3,
        radius: f64,
        volume_ratio: f64,
        max_deviation: f64,
    },
    Capsule {
        center: P3,
        axis: usize,
        radius: f64,
        half_length: f64,
        volume_ratio: f64,
        max_deviation: f64,
    },
    /// Hull of the surface samples. Deviation is not reported: every sample is a hull generator.
    ConvexHull {
        faces: usize,
        volume_ratio: f64,
    },
}

impl ColliderCandidate {
    /// Wire kind string matching `@forgeax/engine-modeling`'s `ColliderCandidate.kind`.
    pub const fn kind_str(&self) -> &'static str {
        match self {
            Self::Box { .. } => "box",
            Self::Sphere { .. } => "sphere",
            Self::Capsule { .. } => "capsule",
            Self::ConvexHull { .. } => "convex-hull",
        }
    }

    pub const fn volume_ratio(&self) -> f64 {
        match *self {
            Self::Box { volume_ratio, .. }
            | Self::Sphere { volume_ratio, .. }
            | Self::Capsule { volume_ratio, .. }
            | Self::ConvexHull { volume_ratio, .. } => volume_ratio,
        }
    }

    pub const fn max_deviation(&self) -> Option<f64> {
        match *self {
            Self::Box { max_deviation, .. }
            | Self::Sphere { max_deviation, .. }
            | Self::Capsule { max_deviation, .. } => Some(max_deviation),
            Self::ConvexHull { .. } => None,
        }
    }
}

/// Output of [`collider_fit`].
#[derive(Debug, Clone, PartialEq)]
pub struct ColliderFitReport {
    pub shape_volume: f64,
    pub sample_count: usize,
    pub candidates: Vec<ColliderCandidate>,
}

/// Compute box, sphere, capsule, and convex-hull collider fit candidates for `shape`.
pub fn collider_fit(
    shape: &BrepShape,
    options: ColliderFitOptions,
) -> Result<ColliderFitReport, BevelError> {
    let m = measure(shape)?;
    let shape_volume = m.volume;
    if !(shape_volume > 0.0) {
        return brep_fail(
            BrepDetailCode::BadArgument,
            "a solid with positive volume",
            None,
        );
    }
    let sampled = tessellate_sampled(
        shape,
        TessellateOptions {
            angle: Some(options.angle.unwrap_or(PI / 64.0)),
            chord: options.chord,
            ..TessellateOptions::default()
        },
    )?;
    let mesh = &sampled.mesh;
    let vertices: Vec<P3> = mesh.vertices().into_iter().map(|v| mesh.position(v)).collect();
    // The hull of the vertices contains every triangle, so vertices alone define it.
    let hull = hull_of(&vertices)?;
    // Straight triangle interiors carry no vertices; deviation must see them.
    let samples = surface_samples(mesh);
    let bounds = bounds_of(&samples);
    let candidates = vec![
        fit_box(&samples, bounds.lo, bounds.hi, shape_volume),
        fit_sphere(&samples, bounds.lo, bounds.hi, shape_volume),
        fit_capsule(&samples, bounds.lo, bounds.hi, shape_volume),
        ColliderCandidate::ConvexHull {
            faces: hull.faces,
            volume_ratio: hull.volume / shape_volume,
        },
    ];
    Ok(ColliderFitReport {
        shape_volume,
        sample_count: samples.len(),
        candidates,
    })
}

fn surface_samples(mesh: &EditMesh) -> Vec<P3> {
    let mut out = Vec::new();
    let n = TRIANGLE_DIVISIONS;
    let nf = n as f64;
    for f in mesh.faces() {
        let lp = mesh.face_vertices(f);
        let Some(&v0) = lp.first() else {
            continue;
        };
        for k in 1..lp.len().saturating_sub(1) {
            let a = mesh.position(v0);
            let b = mesh.position(lp[k]);
            let c = mesh.position(lp[k + 1]);
            for i in 0..=n {
                for j in 0..=(n - i) {
                    let s = (i as f64) / nf;
                    let t = (j as f64) / nf;
                    let w = 1.0 - s - t;
                    out.push([
                        w * a[0] + s * b[0] + t * c[0],
                        w * a[1] + s * b[1] + t * c[1],
                        w * a[2] + s * b[2] + t * c[2],
                    ]);
                }
            }
        }
    }
    out
}

fn fit_box(pts: &[P3], lo: P3, hi: P3, shape_volume: f64) -> ColliderCandidate {
    let center: P3 = [
        (lo[0] + hi[0]) / 2.0,
        (lo[1] + hi[1]) / 2.0,
        (lo[2] + hi[2]) / 2.0,
    ];
    let half: P3 = [
        (hi[0] - lo[0]) / 2.0,
        (hi[1] - lo[1]) / 2.0,
        (hi[2] - lo[2]) / 2.0,
    ];
    // Samples lie inside the box they define, so the nearest-face gap is the distance to its surface.
    let mut max_deviation = 0.0_f64;
    for &p in pts {
        let gap = (half[0] - (p[0] - center[0]).abs())
            .min(half[1] - (p[1] - center[1]).abs())
            .min(half[2] - (p[2] - center[2]).abs());
        if gap > max_deviation {
            max_deviation = gap;
        }
    }
    let volume = 8.0 * half[0] * half[1] * half[2];
    ColliderCandidate::Box {
        center,
        half,
        volume_ratio: volume / shape_volume,
        max_deviation,
    }
}

fn fit_sphere(pts: &[P3], lo: P3, hi: P3, shape_volume: f64) -> ColliderCandidate {
    let center: P3 = [
        (lo[0] + hi[0]) / 2.0,
        (lo[1] + hi[1]) / 2.0,
        (lo[2] + hi[2]) / 2.0,
    ];
    let mut radius = 0.0_f64;
    for &p in pts {
        radius = radius.max(len3(sub3(p, center)));
    }
    let mut max_deviation = 0.0_f64;
    for &p in pts {
        let dev = (len3(sub3(p, center)) - radius).abs();
        if dev > max_deviation {
            max_deviation = dev;
        }
    }
    let volume = FOUR_THIRDS_PI * radius * radius * radius;
    ColliderCandidate::Sphere {
        center,
        radius,
        volume_ratio: volume / shape_volume,
        max_deviation,
    }
}

fn longest_axis(lo: P3, hi: P3) -> usize {
    let ex = hi[0] - lo[0];
    let ey = hi[1] - lo[1];
    let ez = hi[2] - lo[2];
    if ex >= ey && ex >= ez {
        0
    } else if ey >= ez {
        1
    } else {
        2
    }
}

fn fit_capsule(pts: &[P3], lo: P3, hi: P3, shape_volume: f64) -> ColliderCandidate {
    let center: P3 = [
        (lo[0] + hi[0]) / 2.0,
        (lo[1] + hi[1]) / 2.0,
        (lo[2] + hi[2]) / 2.0,
    ];
    let axis = longest_axis(lo, hi);
    // Decompose each sample into axial and radial parts about the centre.
    let mut axial = Vec::with_capacity(pts.len());
    let mut radial = Vec::with_capacity(pts.len());
    let mut radius = 0.0_f64;
    let mut half_axial = 0.0_f64;
    for &p in pts {
        let q = sub3(p, center);
        let a = q[axis];
        let lq = len3(q);
        let perp = (lq * lq - a * a).max(0.0).sqrt();
        axial.push(a);
        radial.push(perp);
        if perp > radius {
            radius = perp;
        }
        if a.abs() > half_axial {
            half_axial = a.abs();
        }
    }
    let half_length = (half_axial - radius).max(0.0);
    let mut max_deviation = 0.0_f64;
    for i in 0..axial.len() {
        let a = axial[i];
        let perp = radial[i];
        let clamped = a.clamp(-half_length, half_length);
        let beyond = a - clamped;
        let dist = (perp * perp + beyond * beyond).sqrt();
        let dev = (dist - radius).abs();
        if dev > max_deviation {
            max_deviation = dev;
        }
    }
    let volume =
        PI * radius * radius * 2.0 * half_length + FOUR_THIRDS_PI * radius * radius * radius;
    ColliderCandidate::Capsule {
        center,
        axis,
        radius,
        half_length,
        volume_ratio: volume / shape_volume,
        max_deviation,
    }
}

#[derive(Debug, Clone, Copy)]
struct HullFace {
    a: usize,
    b: usize,
    c: usize,
    n: P3,
}

struct HullStats {
    volume: f64,
    faces: usize,
}

fn face_of(pts: &[P3], a: usize, b: usize, c: usize) -> Option<HullFace> {
    let pa = *pts.get(a)?;
    let pb = *pts.get(b)?;
    let pc = *pts.get(c)?;
    let n = cross3(sub3(pb, pa), sub3(pc, pa));
    let l = len3(n);
    if !(l > 0.0) {
        return None;
    }
    Some(HullFace {
        a,
        b,
        c,
        n: [n[0] / l, n[1] / l, n[2] / l],
    })
}

#[inline]
fn signed_distance(f: &HullFace, pts: &[P3], p: P3) -> f64 {
    let pa = pts[f.a];
    let d = sub3(p, pa);
    f.n[0] * d[0] + f.n[1] * d[1] + f.n[2] * d[2]
}

fn index_of_extreme<F: Fn(P3) -> f64>(pts: &[P3], score: F) -> usize {
    let mut best = 0usize;
    let mut best_score = f64::NEG_INFINITY;
    for (i, &p) in pts.iter().enumerate() {
        let s = score(p);
        if s > best_score {
            best_score = s;
            best = i;
        }
    }
    best
}

/// Incremental 3D convex hull; returns its volume measured from an interior point and face count.
fn hull_of(pts: &[P3]) -> Result<HullStats, BevelError> {
    let degenerate = || -> Result<HullStats, BevelError> {
        brep_fail(
            BrepDetailCode::BadArgument,
            "surface samples spanning a non-degenerate hull",
            None,
        )
    };
    if pts.len() < 4 {
        return degenerate();
    }
    let bounds = bounds_of(pts);
    let scale = (bounds.hi[0] - bounds.lo[0])
        .max(bounds.hi[1] - bounds.lo[1])
        .max(bounds.hi[2] - bounds.lo[2]);
    if !(scale > 0.0) {
        return degenerate();
    }
    let eps = scale * 1e-12;

    let i0 = index_of_extreme(pts, |p| -p[0]);
    let p0 = pts[i0];
    let i1 = index_of_extreme(pts, |p| len3(sub3(p, p0)));
    let p1 = pts[i1];
    if len3(sub3(p1, p0)) <= eps {
        return degenerate();
    }
    let dir = sub3(p1, p0);
    let i2 = index_of_extreme(pts, |p| len3(cross3(sub3(p, p0), dir)));
    let p2 = pts[i2];
    if len3(cross3(sub3(p2, p0), dir)) <= eps {
        return degenerate();
    }
    let n012 = cross3(dir, sub3(p2, p0));
    let i3 = index_of_extreme(pts, |p| dot3(n012, sub3(p, p0)).abs());
    let p3 = pts[i3];
    if dot3(n012, sub3(p3, p0)).abs() <= eps {
        return degenerate();
    }

    let seed = [i0, i1, i2, i3];
    let interior: P3 = [
        (p0[0] + p1[0] + p2[0] + p3[0]) / 4.0,
        (p0[1] + p1[1] + p2[1] + p3[1]) / 4.0,
        (p0[2] + p1[2] + p2[2] + p3[2]) / 4.0,
    ];
    let mut faces: Vec<HullFace> = Vec::new();
    for [a, b, c] in [
        [seed[0], seed[1], seed[2]],
        [seed[0], seed[1], seed[3]],
        [seed[0], seed[2], seed[3]],
        [seed[1], seed[2], seed[3]],
    ] {
        let Some(f) = face_of(pts, a, b, c) else {
            return degenerate();
        };
        // Each seed face must point away from the interior point; flip its winding otherwise.
        if signed_distance(&f, pts, interior) > 0.0 {
            faces.push(HullFace {
                a,
                b: c,
                c: b,
                n: neg3(f.n),
            });
        } else {
            faces.push(f);
        }
    }

    for (k, &p) in pts.iter().enumerate() {
        if seed.contains(&k) {
            continue;
        }
        let mut visible: Vec<HullFace> = Vec::new();
        let mut kept: Vec<HullFace> = Vec::with_capacity(faces.len());
        for f in &faces {
            if signed_distance(f, pts, p) > eps {
                visible.push(*f);
            } else {
                kept.push(*f);
            }
        }
        if visible.is_empty() {
            continue;
        }
        let mut directed: BTreeSet<(usize, usize)> = BTreeSet::new();
        for f in &visible {
            directed.insert((f.a, f.b));
            directed.insert((f.b, f.c));
            directed.insert((f.c, f.a));
        }
        faces = kept;
        for f in &visible {
            for (u, v) in [(f.a, f.b), (f.b, f.c), (f.c, f.a)] {
                if directed.contains(&(v, u)) {
                    continue;
                }
                if let Some(nf) = face_of(pts, u, v, k) {
                    faces.push(nf);
                }
            }
        }
    }

    let mut volume = 0.0;
    for f in &faces {
        let pa = sub3(pts[f.a], interior);
        let pb = sub3(pts[f.b], interior);
        let pc = sub3(pts[f.c], interior);
        volume += dot3(pa, cross3(pb, pc)) / 6.0;
    }
    Ok(HullStats {
        volume,
        faces: faces.len(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::brep::build::{
        build_box, build_cylinder, build_sphere, build_torus, BoxOptions, CylinderOptions,
        SphereOptions, TorusOptions,
    };

    fn find_candidate<'a>(
        report: &'a ColliderFitReport,
        kind: &str,
    ) -> &'a ColliderCandidate {
        report
            .candidates
            .iter()
            .find(|c| c.kind_str() == kind)
            .unwrap_or_else(|| panic!("missing candidate {kind}"))
    }

    #[test]
    fn box_fits_box_and_hull_candidates_exactly() {
        let shape = build_box(&BoxOptions {
            size: [2.0, 3.0, 4.0],
            ..Default::default()
        })
        .unwrap();
        let report = collider_fit(&shape, ColliderFitOptions::default()).unwrap();
        assert_eq!(report.candidates.len(), 4);
        assert!((report.shape_volume - 24.0).abs() < 1e-9);

        let b = find_candidate(&report, "box");
        assert!((b.volume_ratio() - 1.0).abs() < 1e-9);
        assert!(b.max_deviation().unwrap() < 1e-9);

        let hull = find_candidate(&report, "convex-hull");
        assert!((hull.volume_ratio() - 1.0).abs() < 1e-9);
        assert!(hull.max_deviation().is_none());
    }

    #[test]
    fn sphere_fits_sphere_tighter_than_box() {
        let shape = build_sphere(&SphereOptions {
            radius: 1.0,
            ..Default::default()
        })
        .unwrap();
        let report = collider_fit(&shape, ColliderFitOptions::default()).unwrap();

        let s = find_candidate(&report, "sphere");
        assert!(s.volume_ratio() > 0.95 && s.volume_ratio() < 1.05);
        assert!(s.max_deviation().unwrap() < 0.05);

        let b = find_candidate(&report, "box");
        assert!(b.volume_ratio() > 1.2);

        // Tightest primitive by volume_ratio among box/sphere/capsule is sphere (or capsule with half_length=0)
        assert!(s.volume_ratio() < b.volume_ratio());
    }

    #[test]
    fn cylinder_capsule_hull_and_interior_sample_deviation() {
        let shape = build_cylinder(&CylinderOptions {
            radius: 1.0,
            height: 2.0,
            ..Default::default()
        })
        .unwrap();
        let report = collider_fit(&shape, ColliderFitOptions::default()).unwrap();

        let hull = find_candidate(&report, "convex-hull");
        assert!(hull.volume_ratio() <= 1.0 + 1e-9);
        assert!(hull.volume_ratio() > 0.9);

        // Straight side walls carry no mesh vertices; barycentric samples detect radial deviation.
        let s = find_candidate(&report, "sphere");
        assert!(s.max_deviation().unwrap() > 0.3);

        // Tall cylinder along Z: capsule axis is 2 (Z) and tighter than sphere
        let tall = build_cylinder(&CylinderOptions {
            radius: 0.5,
            height: 6.0,
            ..Default::default()
        })
        .unwrap();
        let tall_report = collider_fit(&tall, ColliderFitOptions::default()).unwrap();
        let cap = find_candidate(&tall_report, "capsule");
        let sph = find_candidate(&tall_report, "sphere");
        let ColliderCandidate::Capsule {
            axis,
            radius,
            half_length,
            ..
        } = *cap
        else {
            panic!("expected capsule");
        };
        assert_eq!(axis, 2);
        assert!((radius - 0.5).abs() < 1e-6);
        assert!((half_length - 2.5).abs() < 1e-6);
        assert!(cap.volume_ratio() < sph.volume_ratio());
    }

    #[test]
    fn torus_concavity_shows_as_hull_volume_ratio_above_one() {
        let shape = build_torus(&TorusOptions {
            major: 2.0,
            minor: 0.5,
            ..Default::default()
        })
        .unwrap();
        let report = collider_fit(&shape, ColliderFitOptions::default()).unwrap();
        let hull = find_candidate(&report, "convex-hull");
        assert!(hull.volume_ratio() > 1.5);
    }
}
