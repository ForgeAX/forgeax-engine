//! Clipping of NURBS surface-surface intersection branches against planar face loops,
//! and fail-closed chain checks for NURBS face splits and NURBS x cylinder sections,
//! matching `@forgeax/engine-modeling`'s `src/brep/nurbs-clip.ts` verbatim.

use crate::brep::curves::curve_point;
use crate::brep::profile::contains_point_2d;
use crate::brep::query::stitch::{ChainEndReason, JoinedChain};
use crate::brep::types::{brep_fail, json_quote, BrepDetailCode, Curve};
use crate::brep::vec::{cross3, dist3, dot3, len3, ring_boundary_dist3, sub3, unit3, P2, P3};
use crate::ops::bevel_full::BevelError;

pub const SAMPLES: usize = 128;
pub const BISECT: usize = 80;

/// Parameter range and 3D endpoints of a branch clipped to the interior of a planar face.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ClippedInterval {
    pub t0: f64,
    pub t1: f64,
    pub p0: P3,
    pub p1: P3,
}

/// Clipped interval paired with the index of the source branch.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ClippedBranch {
    pub t0: f64,
    pub t1: f64,
    pub p0: P3,
    pub p1: P3,
    pub branch: usize,
}

/// Borrowed curve slice passed to [`clip_nurbs_branches`].
#[derive(Debug, Clone, Copy)]
pub struct ClipBranchRef<'a> {
    pub curve: &'a Curve,
    pub t0: f64,
    pub t1: f64,
}

#[inline]
fn fmt_json_f64(v: f64) -> String {
    if !v.is_finite() {
        "null".to_string()
    } else if v == 0.0 {
        "0".to_string()
    } else {
        format!("{v}")
    }
}

#[inline]
fn project(o: P3, u: P3, v: P3, p: P3) -> P2 {
    let d = sub3(p, o);
    [dot3(d, u), dot3(d, v)]
}

/// Clip a single curve branch `[t0, t1]` against a planar polygon `loop_pts` with face `normal`.
///
/// Requires the branch to start and end outside the face and cross the face boundary exactly
/// twice (entering once, leaving once), with both bisected endpoints lying within `tol` of the
/// boundary ring and separated by more than `tol`.
pub fn clip_branch_to_face(
    curve: &Curve,
    t0: f64,
    t1: f64,
    loop_pts: &[P3],
    normal: P3,
    tol: f64,
) -> Result<ClippedInterval, BevelError> {
    if loop_pts.len() < 3 {
        return brep_fail(
            BrepDetailCode::BadArgument,
            "a face loop with three corners",
            None,
        );
    }
    if !(t1 > t0) {
        return brep_fail(
            BrepDetailCode::BadArgument,
            "an increasing parameter range",
            Some(&format!(
                "\"t0\":{},\"t1\":{}",
                fmt_json_f64(t0),
                fmt_json_f64(t1)
            )),
        );
    }
    if len3(normal) == 0.0 {
        return brep_fail(
            BrepDetailCode::BadArgument,
            "a non-zero face normal",
            None,
        );
    }

    let o = loop_pts[0];
    let n = unit3(normal);
    let seed: P3 = if n[0].abs() < 0.9 {
        [1.0, 0.0, 0.0]
    } else {
        [0.0, 1.0, 0.0]
    };
    let u = unit3(cross3(seed, n));
    let v = cross3(n, u);
    let poly: Vec<P2> = loop_pts.iter().map(|&p| project(o, u, v, p)).collect();

    let mut flags = Vec::with_capacity(SAMPLES + 1);
    let mut ts = Vec::with_capacity(SAMPLES + 1);
    for k in 0..=SAMPLES {
        let t = t0 + ((t1 - t0) * (k as f64)) / (SAMPLES as f64);
        ts.push(t);
        flags.push(contains_point_2d(
            &poly,
            project(o, u, v, curve_point(curve, t)),
        ));
    }

    let mut changes = Vec::new();
    for k in 1..flags.len() {
        if flags[k] != flags[k - 1] {
            changes.push(k);
        }
    }
    if changes.is_empty() {
        return brep_fail(
            BrepDetailCode::SsiUnsupported,
            "a branch crossing the face boundary",
            Some("\"reason\":\"clip-no-crossing\""),
        );
    }
    if changes.len() != 2 || flags[0] || flags[SAMPLES] {
        return brep_fail(
            BrepDetailCode::SsiUnsupported,
            "a branch entering the face once",
            Some(&format!(
                "\"reason\":\"clip-crossing-count\",\"count\":{}",
                changes.len()
            )),
        );
    }

    let bisect = |a: f64, b: f64, inside_at_a: bool| -> f64 {
        let mut lo = a;
        let mut hi = b;
        for _ in 0..BISECT {
            let mid = (lo + hi) / 2.0;
            if contains_point_2d(&poly, project(o, u, v, curve_point(curve, mid))) == inside_at_a {
                lo = mid;
            } else {
                hi = mid;
            }
        }
        (lo + hi) / 2.0
    };

    let lo = bisect(ts[changes[0] - 1], ts[changes[0]], false);
    let hi = bisect(ts[changes[1] - 1], ts[changes[1]], true);
    let p0 = curve_point(curve, lo);
    let p1 = curve_point(curve, hi);
    if ring_boundary_dist3(loop_pts, p0) > tol || ring_boundary_dist3(loop_pts, p1) > tol {
        return brep_fail(
            BrepDetailCode::SsiUnsupported,
            "clip endpoints on the face boundary",
            Some("\"reason\":\"clip-off-boundary\""),
        );
    }
    if dist3(p0, p1) <= tol {
        return brep_fail(
            BrepDetailCode::SsiUnsupported,
            "a clipped interval with non-zero length",
            Some("\"reason\":\"clip-degenerate\""),
        );
    }
    Ok(ClippedInterval {
        t0: lo,
        t1: hi,
        p0,
        p1,
    })
}

/// Clip all candidate branches against a planar face, skipping branches that do not cross
/// (`clip-no-crossing`) and propagating any other failure.
pub fn clip_nurbs_branches(
    branches: &[ClipBranchRef<'_>],
    loop_pts: &[P3],
    normal: P3,
    tol: f64,
) -> Result<Vec<ClippedBranch>, BevelError> {
    let mut out = Vec::new();
    for (branch, b) in branches.iter().enumerate() {
        match clip_branch_to_face(b.curve, b.t0, b.t1, loop_pts, normal, tol) {
            Ok(interval) => out.push(ClippedBranch {
                t0: interval.t0,
                t1: interval.t1,
                p0: interval.p0,
                p1: interval.p1,
                branch,
            }),
            Err(err) => {
                if err.detail_json.contains("\"reason\":\"clip-no-crossing\"") {
                    continue;
                }
                return Err(err);
            }
        }
    }
    Ok(out)
}

/// Fail-closed entry for an intersection chain that a NURBS face split would consume.
pub fn refuse_open_chain(chain: &JoinedChain) -> Result<(), BevelError> {
    if chain.closed {
        return brep_fail(
            BrepDetailCode::SsiUnsupported,
            "an open chain of boundary-ended branches",
            Some("\"reason\":\"closed-chain\""),
        );
    }
    let bad = chain
        .ends
        .iter()
        .find(|e| e.reason != ChainEndReason::Boundary);
    match bad {
        None => Ok(()),
        Some(end) => brep_fail(
            BrepDetailCode::SsiUnsupported,
            "an open chain of boundary-ended branches",
            Some(&format!("\"reason\":{}", json_quote(end.reason.as_str()))),
        ),
    }
}

/// Fail-closed entry for the chains of one NURBS face against an analytic cylinder.
pub fn closed_hole_loops(
    chains: &[JoinedChain],
    partial: Option<&str>,
) -> Result<Vec<usize>, BevelError> {
    let fail = |reason: &str| -> Result<Vec<usize>, BevelError> {
        brep_fail(
            BrepDetailCode::SsiUnsupported,
            "closed hole loops of a NURBS x cylinder section",
            Some(&format!("\"reason\":{}", json_quote(reason))),
        )
    };
    if let Some(p) = partial {
        return fail(&format!("partial:{p}"));
    }
    let mut loops = Vec::new();
    for (i, c) in chains.iter().enumerate() {
        if c.closed {
            loops.push(i);
            continue;
        }
        let bad = c.ends.iter().find(|e| e.reason != ChainEndReason::Boundary);
        return fail(bad.map_or("open-chain", |b| b.reason.as_str()));
    }
    Ok(loops)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::brep::query::stitch::{join_branches, JoinBranch};
    use crate::brep::types::Frame;
    use crate::brep::vec::TWO_PI;

    const TOL: f64 = 1e-7;
    const SQUARE: [P3; 4] = [
        [0.0, 0.0, 0.0],
        [1.0, 0.0, 0.0],
        [1.0, 1.0, 0.0],
        [0.0, 1.0, 0.0],
    ];
    const UP: P3 = [0.0, 0.0, 1.0];

    #[test]
    fn clip_branch_to_face_clips_crossing_line_and_rejects_invalid_inputs() {
        let cross = Curve::Line {
            o: [-1.0, 0.5, 0.0],
            d: [1.0, 0.0, 0.0],
        };
        let clipped = clip_branch_to_face(&cross, -1.0, 2.0, &SQUARE, UP, TOL).unwrap();
        assert!((clipped.p0[0] - 0.0).abs() < 1e-6);
        assert!((clipped.p1[0] - 1.0).abs() < 1e-6);
        assert!((clipped.p0[1] - 0.5).abs() < 1e-6);
        assert!((clipped.p1[1] - 0.5).abs() < 1e-6);
        assert!((clipped.t0 - 1.0).abs() < 1e-6);
        assert!((clipped.t1 - 2.0).abs() < 1e-6);

        // Bad arguments: < 3 corners, non-increasing range, zero normal
        let e_loop = clip_branch_to_face(&cross, -1.0, 2.0, &SQUARE[..2], UP, TOL).unwrap_err();
        assert_eq!(e_loop.code, "model-invalid-argument");
        assert!(e_loop.detail_json.contains("\"brep\":\"brep-bad-argument\""));

        let e_range = clip_branch_to_face(&cross, 2.0, 1.0, &SQUARE, UP, TOL).unwrap_err();
        assert_eq!(e_range.code, "model-invalid-argument");
        assert!(e_range.detail_json.contains("\"t0\":2,\"t1\":1"));

        let e_norm =
            clip_branch_to_face(&cross, -1.0, 2.0, &SQUARE, [0.0, 0.0, 0.0], TOL).unwrap_err();
        assert_eq!(e_norm.code, "model-invalid-argument");
    }

    #[test]
    fn clip_branch_to_face_refuses_no_crossing_multiple_crossings_and_off_plane() {
        let away = Curve::Line {
            o: [-1.0, 5.0, 0.0],
            d: [1.0, 0.0, 0.0],
        };
        let err = clip_branch_to_face(&away, -1.0, 2.0, &SQUARE, UP, TOL).unwrap_err();
        assert_eq!(err.code, "model-partial");
        assert!(err.detail_json.contains("\"reason\":\"clip-no-crossing\""));

        // Circle wholly inside the square never crosses boundary
        let inner_ring = Curve::Circle {
            frame: Frame {
                o: [0.5, 0.5, 0.0],
                x: [1.0, 0.0, 0.0],
                y: [0.0, 1.0, 0.0],
                z: [0.0, 0.0, 1.0],
            },
            radius: 0.3,
        };
        let err_inner =
            clip_branch_to_face(&inner_ring, 0.0, TWO_PI, &SQUARE, UP, TOL).unwrap_err();
        assert!(err_inner
            .detail_json
            .contains("\"reason\":\"clip-no-crossing\""));

        // Circle centered at (0.5, 0.5) with radius 0.6 crosses the unit square 8 times
        let big_ring = Curve::Circle {
            frame: Frame {
                o: [0.5, 0.5, 0.0],
                x: [1.0, 0.0, 0.0],
                y: [0.0, 1.0, 0.0],
                z: [0.0, 0.0, 1.0],
            },
            radius: 0.6,
        };
        let err_count =
            clip_branch_to_face(&big_ring, 0.0, TWO_PI, &SQUARE, UP, TOL).unwrap_err();
        assert!(err_count
            .detail_json
            .contains("\"reason\":\"clip-crossing-count\""));

        // Line elevated above z = 0 projects inside the square, but endpoints are off the 3D boundary
        let elevated = Curve::Line {
            o: [-1.0, 0.5, 0.1],
            d: [1.0, 0.0, 0.0],
        };
        let err_off = clip_branch_to_face(&elevated, -1.0, 2.0, &SQUARE, UP, TOL).unwrap_err();
        assert!(err_off
            .detail_json
            .contains("\"reason\":\"clip-off-boundary\""));

        // Line starting inside the square fails crossing count (flags[0] == true)
        let inside_start = Curve::Line {
            o: [0.5, 0.5, 0.0],
            d: [1.0, 0.0, 0.0],
        };
        let err_start =
            clip_branch_to_face(&inside_start, 0.0, 2.0, &SQUARE, UP, TOL).unwrap_err();
        assert!(err_start
            .detail_json
            .contains("\"reason\":\"clip-crossing-count\""));
    }

    #[test]
    fn clip_nurbs_branches_skips_misses_and_keeps_branch_indices() {
        let away = Curve::Line {
            o: [-1.0, 5.0, 0.0],
            d: [1.0, 0.0, 0.0],
        };
        let cross = Curve::Line {
            o: [-1.0, 0.25, 0.0],
            d: [1.0, 0.0, 0.0],
        };
        let branches = [
            ClipBranchRef {
                curve: &away,
                t0: -1.0,
                t1: 2.0,
            },
            ClipBranchRef {
                curve: &cross,
                t0: -1.0,
                t1: 2.0,
            },
        ];
        let clipped = clip_nurbs_branches(&branches, &SQUARE, UP, TOL).unwrap();
        assert_eq!(clipped.len(), 1);
        assert_eq!(clipped[0].branch, 1);
        assert!((clipped[0].p0[0] - 0.0).abs() < 1e-6);
        assert!((clipped[0].p1[0] - 1.0).abs() < 1e-6);

        // Non-miss errors propagate
        let elevated = Curve::Line {
            o: [-1.0, 0.5, 0.1],
            d: [1.0, 0.0, 0.0],
        };
        let bad = [
            ClipBranchRef {
                curve: &away,
                t0: -1.0,
                t1: 2.0,
            },
            ClipBranchRef {
                curve: &elevated,
                t0: -1.0,
                t1: 2.0,
            },
        ];
        let err = clip_nurbs_branches(&bad, &SQUARE, UP, TOL).unwrap_err();
        assert!(err
            .detail_json
            .contains("\"reason\":\"clip-off-boundary\""));
    }

    #[test]
    fn refuse_open_chain_and_closed_hole_loops_enforce_fail_closed_contract() {
        // Gap chain -> refused by both refuse_open_chain and closed_hole_loops with gap-over-tol
        let gap_chains = join_branches(
            &[
                JoinBranch {
                    closed: false,
                    ends: [[0.0, 0.0, 0.0], [1.0, 0.0, 0.0]],
                    stops: None,
                },
                JoinBranch {
                    closed: false,
                    ends: [[1.5, 0.0, 0.0], [2.0, 0.0, 0.0]],
                    stops: None,
                },
            ],
            1e-6,
        );
        let err_open = refuse_open_chain(&gap_chains[0]).unwrap_err();
        assert!(err_open
            .detail_json
            .contains("\"brep\":\"brep-ssi-unsupported\""));
        assert!(err_open
            .detail_json
            .contains("\"reason\":\"gap-over-tol\""));

        let err_holes = closed_hole_loops(&gap_chains, None).unwrap_err();
        assert!(err_holes
            .detail_json
            .contains("\"brep\":\"brep-ssi-unsupported\""));
        assert!(err_holes
            .detail_json
            .contains("\"reason\":\"gap-over-tol\""));

        // Partial refusal by name
        let err_partial = closed_hole_loops(&[], Some("brep-ssi-tangent")).unwrap_err();
        assert!(err_partial
            .detail_json
            .contains("\"reason\":\"partial:brep-ssi-tangent\""));

        // Boundary-ended open chain: accepted by refuse_open_chain, refused as open-chain by closed_hole_loops
        let boundary_chains = join_branches(
            &[JoinBranch {
                closed: false,
                ends: [[0.0, 0.0, 0.0], [1.0, 0.0, 0.0]],
                stops: Some(["boundary".to_string(), "boundary".to_string()]),
            }],
            1e-6,
        );
        assert!(refuse_open_chain(&boundary_chains[0]).is_ok());
        let err_open_loop = closed_hole_loops(&boundary_chains, None).unwrap_err();
        assert!(err_open_loop
            .detail_json
            .contains("\"reason\":\"open-chain\""));

        // Closed loop: refused by refuse_open_chain, accepted by closed_hole_loops
        let closed_chains = join_branches(
            &[JoinBranch {
                closed: true,
                ends: [[0.0, 0.0, 0.0], [0.0, 0.0, 0.0]],
                stops: None,
            }],
            1e-6,
        );
        let err_closed = refuse_open_chain(&closed_chains[0]).unwrap_err();
        assert!(err_closed
            .detail_json
            .contains("\"reason\":\"closed-chain\""));
        assert_eq!(closed_hole_loops(&closed_chains, None).unwrap(), vec![0]);
    }
}
