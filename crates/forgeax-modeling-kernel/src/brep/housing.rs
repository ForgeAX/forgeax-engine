//! Exact housing builder: rectangular base box with one cylindrical boss unioned on and one
//! coaxial through-bore subtracted, matching `@forgeax/engine-modeling`'s `src/brep/housing.ts`
//! verbatim.

use crate::brep::boolean::{boolean_solids, BooleanOp};
use crate::brep::build::{build_box, build_cylinder, BoxOptions, CylinderOptions};
use crate::brep::transform::{transform_shape, Placement, IDENTITY_PLACEMENT};
use crate::brep::types::{brep_fail, BrepDetailCode, BrepShape};
use crate::brep::vec::P3;
use crate::ops::bevel_full::BevelError;

/// Parameters for [`housing`].
#[derive(Debug, Clone, Default, PartialEq)]
pub struct HousingOptions {
    /// Base box size `[x, y, z]`, centred on the origin.
    pub size: P3,
    /// Boss on the top and bottom of the base at this x position, centred on `y = 0`.
    pub boss_x: f64,
    pub boss_radius: f64,
    /// Total boss height; the boss is raised to `z = H/2` and must extend past both faces.
    pub boss_height: f64,
    /// Through-bore at the same x position as the boss.
    pub bore_radius: f64,
    pub label: Option<String>,
}

/// A rectangular base with one cylindrical boss unioned on and one through-bore cut through it,
/// built from E1c booleans with a placed cylinder. The housing is an exact composition: the union
/// adds the boss volume outside the base, the difference removes the bore's column through the
/// base and the boss.
pub fn housing(options: &HousingOptions) -> Result<BrepShape, BevelError> {
    let bad = |why: &str| brep_fail(BrepDetailCode::BadArgument, why, None);
    let size = options.size;
    let boss_x = options.boss_x;
    let boss_radius = options.boss_radius;
    let boss_height = options.boss_height;
    let bore_radius = options.bore_radius;

    if !size.iter().all(|s| s.is_finite() && *s > 0.0) {
        return bad("size is positive");
    }
    if !(boss_radius.is_finite() && boss_radius > 0.0) {
        return bad("bossRadius is positive");
    }
    if !(bore_radius.is_finite() && bore_radius > 0.0 && bore_radius < boss_radius) {
        return bad("boreRadius is positive and less than bossRadius");
    }
    if !(boss_height.is_finite() && boss_height > size[2]) {
        return bad("bossHeight extends past both faces of the base");
    }
    if !(boss_x.is_finite()
        && boss_x.abs() + boss_radius < size[0] / 2.0
        && boss_radius < size[1] / 2.0)
    {
        return bad("boss footprint inside the base");
    }

    let base = build_box(&BoxOptions {
        size,
        ..Default::default()
    })?;
    let boss = build_cylinder(&CylinderOptions {
        radius: boss_radius,
        height: boss_height,
        ..Default::default()
    })?;
    let bore = build_cylinder(&CylinderOptions {
        radius: bore_radius,
        height: boss_height + 1.0,
        ..Default::default()
    })?;

    // The base is centred on the origin, but the boss and bore are raised to z = H / 2. A boss
    // centred on the base mid-plane is rejected by the union (measured: model-precondition), while
    // the raised boss still spans past both faces, so the outside volume is still Hb - H.
    let lift = size[2] / 2.0;
    let placement = Placement {
        rot: IDENTITY_PLACEMENT.rot,
        t: [boss_x, 0.0, lift],
    };
    let boss_placed = transform_shape(&boss, &placement)?;
    let bored = transform_shape(&bore, &placement)?;

    let united = boolean_solids(&base, &boss_placed, BooleanOp::Union)?;
    boolean_solids(&united, &bored, BooleanOp::Difference)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::brep::measure::measure;
    use crate::brep::tessellate::{tessellate, TessellateOptions};
    use crate::brep::validate::validate;
    use crate::brep::vec::PI;

    fn closed_form(x: f64, y: f64, h: f64, rb: f64, hb: f64, rh: f64) -> f64 {
        x * y * h + PI * rb * rb * (hb - h) - PI * rh * rh * hb
    }

    #[test]
    fn housing_validates_matches_closed_form_volume_and_tessellates_watertight() {
        let cases = [
            ([4.0, 2.0, 1.0], 1.0, 0.3, 3.0, 0.2),
            ([3.0, 2.0, 1.2], 0.8, 0.35, 3.2, 0.15),
        ];
        for (size, boss_x, rb, hb, rh) in cases {
            let shape = housing(&HousingOptions {
                size,
                boss_x,
                boss_radius: rb,
                boss_height: hb,
                bore_radius: rh,
                label: None,
            })
            .unwrap();
            assert!(validate(&shape).ok);
            let vol = measure(&shape).unwrap().volume;
            let want = closed_form(size[0], size[1], size[2], rb, hb, rh);
            assert!(
                (vol - want).abs() < 1e-9,
                "vol={vol}, want={want}, diff={}",
                (vol - want).abs()
            );
            let mesh = tessellate(&shape, TessellateOptions::default()).unwrap();
            let boundary_edges = mesh
                .edges()
                .into_iter()
                .filter(|&e| mesh.is_boundary_edge(e))
                .count();
            assert_eq!(boundary_edges, 0);
        }
    }

    #[test]
    fn housing_rejects_invalid_arguments() {
        // Bore not smaller than boss
        let e1 = housing(&HousingOptions {
            size: [4.0, 2.0, 1.0],
            boss_x: 1.0,
            boss_radius: 0.3,
            boss_height: 3.0,
            bore_radius: 0.3,
            label: None,
        })
        .unwrap_err();
        assert_eq!(e1.code, "model-invalid-argument");
        assert!(e1.detail_json.contains("\"brep\":\"brep-bad-argument\""));

        // Boss does not extend past both faces
        let e2 = housing(&HousingOptions {
            size: [4.0, 2.0, 1.0],
            boss_x: 1.0,
            boss_radius: 0.3,
            boss_height: 0.8,
            bore_radius: 0.2,
            label: None,
        })
        .unwrap_err();
        assert_eq!(e2.code, "model-invalid-argument");

        // Boss footprint outside base
        let e3 = housing(&HousingOptions {
            size: [4.0, 2.0, 1.0],
            boss_x: 1.9,
            boss_radius: 0.3,
            boss_height: 3.0,
            bore_radius: 0.2,
            label: None,
        })
        .unwrap_err();
        assert_eq!(e3.code, "model-invalid-argument");

        // Non-positive size
        let e4 = housing(&HousingOptions {
            size: [4.0, 0.0, 1.0],
            boss_x: 0.0,
            boss_radius: 0.3,
            boss_height: 3.0,
            bore_radius: 0.2,
            label: None,
        })
        .unwrap_err();
        assert_eq!(e4.code, "model-invalid-argument");
    }
}
