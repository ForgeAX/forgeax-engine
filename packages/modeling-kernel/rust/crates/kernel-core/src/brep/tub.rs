//! Rectangular open-top tub builder (`tub`), matching `@forgeax/engine-modeling`'s
//! `src/brep/tub.ts` verbatim.

use crate::brep::assembler::{LoopEdge, ShapeAssembler};
use crate::brep::tolerance::ToleranceOptions;
use crate::brep::types::{brep_fail, BrepDetailCode, BrepShape, Frame, Surface};
use crate::brep::vec::{cross3, sub3, P3};
use crate::dmath::hypot3;
use crate::ops::bevel_full::BevelError;

/// Options for [`tub`].
#[derive(Debug, Clone, Default, PartialEq)]
pub struct TubOptions {
    /// Outer rectangle as `[xmin, ymin, xmax, ymax]` in the world xy plane.
    pub outer: [f64; 4],
    /// Outer height from `z = 0` to `z = height`; the top is open.
    pub height: f64,
    /// Wall thickness per side: `[xmin, ymin, xmax, ymax]` inward offsets. A zero side is not allowed.
    pub walls: [f64; 4],
    /// Floor thickness measured up from `z = 0`.
    pub floor: f64,
    pub tol: Option<f64>,
    pub max_tol: Option<f64>,
    pub label: Option<String>,
}

fn bad<T>(why: &str) -> Result<T, BevelError> {
    brep_fail(BrepDetailCode::BadArgument, why, None)
}

/// A rectangular open-top tub with an independent thickness on each of its four walls.
///
/// The outer box is the usual solid; the cavity is the outer rectangle inset by each wall and
/// reaches up from the floor to the top. Built from planes only: the outer box (5 faces), the
/// cavity's four inner walls and floor, and the rim as one planar annulus at the top. No boolean.
///
/// Volume is `X Y H - (X - w_l - w_r)(Y - w_b - w_t)(H - f)`.
pub fn tub(options: &TubOptions) -> Result<BrepShape, BevelError> {
    let outer = options.outer;
    let h = options.height;
    let walls = options.walls;
    let f = options.floor;

    if !(h.is_finite() && h > 0.0) {
        return bad("height is a finite number greater than 0");
    }
    if !(f.is_finite() && f > 0.0 && f < h) {
        return bad("floor in (0, height)");
    }
    if !outer.iter().all(|v| v.is_finite()) {
        return bad("outer rectangle is finite");
    }
    let [x0, y0, x1, y1] = outer;
    if !(x1 > x0 && y1 > y0) {
        return bad("outer rectangle with positive extent");
    }
    if !walls.iter().all(|w| w.is_finite() && *w > 0.0) {
        return bad("every wall thickness is a finite number greater than 0");
    }
    let [wl, wb, wr, wt] = walls;
    if !(x1 - x0 > wl + wr && y1 - y0 > wb + wt) {
        return bad("walls leave a cavity");
    }

    let ix0 = x0 + wl;
    let iy0 = y0 + wb;
    let ix1 = x1 - wr;
    let iy1 = y1 - wt;
    let mut asm = ShapeAssembler::create(
        hypot3(x1 - x0, y1 - y0, h),
        ToleranceOptions {
            tol: options.tol,
            max_tol: options.max_tol,
        },
    )?;
    let label = options.label.as_deref().unwrap_or("tub");

    let mut faces: Vec<usize> = Vec::with_capacity(11);
    let mut first_err: Option<BevelError> = None;
    let mut planar = |asm: &mut ShapeAssembler, pts: &[P3], normal: P3, name: String| {
        match asm.planar_face(pts, normal, name) {
            Ok(id) => faces.push(id),
            Err(e) => {
                if first_err.is_none() {
                    first_err = Some(e);
                }
            }
        }
    };

    let z0 = 0.0;
    let z1 = h;
    let outer_corners = |z: f64| -> [P3; 4] {
        [[x0, y0, z], [x1, y0, z], [x1, y1, z], [x0, y1, z]]
    };
    planar(
        &mut asm,
        &outer_corners(z0),
        [0.0, 0.0, -1.0],
        format!("{label}.outer-bottom"),
    );

    let sides: [[P3; 4]; 4] = [
        [[x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1]],
        [[x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [x1, y0, z1]],
        [[x1, y1, z0], [x0, y1, z0], [x0, y1, z1], [x1, y1, z1]],
        [[x0, y1, z0], [x0, y0, z0], [x0, y0, z1], [x0, y1, z1]],
    ];
    let side_names = ["outer-south", "outer-east", "outer-north", "outer-west"];
    for (i, quad) in sides.iter().enumerate() {
        let normal = cross3(sub3(quad[1], quad[0]), [0.0, 0.0, 1.0]);
        planar(&mut asm, quad, normal, format!("{label}.{}", side_names[i]));
    }

    // Cavity walls face into the cavity and the floor faces up.
    let fz = f;
    planar(
        &mut asm,
        &[
            [ix0, iy0, fz],
            [ix1, iy0, fz],
            [ix1, iy1, fz],
            [ix0, iy1, fz],
        ],
        [0.0, 0.0, 1.0],
        format!("{label}.floor"),
    );
    let cavity_sides: [[P3; 4]; 4] = [
        [[ix0, iy0, fz], [ix1, iy0, fz], [ix1, iy0, z1], [ix0, iy0, z1]],
        [[ix1, iy0, fz], [ix1, iy1, fz], [ix1, iy1, z1], [ix1, iy0, z1]],
        [[ix1, iy1, fz], [ix0, iy1, fz], [ix0, iy1, z1], [ix1, iy1, z1]],
        [[ix0, iy1, fz], [ix0, iy0, fz], [ix0, iy0, z1], [ix0, iy1, z1]],
    ];
    for (i, quad) in cavity_sides.iter().enumerate() {
        let normal = cross3([0.0, 0.0, 1.0], sub3(quad[1], quad[0]));
        planar(
            &mut asm,
            quad,
            normal,
            format!("{label}.cavity-{}", side_names[i]),
        );
    }

    // Rim: the top annulus between the outer and cavity rectangles.
    let mut top_outer: Vec<LoopEdge> = Vec::with_capacity(4);
    let mut top_inner: Vec<LoopEdge> = Vec::with_capacity(4);
    let oc = outer_corners(z1);
    let ic: [P3; 4] = [
        [ix0, iy0, z1],
        [ix1, iy0, z1],
        [ix1, iy1, z1],
        [ix0, iy1, z1],
    ];
    for i in 0..4 {
        top_outer.push(asm.line(oc[i], oc[(i + 1) % 4]));
        top_inner.push(asm.line(ic[(i + 3) % 4], ic[i]));
    }
    let rim_surface = asm.surface(Surface::Plane {
        frame: Frame {
            o: [x0, y0, z1],
            x: [1.0, 0.0, 0.0],
            y: [0.0, 1.0, 0.0],
            z: [0.0, 0.0, 1.0],
        },
    });
    let rim_loop = asm.add_loop(rim_surface, &top_outer, true);
    let rim_hole = asm.add_loop(rim_surface, &top_inner, false);
    match (rim_loop, rim_hole) {
        (Ok(rl), Ok(rh)) => {
            faces.push(asm.face(rim_surface, vec![rl, rh], false, format!("{label}.rim"), ""));
        }
        (Err(e), _) | (Ok(_), Err(e)) => {
            if first_err.is_none() {
                first_err = Some(e);
            }
        }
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
    fn asymmetric_tub_matches_exact_volume_and_labels() {
        let shape = tub(&TubOptions {
            outer: [0.0, 0.0, 10.0, 6.0],
            height: 4.0,
            walls: [1.0, 0.5, 2.0, 1.5],
            floor: 0.8,
            ..Default::default()
        })
        .unwrap();
        let report = validate(&shape);
        assert!(report.ok, "issues: {:?}", report.issues);
        assert_eq!(shape.faces.len(), 11);
        assert_eq!(shape.faces[0].label, "tub.outer-bottom");
        assert_eq!(shape.faces[5].label, "tub.floor");
        assert_eq!(shape.faces[6].label, "tub.cavity-outer-south");
        assert_eq!(shape.faces[10].label, "tub.rim");

        let outer_vol = 10.0 * 6.0 * 4.0;
        let cavity_vol = (10.0 - 1.0 - 2.0) * (6.0 - 0.5 - 1.5) * (4.0 - 0.8);
        let m = measure(&shape).unwrap();
        assert!((m.volume - (outer_vol - cavity_vol)).abs() < 1e-10);
    }

    #[test]
    fn tub_rejects_bad_floor_and_collapsing_walls() {
        assert_eq!(
            tub(&TubOptions {
                outer: [0.0, 0.0, 4.0, 4.0],
                height: 2.0,
                walls: [0.5, 0.5, 0.5, 0.5],
                floor: 2.0,
                ..Default::default()
            })
            .unwrap_err()
            .code,
            "model-invalid-argument"
        );
        assert_eq!(
            tub(&TubOptions {
                outer: [0.0, 0.0, 4.0, 4.0],
                height: 2.0,
                walls: [2.0, 0.5, 2.0, 0.5],
                floor: 0.5,
                ..Default::default()
            })
            .unwrap_err()
            .code,
            "model-invalid-argument"
        );
    }
}
