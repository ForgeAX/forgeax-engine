//! Drafted convex prism builder (`drafted_prism`), matching `@forgeax/engine-modeling`'s
//! `src/brep/draft.ts` verbatim.

use crate::brep::assembler::ShapeAssembler;
use crate::brep::profile::twice_signed_area_2d;
use crate::brep::tolerance::ToleranceOptions;
use crate::brep::types::{brep_fail, BrepDetailCode, BrepShape};
use crate::brep::vec::{cross3, sub3, unit3, HALF_PI, P2, P3};
use crate::dmath::{cos, hypot2, hypot3, sin};
use crate::ops::bevel_full::BevelError;

/// Options for [`drafted_prism`].
#[derive(Debug, Clone, Default, PartialEq)]
pub struct DraftedPrismOptions {
    /// Convex outline in the world xy plane, either winding, without collinear vertices.
    pub profile: Vec<P2>,
    /// Extent along `+z` from the bottom face at `z = 0`.
    pub height: f64,
    /// Draft angle from the z axis in radians, `0 <= angle < pi/2`. Sides lean inward as they rise.
    pub angle: f64,
    pub tol: Option<f64>,
    pub max_tol: Option<f64>,
    pub label: Option<String>,
}

fn bad<T>(why: &str, extra_detail_json: Option<&str>) -> Result<T, BevelError> {
    brep_fail(BrepDetailCode::BadArgument, why, extra_detail_json)
}

/// A convex prism whose side faces are tilted inward by a draft angle.
///
/// The bottom face is the profile at `z = 0`; the top face is the profile mitred inward by
/// `height * tan(angle)`, so each side is a plane through its bottom edge and its inward-shifted
/// top edge. Angle `0` is a plain prism. Built from planes directly, with no boolean or loft.
pub fn drafted_prism(options: &DraftedPrismOptions) -> Result<BrepShape, BevelError> {
    let profile = &options.profile;
    let height = options.height;
    let angle = options.angle;

    if !(height.is_finite() && height > 0.0) {
        return bad("height is a finite number greater than 0", None);
    }
    if !(angle.is_finite() && angle >= 0.0 && angle < HALF_PI) {
        return bad("angle is a finite number in [0, pi/2)", None);
    }
    if profile.len() < 3 {
        return bad("profile of at least 3 points", None);
    }
    if !profile.iter().all(|p| p[0].is_finite() && p[1].is_finite()) {
        return bad("profile points are finite", None);
    }
    let twice_area = twice_signed_area_2d(profile);
    if twice_area == 0.0 {
        return bad("profile with non-zero area", None);
    }
    let mut ccw: Vec<P2> = profile.clone();
    if twice_area < 0.0 {
        ccw.reverse();
    }
    let n = ccw.len();
    let edge = |i: usize| -> P2 {
        let p = ccw[i];
        let q = ccw[(i + 1) % n];
        [q[0] - p[0], q[1] - p[1]]
    };

    let mut inward: Vec<P2> = Vec::with_capacity(n);
    for i in 0..n {
        let e = edge(i);
        let len = hypot2(e[0], e[1]);
        inward.push([-e[1] / len, e[0] / len]);
    }
    for i in 0..n {
        let a = edge(i);
        let b = edge((i + 1) % n);
        if a[0] * b[1] - a[1] * b[0] <= 0.0 {
            return bad(
                "profile convex without collinear vertices",
                Some("\"reason\":\"profile-not-convex\""),
            );
        }
    }

    let d = (height * sin(angle)) / cos(angle);
    let mut top: Vec<P2> = Vec::with_capacity(n);
    for (i, &p) in ccw.iter().enumerate() {
        let a = inward[(i + n - 1) % n];
        let b = inward[i];
        let k = 1.0 + a[0] * b[0] + a[1] * b[1];
        top.push([
            p[0] + (d * (a[0] + b[0])) / k,
            p[1] + (d * (a[1] + b[1])) / k,
        ]);
    }
    for i in 0..n {
        let e = edge(i);
        let t = top[i];
        let u = top[(i + 1) % n];
        if (u[0] - t[0]) * e[0] + (u[1] - t[1]) * e[1] <= 0.0 {
            return bad(
                "draft collapses the top outline",
                Some("\"reason\":\"draft-collapses\""),
            );
        }
    }

    let mut lo = ccw[0];
    let mut hi = lo;
    for &p in &ccw {
        lo = [lo[0].min(p[0]), lo[1].min(p[1])];
        hi = [hi[0].max(p[0]), hi[1].max(p[1])];
    }
    let ex = hi[0] - lo[0];
    let ey = hi[1] - lo[1];
    let diag = hypot3(ex, ey, height);
    let mut asm = ShapeAssembler::create(
        diag,
        ToleranceOptions {
            tol: options.tol,
            max_tol: options.max_tol,
        },
    )?;
    let label = options.label.as_deref().unwrap_or("drafted-prism");

    let at = |p: P2, z: f64| -> P3 { [p[0], p[1], z] };
    let mut faces: Vec<usize> = Vec::with_capacity(n + 2);
    let mut first_err: Option<BevelError> = None;
    let mut record = |r: Result<usize, BevelError>| match r {
        Ok(id) => faces.push(id),
        Err(e) => {
            if first_err.is_none() {
                first_err = Some(e);
            }
        }
    };

    let bottom_pts: Vec<P3> = ccw.iter().map(|&p| at(p, 0.0)).collect();
    record(asm.planar_face(&bottom_pts, [0.0, 0.0, -1.0], format!("{label}.bottom")));
    let top_pts: Vec<P3> = top.iter().map(|&p| at(p, height)).collect();
    record(asm.planar_face(&top_pts, [0.0, 0.0, 1.0], format!("{label}.top")));

    for i in 0..n {
        let j = (i + 1) % n;
        let p = at(ccw[i], 0.0);
        let q = at(ccw[j], 0.0);
        let t = at(top[i], height);
        let u = at(top[j], height);
        let dir = unit3(sub3(q, p));
        let up = sub3(t, p);
        let outward: P3 = [-inward[i][0], -inward[i][1], 0.0];
        let mut normal = cross3(dir, up);
        if normal[0] * outward[0] + normal[1] * outward[1] < 0.0 {
            normal = [-normal[0], -normal[1], -normal[2]];
        }
        record(asm.planar_face(&[p, q, u, t], normal, format!("{label}.side{i}")));
    }
    if let Some(err) = first_err {
        return Err(err);
    }
    asm.shell(faces);
    asm.finish()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::brep::measure::measure;
    use crate::brep::validate::validate;

    #[test]
    fn drafted_square_frustum_matches_exact_volume_and_area() {
        let a = 4.0;
        let h = 3.0;
        let angle = 0.25;
        let shape = drafted_prism(&DraftedPrismOptions {
            profile: vec![[0.0, 0.0], [a, 0.0], [a, a], [0.0, a]],
            height: h,
            angle,
            ..Default::default()
        })
        .unwrap();
        let report = validate(&shape);
        assert!(report.ok, "issues: {:?}", report.issues);
        assert_eq!(shape.faces.len(), 6);
        assert_eq!(shape.faces[0].label, "drafted-prism.bottom");
        assert_eq!(shape.faces[1].label, "drafted-prism.top");
        assert_eq!(shape.faces[2].label, "drafted-prism.side0");

        let d = (h * sin(angle)) / cos(angle);
        let b = a - 2.0 * d;
        let expected_vol = (h / 3.0) * (a * a + a * b + b * b);
        let slant = h / cos(angle);
        let expected_area = a * a + b * b + 2.0 * (a + b) * slant;
        let m = measure(&shape).unwrap();
        assert!((m.volume - expected_vol).abs() < 1e-10);
        assert!((m.area - expected_area).abs() < 1e-10);
    }

    #[test]
    fn zero_draft_and_clockwise_winding_produce_valid_prism() {
        let shape = drafted_prism(&DraftedPrismOptions {
            profile: vec![[0.0, 0.0], [0.0, 2.0], [3.0, 2.0], [3.0, 0.0]],
            height: 5.0,
            angle: 0.0,
            label: Some("block".into()),
            ..Default::default()
        })
        .unwrap();
        assert!(validate(&shape).ok);
        let m = measure(&shape).unwrap();
        assert!((m.volume - 30.0).abs() < 1e-11);
        assert!((m.area - 62.0).abs() < 1e-11);
        assert_eq!(shape.faces[0].label, "block.bottom");
    }

    #[test]
    fn rejects_non_convex_and_collapsed_top() {
        // Concave L-shape
        let err = drafted_prism(&DraftedPrismOptions {
            profile: vec![
                [0.0, 0.0],
                [2.0, 0.0],
                [2.0, 1.0],
                [1.0, 1.0],
                [1.0, 2.0],
                [0.0, 2.0],
            ],
            height: 1.0,
            angle: 0.1,
            ..Default::default()
        })
        .unwrap_err();
        assert_eq!(err.code, "model-invalid-argument");
        assert!(err.detail_json.contains("\"reason\":\"profile-not-convex\""));

        // Draft collapses top outline
        let err = drafted_prism(&DraftedPrismOptions {
            profile: vec![[0.0, 0.0], [2.0, 0.0], [2.0, 2.0], [0.0, 2.0]],
            height: 2.0,
            angle: 1.0,
            ..Default::default()
        })
        .unwrap_err();
        assert_eq!(err.code, "model-invalid-argument");
        assert!(err.detail_json.contains("\"reason\":\"draft-collapses\""));

        // Invalid angle
        let err = drafted_prism(&DraftedPrismOptions {
            profile: vec![[0.0, 0.0], [2.0, 0.0], [0.0, 2.0]],
            height: 1.0,
            angle: HALF_PI,
            ..Default::default()
        })
        .unwrap_err();
        assert_eq!(err.code, "model-invalid-argument");
    }
}
