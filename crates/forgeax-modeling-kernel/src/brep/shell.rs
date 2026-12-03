//! Hollow solid-of-revolution builder (`revolve_shell`), matching `@forgeax/engine-modeling`'s
//! `src/brep/shell.ts` verbatim.

use crate::brep::build::{build_revolve, RevolveOptions};
use crate::brep::types::{brep_fail, BrepDetailCode, BrepShape, Frame};
use crate::brep::vec::P2;
use crate::dmath::hypot2;
use crate::ops::bevel_full::BevelError;

/// Options for [`revolve_shell`].
#[derive(Debug, Clone, Default, PartialEq)]
pub struct RevolveShellOptions {
    /// Outer meridian `[radius, z]`: starts on the axis (`radius == 0`), every interior point has
    /// `radius > 0`, and it ends on an open rim (`radius > 0`). Counter-clockwise in `(radius, z)`
    /// when closed by the axis, so the solid lies on the left of each segment.
    pub profile: Vec<P2>,
    /// Wall thickness, measured inward along the normal of every meridian segment.
    pub thickness: f64,
    pub tol: Option<f64>,
    pub max_tol: Option<f64>,
    pub frame: Option<Frame>,
    pub label: Option<String>,
    pub role: Option<String>,
}

fn bad<T>(why: &str) -> Result<T, BevelError> {
    brep_fail(BrepDetailCode::BadArgument, why, None)
}

/// Hollow solid of revolution: the outer meridian minus its mitred inward offset, closed by the rim
/// face.
///
/// Each corner is the intersection of the two offset segments; the first offset segment is cut
/// where it meets the axis. The result is one revolve of the open profile
/// `outer..rim, inner reversed` and therefore inherits revolve's validation.
pub fn revolve_shell(options: &RevolveShellOptions) -> Result<BrepShape, BevelError> {
    let profile = &options.profile;
    let t = options.thickness;
    if !(t.is_finite() && t > 0.0) {
        return bad("a positive finite thickness");
    }
    if profile.len() < 3 || profile.iter().any(|p| !p[0].is_finite() || !p[1].is_finite()) {
        return bad("a meridian of at least 3 finite points");
    }
    let n = profile.len() - 1;
    let p0 = profile[0];
    let pn = profile[n];
    if p0[0] != 0.0 || pn[0] <= 0.0 {
        return bad("a meridian starting on the axis and ending on a rim with radius > 0");
    }
    for &p in &profile[1..n] {
        if p[0] <= 0.0 {
            return bad("interior meridian points with radius > 0");
        }
    }

    let mut dir: Vec<P2> = Vec::with_capacity(n);
    let mut left: Vec<P2> = Vec::with_capacity(n);
    for i in 0..n {
        let a = profile[i];
        let b = profile[i + 1];
        let dx = b[0] - a[0];
        let dy = b[1] - a[1];
        let len = hypot2(dx, dy);
        if !(len > 0.0) {
            return bad("nonzero meridian segments");
        }
        dir.push([dx / len, dy / len]);
        left.push([-dy / len, dx / len]);
    }

    let mut twice_area = pn[0] * p0[1] - p0[0] * pn[1];
    for i in 0..n {
        let a = profile[i];
        let b = profile[i + 1];
        twice_area += a[0] * b[1] - b[0] * a[1];
    }
    if !(twice_area > 0.0) {
        return bad("a meridian counter-clockwise in (radius, z) when closed by the axis");
    }

    // Inner start: the offset of the first segment, cut at radius 0.
    let d0 = dir[0];
    let l0 = left[0];
    let s0 = -(p0[0] + t * l0[0]) / d0[0];
    let inner0: P2 = [0.0, p0[1] + t * l0[1] + s0 * d0[1]];

    let mut corners: Vec<P2> = Vec::with_capacity(n.saturating_sub(1));
    for i in 1..n {
        let p = profile[i];
        let dp = dir[i - 1];
        let dn = dir[i];
        let lp = left[i - 1];
        let ln = left[i];
        let cx = t * (ln[0] - lp[0]);
        let cy = t * (ln[1] - lp[1]);
        let cross = dp[0] * dn[1] - dp[1] * dn[0];
        let s = if cross.abs() > 1e-12 {
            (cx * dn[1] - cy * dn[0]) / cross
        } else {
            0.0
        };
        let corner: P2 = [p[0] + t * lp[0] + s * dp[0], p[1] + t * lp[1] + s * dp[1]];
        if !(corner[0] > 0.0) {
            return bad("a thickness that keeps the wall off the axis");
        }
        corners.push(corner);
    }

    let ln = left[n - 1];
    let rim: P2 = [pn[0] + t * ln[0], pn[1] + t * ln[1]];
    if !(rim[0] > 0.0) {
        return bad("a thickness that keeps the rim off the axis");
    }

    let mut open: Vec<P2> = Vec::with_capacity(profile.len() + corners.len() + 2);
    open.extend_from_slice(profile);
    open.push(rim);
    for &c in corners.iter().rev() {
        open.push(c);
    }
    open.push(inner0);

    build_revolve(&RevolveOptions {
        profile: open,
        tol: options.tol,
        max_tol: options.max_tol,
        frame: options.frame,
        label: Some(
            options
                .label
                .clone()
                .unwrap_or_else(|| "shell".to_string()),
        ),
        role: options.role.clone(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::brep::measure::measure;
    use crate::brep::validate::validate;
    use crate::brep::vec::PI;

    #[test]
    fn cylindrical_cup_shell_has_exact_volume() {
        let r = 3.0;
        let h = 5.0;
        let t = 0.5;
        let shape = revolve_shell(&RevolveShellOptions {
            profile: vec![[0.0, 0.0], [r, 0.0], [r, h]],
            thickness: t,
            ..Default::default()
        })
        .unwrap();
        let report = validate(&shape);
        assert!(report.ok, "issues: {:?}", report.issues);
        assert_eq!(shape.faces[0].label, "shell.s0");

        let outer_vol = PI * r * r * h;
        let inner_vol = PI * (r - t) * (r - t) * (h - t);
        let m = measure(&shape).unwrap();
        assert!((m.volume - (outer_vol - inner_vol)).abs() < 1e-10);
    }

    #[test]
    fn rejects_invalid_thickness_and_overthick_wall() {
        let err = revolve_shell(&RevolveShellOptions {
            profile: vec![[0.0, 0.0], [2.0, 0.0], [2.0, 3.0]],
            thickness: 0.0,
            ..Default::default()
        })
        .unwrap_err();
        assert_eq!(err.code, "model-invalid-argument");

        let err = revolve_shell(&RevolveShellOptions {
            profile: vec![[0.0, 0.0], [2.0, 0.0], [2.0, 3.0]],
            thickness: 2.0,
            ..Default::default()
        })
        .unwrap_err();
        assert_eq!(err.code, "model-invalid-argument");

        // Clockwise meridian rejected
        let err = revolve_shell(&RevolveShellOptions {
            profile: vec![[0.0, 3.0], [2.0, 3.0], [2.0, 0.0]],
            thickness: 0.2,
            ..Default::default()
        })
        .unwrap_err();
        assert_eq!(err.code, "model-invalid-argument");
    }
}
