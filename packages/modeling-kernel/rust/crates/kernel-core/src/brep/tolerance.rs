//! Tolerance model and validation for exact B-Rep geometry, matching
//! `@forgeax/engine-modeling`'s `src/brep/tolerance.ts`.

use crate::ops::bevel_full::BevelError;

/// Floor of every tolerance: below this f64 geometry carries no information.
pub const TOL_FLOOR: f64 = 1e-9;

#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct ToleranceOptions {
    /// Shape tolerance; default `1e-6 * max(1, diag)`, never below `1e-9`.
    pub tol: Option<f64>,
    /// Largest tolerance an operation may grow to; default `1e-4 * max(1, diag)`.
    pub max_tol: Option<f64>,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ToleranceModel {
    pub tol: f64,
    pub max_tol: f64,
}

#[inline]
fn js_max(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else if a >= b {
        a
    } else {
        b
    }
}

#[inline]
fn fmt_json_f64(v: f64) -> String {
    if v.is_finite() {
        format!("{v}")
    } else {
        "null".to_string()
    }
}

/// Default shape tolerance for a shape of bounding diagonal `diag`.
#[inline]
pub fn default_tolerance(diag: f64) -> f64 {
    let scale = js_max(1.0, diag);
    js_max(TOL_FLOOR, 1e-6 * scale)
}

/// Default maximum tolerance growth ceiling for a shape of bounding diagonal `diag`.
#[inline]
pub fn default_max_tolerance(diag: f64) -> f64 {
    let scale = js_max(1.0, diag);
    1e-4 * scale
}

/// Default `(tol, max_tol)` pair for a shape of bounding diagonal `diag`.
#[inline]
pub fn default_tolerance_model(diag: f64) -> ToleranceModel {
    let scale = js_max(1.0, diag);
    ToleranceModel {
        tol: js_max(TOL_FLOOR, 1e-6 * scale),
        max_tol: 1e-4 * scale,
    }
}

/// Resolves and validates `(tol, max_tol)` against `TOL_FLOOR` and `max_tol >= tol`.
pub fn resolve_tolerance_model(
    diag: f64,
    options: ToleranceOptions,
) -> Result<ToleranceModel, BevelError> {
    let base = default_tolerance_model(diag);
    let tol = options.tol.unwrap_or(base.tol);
    let max_tol = options.max_tol.unwrap_or(base.max_tol);
    if !tol.is_finite() || !max_tol.is_finite() || tol < TOL_FLOOR || max_tol < tol {
        return Err(BevelError {
            code: "model-invalid-argument",
            message: "finite tol >= 1e-9 and maxTol >= tol".to_string(),
            detail_json: format!(
                "{{\"brep\":\"brep-bad-argument\",\"tol\":{},\"maxTol\":{}}}",
                fmt_json_f64(tol),
                fmt_json_f64(max_tol)
            ),
            hint: Some(
                "pass the argument in the form named by expected; check detail.brep for the call"
                    .to_string(),
            ),
        });
    }
    Ok(ToleranceModel { tol, max_tol })
}

/// Resolves and validates a single tolerance value against `diag`, returning the resolved `tol`.
pub fn resolve_tolerance(tol: Option<f64>, diag: f64) -> Result<f64, BevelError> {
    let model = resolve_tolerance_model(
        diag,
        ToleranceOptions {
            tol,
            max_tol: None,
        },
    )?;
    Ok(model.tol)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_scale_with_max_one_diag() {
        assert_eq!(default_tolerance(0.0), 1e-6);
        assert_eq!(default_max_tolerance(0.0), 1e-4);
        assert_eq!(default_tolerance(0.5), 1e-6);
        assert_eq!(default_max_tolerance(0.5), 1e-4);
        assert!((default_tolerance(100.0) - 1e-4).abs() < 1e-18);
        assert!((default_max_tolerance(100.0) - 1e-2).abs() < 1e-16);
        assert!(default_tolerance(f64::NAN).is_nan());
    }

    #[test]
    fn resolve_validates_bounds_and_finiteness() {
        assert_eq!(resolve_tolerance(None, 1.0).unwrap(), 1e-6);
        assert_eq!(resolve_tolerance(Some(1e-9), 1.0).unwrap(), 1e-9);
        assert_eq!(resolve_tolerance(Some(1e-4), 1.0).unwrap(), 1e-4);

        let model = resolve_tolerance_model(
            2.0,
            ToleranceOptions {
                tol: Some(1e-5),
                max_tol: Some(1e-3),
            },
        )
        .unwrap();
        assert_eq!(
            model,
            ToleranceModel {
                tol: 1e-5,
                max_tol: 1e-3
            }
        );

        // Below TOL_FLOOR
        let err = resolve_tolerance(Some(1e-10), 1.0).unwrap_err();
        assert_eq!(err.code, "model-invalid-argument");
        assert_eq!(err.message, "finite tol >= 1e-9 and maxTol >= tol");
        assert!(err.detail_json.contains("\"brep\":\"brep-bad-argument\""));

        // tol > default maxTol
        let err = resolve_tolerance(Some(1e-3), 1.0).unwrap_err();
        assert_eq!(err.code, "model-invalid-argument");

        // NaN / Infinity
        assert!(resolve_tolerance(Some(f64::NAN), 1.0).is_err());
        assert!(resolve_tolerance(Some(f64::INFINITY), 1.0).is_err());
        assert!(resolve_tolerance(None, f64::NAN).is_err());
        assert!(resolve_tolerance(None, f64::INFINITY).is_err());

        // Explicit maxTol < tol
        let err = resolve_tolerance_model(
            1.0,
            ToleranceOptions {
                tol: Some(1e-5),
                max_tol: Some(1e-6),
            },
        )
        .unwrap_err();
        assert_eq!(err.code, "model-invalid-argument");
        assert!(err.detail_json.contains("\"brep\":\"brep-bad-argument\""));
    }
}
