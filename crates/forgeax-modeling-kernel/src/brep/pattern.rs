//! Pattern tools: copies of one tool solid placed by proper rigid motions (`linear_pattern`,
//! `circular_pattern`, `mirror_pair`), then applied to a base by a chain of [`boolean_solids`]
//! calls (`apply_pattern`), matching `@forgeax/engine-modeling`'s `src/brep/pattern.ts` verbatim.
//!
//! Copies are exact (`transform_shape`), so the chain is only as capable as the boolean: the
//! first copy the boolean cannot take stops the chain and no shape is returned (`model-partial`
//! carrying the boolean's own `detail.brep`, `detail.reason = "pattern-step"`, `detail.copy` =
//! index of the failing copy and `detail.cause` = the boolean's expectation).

use crate::brep::boolean::{boolean_solids, BooleanOp};
use crate::brep::transform::{transform_shape, Placement, IDENTITY_PLACEMENT};
use crate::brep::types::{
    brep_fail, json_quote, BrepDetailCode, BrepShape, ALL_BREP_DETAIL_CODES, BREP_LIMITS_FACES,
};
use crate::brep::vec::{len3, scale3, sub3, unit3, P3, PI, TWO_PI};
use crate::dmath::{cos, sin};
use crate::ops::bevel_full::BevelError;

/// Axis or mirror line defined by a finite origin and a non-zero direction.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct PatternLine {
    pub origin: P3,
    pub direction: P3,
}

/// Options for [`linear_pattern`].
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct LinearPatternOptions {
    /// Direction of the row; normalised.
    pub direction: P3,
    /// Distance between neighbouring copies, `> 0`.
    pub spacing: f64,
    /// Copies including the original, an integer in `[1, 4096]`.
    pub count: usize,
}

/// Options for [`circular_pattern`].
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct CircularPatternOptions {
    pub axis: PatternLine,
    /// Copies including the original, an integer in `[1, 4096]`.
    pub count: usize,
    /// Total angle in radians; default a full turn (`2*pi`, copies step by `sweep / count`;
    /// partial sweep steps by `sweep / (count - 1)`).
    pub sweep: Option<f64>,
}

fn bad<T>(expected: &str) -> Result<T, BevelError> {
    brep_fail(BrepDetailCode::BadArgument, expected, None)
}

#[inline]
fn finite3(p: P3) -> bool {
    p[0].is_finite() && p[1].is_finite() && p[2].is_finite()
}

#[inline]
fn valid_count(count: usize) -> bool {
    count >= 1 && count <= BREP_LIMITS_FACES
}

fn unit_direction(d: P3) -> Option<P3> {
    if finite3(d) && len3(d) > 1e-12 {
        Some(unit3(d))
    } else {
        None
    }
}

/// Rotation by `angle` about the line `axis`: the Rodrigues matrix, with `t = o - R o` fixing
/// the line.
fn rotation_about(axis: &PatternLine, angle: f64) -> Placement {
    let k = unit3(axis.direction);
    let c = cos(angle);
    let s = sin(angle);
    let m = 1.0 - c;
    let rot: [P3; 3] = [
        [
            c + k[0] * k[0] * m,
            k[0] * k[1] * m - k[2] * s,
            k[0] * k[2] * m + k[1] * s,
        ],
        [
            k[1] * k[0] * m + k[2] * s,
            c + k[1] * k[1] * m,
            k[1] * k[2] * m - k[0] * s,
        ],
        [
            k[2] * k[0] * m - k[1] * s,
            k[2] * k[1] * m + k[0] * s,
            c + k[2] * k[2] * m,
        ],
    ];
    let o = axis.origin;
    let ro: P3 = [
        rot[0][0] * o[0] + rot[0][1] * o[1] + rot[0][2] * o[2],
        rot[1][0] * o[0] + rot[1][1] * o[1] + rot[1][2] * o[2],
        rot[2][0] * o[0] + rot[2][1] * o[1] + rot[2][2] * o[2],
    ];
    Placement {
        rot,
        t: sub3(o, ro),
    }
}

fn place(tool: &BrepShape, placements: &[Placement]) -> Result<Vec<BrepShape>, BevelError> {
    let mut out = Vec::with_capacity(placements.len());
    for p in placements {
        out.push(transform_shape(tool, p)?);
    }
    Ok(out)
}

/// `count` copies of `tool` in a row; copy 0 is `tool` itself.
pub fn linear_pattern(
    tool: &BrepShape,
    options: &LinearPatternOptions,
) -> Result<Vec<BrepShape>, BevelError> {
    let Some(dir) = unit_direction(options.direction) else {
        return bad("a finite non-zero direction");
    };
    if !(options.spacing.is_finite() && options.spacing > 0.0) {
        return bad("spacing > 0");
    }
    if !valid_count(options.count) {
        return bad("an integer count in [1, 4096]");
    }
    let mut ps = Vec::with_capacity(options.count);
    for i in 0..options.count {
        if i == 0 {
            ps.push(IDENTITY_PLACEMENT);
        } else {
            ps.push(Placement {
                rot: IDENTITY_PLACEMENT.rot,
                t: scale3(dir, (i as f64) * options.spacing),
            });
        }
    }
    place(tool, &ps)
}

/// `count` copies of `tool` turned about `axis`; copy 0 is `tool` itself.
pub fn circular_pattern(
    tool: &BrepShape,
    options: &CircularPatternOptions,
) -> Result<Vec<BrepShape>, BevelError> {
    let Some(dir) = unit_direction(options.axis.direction) else {
        return bad("an axis with a finite origin and a finite non-zero direction");
    };
    if !finite3(options.axis.origin) {
        return bad("an axis with a finite origin and a finite non-zero direction");
    }
    if !valid_count(options.count) {
        return bad("an integer count in [1, 4096]");
    }
    let sweep = options.sweep.unwrap_or(TWO_PI);
    if !(sweep.is_finite() && sweep != 0.0 && sweep.abs() <= TWO_PI) {
        return bad("a sweep in (0, 2 pi] (or negative)");
    }
    let full = (sweep.abs() - TWO_PI).abs() < 1e-12;
    let steps = if full {
        options.count
    } else {
        options.count.saturating_sub(1).max(1)
    };
    let axis = PatternLine {
        origin: options.axis.origin,
        direction: dir,
    };
    let mut ps = Vec::with_capacity(options.count);
    for i in 0..options.count {
        if i == 0 {
            ps.push(IDENTITY_PLACEMENT);
        } else {
            ps.push(rotation_about(&axis, (sweep * (i as f64)) / (steps as f64)));
        }
    }
    place(tool, &ps)
}

/// `tool` and its half turn about `line`. For a tool symmetric about the plane through `line`
/// perpendicular to the lost axis (a through bore centred on the line's height) this is the
/// mirror image across the plane that contains `line` and the bore axis.
pub fn mirror_pair(tool: &BrepShape, line: &PatternLine) -> Result<Vec<BrepShape>, BevelError> {
    let Some(dir) = unit_direction(line.direction) else {
        return bad("a line with a finite origin and a finite non-zero direction");
    };
    if !finite3(line.origin) {
        return bad("a line with a finite origin and a finite non-zero direction");
    }
    let axis = PatternLine {
        origin: line.origin,
        direction: dir,
    };
    place(tool, &[IDENTITY_PLACEMENT, rotation_about(&axis, PI)])
}

fn extract_brep_code(detail_json: &str) -> BrepDetailCode {
    for &code in &ALL_BREP_DETAIL_CODES {
        let needle = format!("\"brep\":\"{}\"", code.as_str());
        if detail_json.contains(&needle) {
            return code;
        }
    }
    BrepDetailCode::SsiUnsupported
}

/// Applies each tool copy to `base` in order with `op`; stops at the first copy the boolean
/// refuses.
pub fn apply_pattern(
    base: &BrepShape,
    tools: &[BrepShape],
    op: BooleanOp,
) -> Result<BrepShape, BevelError> {
    if tools.is_empty() {
        return bad("at least one tool copy");
    }
    let mut current = base.clone();
    for (i, tool) in tools.iter().enumerate() {
        match boolean_solids(&current, tool, op) {
            Ok(next) => current = next,
            Err(err) => {
                let inner = extract_brep_code(&err.detail_json);
                return brep_fail(
                    inner,
                    "a tool copy the boolean can apply",
                    Some(&format!(
                        "\"reason\":\"pattern-step\",\"copy\":{i},\"copies\":{},\"cause\":{}",
                        tools.len(),
                        json_quote(&err.message)
                    )),
                );
            }
        }
    }
    Ok(current)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::brep::build::{build_box, build_cylinder, BoxOptions, CylinderOptions};
    use crate::brep::measure::measure;
    use crate::brep::types::Surface;
    use crate::brep::validate::validate;
    use crate::brep::vec::HALF_PI;

    const Z_AXIS: PatternLine = PatternLine {
        origin: [0.0, 0.0, 0.0],
        direction: [0.0, 0.0, 1.0],
    };

    /// A bore turned 0.37 rad about its own axis so its seam is off the flange's, then moved to `at`.
    fn bore(radius: f64, at: P3, height: f64) -> BrepShape {
        let c = cos(0.37);
        let s = sin(0.37);
        let p = Placement {
            rot: [[c, -s, 0.0], [s, c, 0.0], [0.0, 0.0, 1.0]],
            t: at,
        };
        let cyl = build_cylinder(&CylinderOptions {
            radius,
            height,
            ..Default::default()
        })
        .unwrap();
        transform_shape(&cyl, &p).unwrap()
    }

    fn cyl_center(s: &BrepShape) -> P3 {
        for surf in &s.surfaces {
            if let Surface::Cylinder { frame, .. } = surf {
                return frame.o;
            }
        }
        panic!("no cylinder surface");
    }

    fn near(a: P3, b: P3, eps: f64) -> bool {
        (a[0] - b[0]).abs() < eps && (a[1] - b[1]).abs() < eps && (a[2] - b[2]).abs() < eps
    }

    #[test]
    fn linear_pattern_places_copies_and_refuses_bad_arguments() {
        let tool = bore(2.0, [1.0, 2.0, 0.0], 20.0);
        let copies = linear_pattern(
            &tool,
            &LinearPatternOptions {
                direction: [0.0, 3.0, 0.0],
                spacing: 5.0,
                count: 4,
            },
        )
        .unwrap();
        assert_eq!(copies.len(), 4);
        for (i, c) in copies.iter().enumerate() {
            assert!(near(cyl_center(c), [1.0, 2.0 + 5.0 * (i as f64), 0.0], 1e-9));
        }

        // Slanted direction
        let slanted = linear_pattern(
            &bore(2.0, [0.0, 0.0, 0.0], 20.0),
            &LinearPatternOptions {
                direction: [3.0, 4.0, 0.0],
                spacing: 10.0,
                count: 3,
            },
        )
        .unwrap();
        assert!(near(cyl_center(&slanted[2]), [12.0, 16.0, 0.0], 1e-9));

        // Bad arguments
        for opts in [
            LinearPatternOptions {
                direction: [0.0, 0.0, 0.0],
                spacing: 1.0,
                count: 2,
            },
            LinearPatternOptions {
                direction: [1.0, 0.0, 0.0],
                spacing: 0.0,
                count: 2,
            },
            LinearPatternOptions {
                direction: [1.0, 0.0, 0.0],
                spacing: f64::NAN,
                count: 2,
            },
            LinearPatternOptions {
                direction: [1.0, 0.0, 0.0],
                spacing: 1.0,
                count: 0,
            },
            LinearPatternOptions {
                direction: [1.0, 0.0, 0.0],
                spacing: 1.0,
                count: 5000,
            },
        ] {
            let err = linear_pattern(&tool, &opts).unwrap_err();
            assert_eq!(err.code, "model-invalid-argument");
            assert!(err.detail_json.contains("\"brep\":\"brep-bad-argument\""));
        }
    }

    #[test]
    fn circular_pattern_full_partial_offset_and_tilted_axis() {
        let copies = circular_pattern(
            &bore(2.0, [10.0, 0.0, 0.0], 20.0),
            &CircularPatternOptions {
                axis: Z_AXIS,
                count: 6,
                sweep: None,
            },
        )
        .unwrap();
        assert_eq!(copies.len(), 6);
        for (i, c) in copies.iter().enumerate() {
            let a = (TWO_PI * (i as f64)) / 6.0;
            assert!(near(cyl_center(c), [10.0 * cos(a), 10.0 * sin(a), 0.0], 1e-9));
        }

        // Partial sweep hits both ends
        let arc = circular_pattern(
            &bore(2.0, [10.0, 0.0, 0.0], 20.0),
            &CircularPatternOptions {
                axis: Z_AXIS,
                count: 3,
                sweep: Some(HALF_PI),
            },
        )
        .unwrap();
        assert!(near(
            cyl_center(&arc[1]),
            [10.0 * cos(PI / 4.0), 10.0 * sin(PI / 4.0), 0.0],
            1e-9
        ));
        assert!(near(cyl_center(&arc[2]), [0.0, 10.0, 0.0], 1e-9));

        // Offset axis
        let offset = circular_pattern(
            &bore(1.0, [8.0, 5.0, 0.0], 20.0),
            &CircularPatternOptions {
                axis: PatternLine {
                    origin: [5.0, 5.0, 0.0],
                    direction: [0.0, 0.0, 2.0],
                },
                count: 4,
                sweep: None,
            },
        )
        .unwrap();
        assert!(near(cyl_center(&offset[1]), [5.0, 8.0, 0.0], 1e-9));
        assert!(near(cyl_center(&offset[2]), [2.0, 5.0, 0.0], 1e-9));

        // Tilted axis preserves congruence
        let tool = bore(1.0, [0.0, 4.0, 0.0], 6.0);
        let tilted = circular_pattern(
            &tool,
            &CircularPatternOptions {
                axis: PatternLine {
                    origin: [0.0, 0.0, 0.0],
                    direction: [1.0, 0.0, 0.0],
                },
                count: 4,
                sweep: None,
            },
        )
        .unwrap();
        assert!(near(cyl_center(&tilted[1]), [0.0, 0.0, 4.0], 1e-9));
        assert!(near(cyl_center(&tilted[2]), [0.0, -4.0, 0.0], 1e-9));
        let v0 = measure(&tool).unwrap().volume;
        for c in &tilted {
            assert!((measure(c).unwrap().volume - v0).abs() < 1e-9);
        }
    }

    #[test]
    fn mirror_pair_rotates_half_turn_and_rejects_zero_direction() {
        let pair = mirror_pair(&bore(2.0, [7.0, 0.0, 0.0], 20.0), &Z_AXIS).unwrap();
        assert_eq!(pair.len(), 2);
        assert!(near(cyl_center(&pair[0]), [7.0, 0.0, 0.0], 1e-9));
        assert!(near(cyl_center(&pair[1]), [-7.0, 0.0, 0.0], 1e-9));

        let err = mirror_pair(
            &bore(2.0, [7.0, 0.0, 0.0], 20.0),
            &PatternLine {
                origin: [0.0, 0.0, 0.0],
                direction: [0.0, 0.0, 0.0],
            },
        )
        .unwrap_err();
        assert_eq!(err.code, "model-invalid-argument");
    }

    #[test]
    fn apply_pattern_bolt_circle_and_hole_grid_on_plate() {
        // Bolt circle on flange (6 holes)
        let flange = build_cylinder(&CylinderOptions {
            radius: 40.0,
            height: 8.0,
            ..Default::default()
        })
        .unwrap();
        let bolts = circular_pattern(
            &bore(3.0, [28.0, 0.0, 0.0], 20.0),
            &CircularPatternOptions {
                axis: Z_AXIS,
                count: 6,
                sweep: None,
            },
        )
        .unwrap();
        let drilled_flange = apply_pattern(&flange, &bolts, BooleanOp::Difference).unwrap();
        assert!(validate(&drilled_flange).ok);
        assert_eq!(drilled_flange.faces.len(), 3 + 6);
        let expected_flange = PI * 40.0 * 40.0 * 8.0 - 6.0 * PI * 9.0 * 8.0;
        assert!((measure(&drilled_flange).unwrap().volume - expected_flange).abs() < 1e-7);

        // 2 x 3 hole grid on a rectangular plate (6 through bores)
        let plate = build_box(&BoxOptions {
            size: [80.0, 60.0, 8.0],
            ..Default::default()
        })
        .unwrap();
        let mut grid_tools = Vec::new();
        let sp = 20.0;
        for j in 0..2 {
            let start = bore(4.0, [-sp, -sp * 0.5 + (j as f64) * sp, 0.0], 20.0);
            let row = linear_pattern(
                &start,
                &LinearPatternOptions {
                    direction: [1.0, 0.0, 0.0],
                    spacing: sp,
                    count: 3,
                },
            )
            .unwrap();
            grid_tools.extend(row);
        }
        let drilled_plate = apply_pattern(&plate, &grid_tools, BooleanOp::Difference).unwrap();
        assert!(validate(&drilled_plate).ok);
        assert_eq!(drilled_plate.faces.len(), 6 + 6);
        let expected_plate = 80.0 * 60.0 * 8.0 - 6.0 * PI * 16.0 * 8.0;
        assert!((measure(&drilled_plate).unwrap().volume - expected_plate).abs() < 1e-7);

        // Fail-closed step reporting when copy 1 collides with copy 0
        let colliding = circular_pattern(
            &bore(6.0, [28.0, 0.0, 0.0], 20.0),
            &CircularPatternOptions {
                axis: Z_AXIS,
                count: 15,
                sweep: None,
            },
        )
        .unwrap();
        let err = apply_pattern(&flange, &colliding, BooleanOp::Difference).unwrap_err();
        assert_eq!(err.code, "model-partial");
        assert!(err.detail_json.contains("\"reason\":\"pattern-step\""));
        assert!(err.detail_json.contains("\"copy\":1"));
        assert!(err.detail_json.contains("\"copies\":15"));
        assert!(err
            .detail_json
            .contains("\"cause\":\"a circle partly inside the planar face\""));

        // Empty tool list refused
        let empty_err = apply_pattern(&flange, &[], BooleanOp::Difference).unwrap_err();
        assert_eq!(empty_err.code, "model-invalid-argument");
    }
}
