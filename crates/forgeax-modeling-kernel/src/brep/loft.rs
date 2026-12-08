//! Multi-section solid loft builder (`loft`), matching `@forgeax/engine-modeling`'s
//! `src/brep/loft.ts` verbatim.

use std::collections::BTreeMap;

use crate::brep::assembler::ShapeAssembler;
use crate::brep::profile::{
    area2, is_point_list, ring_defect, wind_polygon, RingDefect, RingDefectId,
};
use crate::brep::rail_shell::{build_rail_shell, place_on_frame, RailShellInput};
use crate::brep::surfaces::frame_defect;
use crate::brep::tolerance::ToleranceOptions;
use crate::brep::types::{
    brep_fail, json_quote, BrepDetailCode, BrepShape, Frame, BREP_LIMITS_FACES,
};
use crate::brep::vec::{dist3, dot3, sub3, P2, P3};
use crate::dmath::{hypot2, hypot3};
use crate::nurbs::basis::domain;
use crate::nurbs::construct::interpolate;
use crate::nurbs::eval::curve_point;
use crate::nurbs::types::{InterpolateOptions, NurbsCurve};
use crate::ops::bevel_full::BevelError;

const GAPS_SAMPLED: usize = 8;
const MAX_SAMPLES: usize = 256;

/// Rail interpolation mode for [`loft`].
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum LoftMode {
    /// Straight rails between consecutive sections.
    Ruled,
    /// One smooth NURBS rail through all sections (default).
    #[default]
    Smooth,
}

/// One planar polygonal section of a [`loft`].
#[derive(Debug, Clone, PartialEq)]
pub struct LoftSection {
    /// Closed polygonal outline in the frame's xy plane; any vertex count.
    pub profile: Vec<P2>,
    /// Through holes; every section must have the same number of holes, matched by position.
    pub holes: Vec<Vec<P2>>,
    /// Placement; `z` must point along the loft direction (towards the next section).
    pub frame: Frame,
}

/// Options for [`loft`].
#[derive(Debug, Clone, Default, PartialEq)]
pub struct LoftOptions {
    /// Two or more sections in order along the loft.
    pub sections: Vec<LoftSection>,
    /// `Ruled` or `Smooth` (default).
    pub mode: Option<LoftMode>,
    /// Vertices per ring after resampling by arc length (default: largest ring size, at least 3).
    pub samples: Option<usize>,
    pub tol: Option<f64>,
    pub max_tol: Option<f64>,
    pub label: Option<String>,
    pub role: Option<String>,
}

#[inline]
fn fmt_json_f64(v: f64) -> String {
    if v.is_finite() {
        format!("{v}")
    } else {
        "null".to_string()
    }
}

fn bad<T>(expected: impl Into<String>, extra_detail_json: Option<&str>) -> Result<T, BevelError> {
    brep_fail(BrepDetailCode::BadArgument, expected, extra_detail_json)
}

fn partial<T>(expected: impl Into<String>, detail_json: String) -> Result<T, BevelError> {
    Err(BevelError {
        code: "model-partial",
        message: expected.into(),
        detail_json,
        hint: None,
    })
}

/// `n` points at equal arc length along the closed ring, starting at its first vertex.
fn resample_ring(ring: &[P2], n: usize) -> Vec<P2> {
    if ring.len() == n {
        return ring.to_vec();
    }
    let m = ring.len();
    let lengths: Vec<f64> = (0..m)
        .map(|i| {
            let p = ring[i];
            let q = ring[(i + 1) % m];
            hypot2(q[0] - p[0], q[1] - p[1])
        })
        .collect();
    let total: f64 = lengths.iter().sum();
    let mut out = Vec::with_capacity(n);
    let mut edge = 0usize;
    let mut edge_start = 0.0;
    for k in 0..n {
        let s = (total * (k as f64)) / (n as f64);
        while edge < m - 1 && edge_start + lengths[edge] < s {
            edge_start += lengths[edge];
            edge += 1;
        }
        let p = ring[edge];
        let q = ring[(edge + 1) % m];
        let u = (s - edge_start) / lengths[edge];
        out.push([p[0] + (q[0] - p[0]) * u, p[1] + (q[1] - p[1]) * u]);
    }
    out
}

/// Cyclic shift of `ring` that brings it closest (sum of squared distances) to `target`.
fn aligned_to(ring: &[P3], target: &[P3]) -> Vec<P3> {
    let n = ring.len();
    let mut best = 0usize;
    let mut best_cost = f64::INFINITY;
    for shift in 0..n {
        let mut cost = 0.0;
        for i in 0..n {
            let p = ring[(i + shift) % n];
            let q = target[i];
            let dx = p[0] - q[0];
            let dy = p[1] - q[1];
            let dz = p[2] - q[2];
            cost += dx * dx + dy * dy + dz * dz;
        }
        if cost < best_cost {
            best_cost = cost;
            best = shift;
        }
    }
    (0..n).map(|i| ring[(i + best) % n]).collect()
}

/// An in-between ring that flips orientation has folded through itself even if it is simple.
fn orientation_defect(rings: &[Vec<P2>]) -> Option<RingDefect> {
    for (ri, r) in rings.iter().enumerate() {
        let a = area2(r);
        let ok = if ri == 0 { a > 0.0 } else { a < 0.0 };
        if !ok {
            let mut ids = BTreeMap::new();
            ids.insert("ring", RingDefectId::Single(ri));
            return Some(RingDefect {
                reason: "flipped-ring".to_string(),
                expected: "consistently wound rings".to_string(),
                ids,
            });
        }
    }
    None
}

#[inline]
fn to_local(frame: &Frame, p: P3) -> P2 {
    let d = sub3(p, frame.o);
    [dot3(d, frame.x), dot3(d, frame.y)]
}

/// Lofts planar polygonal sections (optionally with holes and different vertex counts) into one
/// solid: rings are resampled to a common vertex count by arc length, cyclically aligned section
/// to section, joined by NURBS rails (ruled or one smooth interpolant) with ruled walls, and
/// capped at both ends.
///
/// Sampled in-between sections must remain valid planar regions, otherwise the loft fails closed
/// with `model-partial`; this is a sampled check, not a certified global self-intersection test.
pub fn loft(options: &LoftOptions) -> Result<BrepShape, BevelError> {
    let sections = &options.sections;
    if sections.len() < 2 {
        return bad(
            "at least two loft sections",
            Some("\"reason\":\"too-few-sections\""),
        );
    }
    let mode = options.mode.unwrap_or_default();
    let hole_count = sections[0].holes.len();
    let mut largest: usize = 3;

    for (si, section) in sections.iter().enumerate() {
        if !is_point_list(&section.profile, 3) || area2(&section.profile) == 0.0 {
            return bad(
                "a non-degenerate polygonal profile with at least 3 finite points",
                Some(&format!("\"section\":{si}")),
            );
        }
        if section
            .holes
            .iter()
            .any(|h| !is_point_list(h, 3) || area2(h) == 0.0)
        {
            return bad(
                "holes that are non-degenerate polygonal rings",
                Some(&format!("\"section\":{si}")),
            );
        }
        if section.holes.len() != hole_count {
            return partial(
                "the same number of holes in every section",
                format!(
                    "{{\"reason\":\"hole-count-mismatch\",\"section\":{si},\"holes\":{},\"expected\":{hole_count}}}",
                    section.holes.len()
                ),
            );
        }
        if let Some(defect) = frame_defect(&section.frame) {
            return bad(
                "an orthonormal right-handed section frame",
                Some(&format!(
                    "\"reason\":{},\"section\":{si}",
                    json_quote(defect)
                )),
            );
        }
        let max_hole = section.holes.iter().map(Vec::len).max().unwrap_or(0);
        largest = largest.max(section.profile.len()).max(max_hole);
    }

    for si in 0..(sections.len() - 1) {
        let a = &sections[si].frame;
        let b = &sections[si + 1].frame;
        let travel = sub3(b.o, a.o);
        if !(dot3(travel, a.z) > 0.0) || !(dot3(travel, b.z) > 0.0) {
            return bad(
                "section frames whose z axis points towards the next section",
                Some(&format!("\"reason\":\"section-order\",\"section\":{si}")),
            );
        }
    }

    let samples = options.samples.unwrap_or(largest);
    if !(3..=MAX_SAMPLES).contains(&samples) {
        return bad(
            format!("an integer sample count from 3 through {MAX_SAMPLES}"),
            Some(&format!("\"samples\":{samples}")),
        );
    }

    let ring_count = hole_count + 1;
    let mut station_profiles: Vec<Vec<Vec<P3>>> = Vec::with_capacity(sections.len());
    let mut local: Vec<Vec<Vec<P2>>> = Vec::with_capacity(sections.len());

    for (si, section) in sections.iter().enumerate() {
        let mut rings2: Vec<Vec<P2>> = Vec::with_capacity(ring_count);
        rings2.push(resample_ring(&wind_polygon(&section.profile, true), samples));
        for h in &section.holes {
            rings2.push(resample_ring(&wind_polygon(h, false), samples));
        }
        let mut placed_rings: Vec<Vec<P3>> = Vec::with_capacity(ring_count);
        for (ri, ring) in rings2.iter().enumerate() {
            let placed: Vec<P3> = ring
                .iter()
                .map(|&p| place_on_frame(&section.frame, p))
                .collect();
            if si == 0 {
                placed_rings.push(placed);
            } else {
                placed_rings.push(aligned_to(&placed, &station_profiles[si - 1][ri]));
            }
        }
        local.push(rings2);
        station_profiles.push(placed_rings);
    }

    let mut lo = station_profiles[0][0][0];
    let mut hi = lo;
    for station in &station_profiles {
        for ring in station {
            for &p in ring {
                lo = [lo[0].min(p[0]), lo[1].min(p[1]), lo[2].min(p[2])];
                hi = [hi[0].max(p[0]), hi[1].max(p[1]), hi[2].max(p[2])];
            }
        }
    }
    let asm = ShapeAssembler::create(
        hypot3(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]),
        ToleranceOptions {
            tol: options.tol,
            max_tol: options.max_tol,
        },
    )?;

    for (si, rings_si) in local.iter().enumerate() {
        if let Some(defect) = ring_defect(rings_si, asm.tol, "section") {
            let ids = defect.ids_json_fields();
            let extra = if ids.is_empty() {
                format!("\"reason\":{},\"section\":{si}", json_quote(&defect.reason))
            } else {
                format!(
                    "\"reason\":{},\"section\":{si},{ids}",
                    json_quote(&defect.reason)
                )
            };
            return bad(defect.expected, Some(&extra));
        }
    }

    if samples * ring_count * (sections.len() + 2) > BREP_LIMITS_FACES {
        return bad(
            "a loft below the B-rep face and edge limits",
            Some("\"reason\":\"brep-limit\""),
        );
    }

    let mut chord: Vec<f64> = Vec::with_capacity(sections.len());
    chord.push(0.0);
    for i in 1..sections.len() {
        let prev = chord[i - 1];
        chord.push(prev + dist3(sections[i - 1].frame.o, sections[i].frame.o));
    }
    let total = *chord.last().expect("at least 2 sections");
    let station_params: Vec<f64> = chord.iter().map(|&c| c / total).collect();
    let path_degree = match mode {
        LoftMode::Ruled => 1,
        LoftMode::Smooth => 3.min(sections.len() - 1),
    };

    let mut rails: Vec<Vec<NurbsCurve>> = Vec::with_capacity(ring_count);
    for ri in 0..ring_count {
        let mut ring_rails: Vec<NurbsCurve> = Vec::with_capacity(samples);
        for pi in 0..samples {
            let points: Vec<P3> = station_profiles
                .iter()
                .map(|station| station[ri][pi])
                .collect();
            let rail = interpolate(
                &points,
                &InterpolateOptions {
                    degree: Some(path_degree),
                    parametrization: None,
                    parameters: Some(station_params.clone()),
                },
            )?;
            ring_rails.push(rail);
        }
        rails.push(ring_rails);
    }

    for si in 0..(sections.len() - 1) {
        for g in 1..=GAPS_SAMPLED {
            let u = (g as f64) / ((GAPS_SAMPLED + 1) as f64);
            let t = station_params[si] * (1.0 - u) + station_params[si + 1] * u;
            let frame = &sections[if u < 0.5 { si } else { si + 1 }].frame;
            let rings2: Vec<Vec<P2>> = rails
                .iter()
                .map(|ring_rails| {
                    ring_rails
                        .iter()
                        .map(|rail| {
                            let (d0, d1) = domain(rail);
                            to_local(frame, curve_point(rail, d0 + (d1 - d0) * t))
                        })
                        .collect()
                })
                .collect();
            let defect = ring_defect(&rings2, asm.tol, "in-between section")
                .or_else(|| orientation_defect(&rings2));
            if let Some(d) = defect {
                return partial(
                    "in-between sections that stay valid planar regions",
                    format!(
                        "{{\"reason\":\"loft-self-intersection\",\"between\":{si},\"at\":{},\"cause\":{}}}",
                        fmt_json_f64(u),
                        json_quote(&d.reason)
                    ),
                );
            }
        }
    }

    build_rail_shell(RailShellInput {
        asm,
        station_profiles,
        start_frame: sections[0].frame,
        end_frame: sections[sections.len() - 1].frame,
        station_params,
        path_degree,
        closed: false,
        label: options
            .label
            .clone()
            .unwrap_or_else(|| "loft".to_string()),
        role: options.role.clone(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::brep::measure::measure;
    use crate::brep::validate::validate;

    fn z_frame(z: f64) -> Frame {
        Frame {
            o: [0.0, 0.0, z],
            x: [1.0, 0.0, 0.0],
            y: [0.0, 1.0, 0.0],
            z: [0.0, 0.0, 1.0],
        }
    }

    fn square(half: f64) -> Vec<P2> {
        vec![
            [-half, -half],
            [half, -half],
            [half, half],
            [-half, half],
        ]
    }

    #[test]
    fn ruled_and_smooth_lofts_validate_and_match_frustum_volume() {
        let shape = loft(&LoftOptions {
            sections: vec![
                LoftSection {
                    profile: square(2.0),
                    holes: vec![],
                    frame: z_frame(0.0),
                },
                LoftSection {
                    profile: square(1.0),
                    holes: vec![],
                    frame: z_frame(3.0),
                },
            ],
            mode: Some(LoftMode::Ruled),
            ..Default::default()
        })
        .unwrap();
        let report = validate(&shape);
        assert!(report.ok, "issues: {:?}", report.issues);
        let m = measure(&shape).unwrap();
        // Frustum of 4x4 -> 2x2 over h=3: V = (3/3)*(16 + 8 + 4) = 28
        assert!((m.volume - 28.0).abs() < 1e-8);

        // 3-section smooth loft with a through-hole
        let hollow = loft(&LoftOptions {
            sections: vec![
                LoftSection {
                    profile: square(3.0),
                    holes: vec![square(1.0)],
                    frame: z_frame(0.0),
                },
                LoftSection {
                    profile: square(2.5),
                    holes: vec![square(0.8)],
                    frame: z_frame(2.0),
                },
                LoftSection {
                    profile: square(3.0),
                    holes: vec![square(1.0)],
                    frame: z_frame(4.0),
                },
            ],
            mode: Some(LoftMode::Smooth),
            ..Default::default()
        })
        .unwrap();
        let report = validate(&hollow);
        assert!(report.ok, "issues: {:?}", report.issues);
        assert!(measure(&hollow).unwrap().volume > 0.0);
    }

    #[test]
    fn loft_resamples_mismatched_vertex_counts_and_rejects_bad_inputs() {
        // Triangle to hexagon resampled to 6
        let tri = vec![[0.0, 2.0], [-1.732, -1.0], [1.732, -1.0]];
        let hex = vec![
            [2.0, 0.0],
            [1.0, 1.732],
            [-1.0, 1.732],
            [-2.0, 0.0],
            [-1.0, -1.732],
            [1.0, -1.732],
        ];
        let shape = loft(&LoftOptions {
            sections: vec![
                LoftSection {
                    profile: tri,
                    holes: vec![],
                    frame: z_frame(0.0),
                },
                LoftSection {
                    profile: hex,
                    holes: vec![],
                    frame: z_frame(4.0),
                },
            ],
            ..Default::default()
        })
        .unwrap();
        assert!(validate(&shape).ok);
        assert!(measure(&shape).unwrap().volume > 0.0);

        // Hole count mismatch fails closed with model-partial
        let err = loft(&LoftOptions {
            sections: vec![
                LoftSection {
                    profile: square(3.0),
                    holes: vec![square(1.0)],
                    frame: z_frame(0.0),
                },
                LoftSection {
                    profile: square(3.0),
                    holes: vec![],
                    frame: z_frame(2.0),
                },
            ],
            ..Default::default()
        })
        .unwrap_err();
        assert_eq!(err.code, "model-partial");
        assert!(err.detail_json.contains("\"reason\":\"hole-count-mismatch\""));

        // Reversed section order
        let err = loft(&LoftOptions {
            sections: vec![
                LoftSection {
                    profile: square(2.0),
                    holes: vec![],
                    frame: z_frame(2.0),
                },
                LoftSection {
                    profile: square(2.0),
                    holes: vec![],
                    frame: z_frame(0.0),
                },
            ],
            ..Default::default()
        })
        .unwrap_err();
        assert_eq!(err.code, "model-invalid-argument");
        assert!(err.detail_json.contains("\"reason\":\"section-order\""));
    }
}
