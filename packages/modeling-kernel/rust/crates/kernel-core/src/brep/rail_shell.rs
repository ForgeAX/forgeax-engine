//! Shared rail-shell assembly for `loft` and `sweep` (`place_on_frame`, `build_rail_shell`),
//! matching `@forgeax/engine-modeling`'s `src/brep/rail-shell.ts` verbatim.

use std::collections::BTreeMap;

use crate::brep::assembler::{LoopEdge, ShapeAssembler};
use crate::brep::types::{
    brep_fail, BrepDetailCode, BrepShape, Curve, Frame, PCurve, Surface, BREP_LIMITS_FACES,
};
use crate::brep::vec::{dist3, P2, P3};
use crate::nurbs::algebra::transpose_surface;
use crate::nurbs::basis::domain;
use crate::nurbs::construct::{interpolate, loft_surface};
use crate::nurbs::types::{InterpolateOptions, LoftSurfaceOptions, NurbsCurve};
use crate::ops::bevel_full::BevelError;

/// The point of the frame's plane at local coordinates `(x, y)`.
#[inline]
pub fn place_on_frame(frame: &Frame, p: P2) -> P3 {
    [
        frame.o[0] + frame.x[0] * p[0] + frame.y[0] * p[1],
        frame.o[1] + frame.x[1] * p[0] + frame.y[1] * p[1],
        frame.o[2] + frame.x[2] * p[0] + frame.y[2] * p[1],
    ]
}

/// Inputs to [`build_rail_shell`].
pub struct RailShellInput {
    pub asm: ShapeAssembler,
    /// `station_profiles[station][ring][vertex]`: corresponding polygon rings at every station.
    pub station_profiles: Vec<Vec<Vec<P3>>>,
    pub start_frame: Frame,
    pub end_frame: Frame,
    /// Strictly increasing rail parameters from `0` to `1`, one per station.
    pub station_params: Vec<f64>,
    /// Rail degree through the stations (`1` gives ruled walls).
    pub path_degree: usize,
    /// Station `0` and the last station coincide: no caps.
    pub closed: bool,
    pub label: String,
    pub role: Option<String>,
}

/// Shared by `sweep` and `loft`: NURBS rails through corresponding ring vertices, ruled degree-1
/// walls between neighbouring rails, and planar caps on the first and last station (omitted when
/// `closed`).
pub fn build_rail_shell(input: RailShellInput) -> Result<BrepShape, BevelError> {
    let RailShellInput {
        mut asm,
        station_profiles,
        start_frame,
        end_frame,
        station_params,
        path_degree,
        closed,
        label,
        role,
    } = input;
    let role_str = role.as_deref().unwrap_or("");

    let ring_count = station_profiles[0].len();
    let ring_sizes: Vec<usize> = station_profiles[0].iter().map(Vec::len).collect();
    let last_idx = station_profiles.len() - 1;

    let mut profile_edges: [Vec<Vec<usize>>; 2] = [Vec::new(), Vec::new()];
    for (slot, &station_idx) in [0usize, last_idx].iter().enumerate() {
        let station = &station_profiles[station_idx];
        let mut rings_edges: Vec<Vec<usize>> = Vec::with_capacity(ring_count);
        for (ri, ring) in station.iter().enumerate() {
            let count = ring_sizes[ri];
            let mut edges = Vec::with_capacity(count);
            for i in 0..count {
                let next = ring[(i + 1) % count];
                edges.push(asm.line(ring[i], next).edge);
            }
            rings_edges.push(edges);
        }
        profile_edges[slot] = rings_edges;
    }

    let mut rail_curves: Vec<Vec<NurbsCurve>> = Vec::with_capacity(ring_count);
    for (ri, &count) in ring_sizes.iter().enumerate() {
        let mut ring_rails: Vec<NurbsCurve> = Vec::with_capacity(count);
        for pi in 0..count {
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
        rail_curves.push(ring_rails);
    }

    let mut faces: Vec<usize> = Vec::new();
    let mut seam_edges: BTreeMap<(usize, usize), usize> = BTreeMap::new();
    let mut seam_edge = |asm: &mut ShapeAssembler, ri: usize, pi: usize| -> usize {
        if let Some(&known) = seam_edges.get(&(ri, pi)) {
            return known;
        }
        let rail = &rail_curves[ri][pi];
        let curve = asm.curve(Curve::Nurbs(rail.clone()));
        let (lo, hi) = domain(rail);
        let edge = asm.edge(curve, lo, hi);
        seam_edges.insert((ri, pi), edge);
        edge
    };

    for (ri, &count) in ring_sizes.iter().enumerate() {
        for i in 0..count {
            let next = (i + 1) % count;
            let rail_i = &rail_curves[ri][i];
            let rail_next = &rail_curves[ri][next];
            let ruled = loft_surface(
                &[rail_i.clone(), rail_next.clone()],
                &LoftSurfaceOptions {
                    degree: Some(1),
                    parametrization: None,
                    parameters: Some(vec![0.0, 1.0]),
                },
            )?;
            let surface_id = asm.surface(Surface::Nurbs(transpose_surface(&ruled)));

            let (rail_lo, rail_hi) = domain(rail_i);
            let (rail_next_lo, rail_next_hi) = domain(rail_next);
            let bottom_length = dist3(
                station_profiles[0][ri][i],
                station_profiles[0][ri][next],
            );
            let top_length = dist3(
                station_profiles[last_idx][ri][i],
                station_profiles[last_idx][ri][next],
            );

            let bottom = LoopEdge::with_pcurve(
                profile_edges[0][ri][i],
                PCurve::Line {
                    o: [0.0, rail_lo],
                    d: [(rail_hi - rail_lo) / bottom_length, 0.0],
                },
            );
            let right = LoopEdge::with_pcurve(
                seam_edge(&mut asm, ri, next),
                PCurve::Line {
                    o: [1.0, rail_next_lo],
                    d: [0.0, rail_next_hi - rail_next_lo],
                },
            );
            let top = LoopEdge::with_pcurve(
                profile_edges[1][ri][i],
                PCurve::Line {
                    o: [0.0, rail_hi],
                    d: [(rail_hi - rail_lo) / top_length, 0.0],
                },
            );
            let left = LoopEdge::with_pcurve(
                seam_edge(&mut asm, ri, i),
                PCurve::Line {
                    o: [0.0, rail_lo],
                    d: [0.0, rail_hi - rail_lo],
                },
            );
            let lp = asm.add_loop(surface_id, &[bottom, right, top, left], true)?;
            faces.push(asm.face(
                surface_id,
                vec![lp],
                false,
                format!("{label}.wall{ri}.{i}"),
                role_str,
            ));
        }
    }

    if !closed {
        for &(station_idx, slot, frame, cap_name) in &[
            (0usize, 0usize, start_frame, "start"),
            (last_idx, 1usize, end_frame, "end"),
        ] {
            let section_len = station_profiles[station_idx].len();
            let surface_id = asm.surface(Surface::Plane { frame });
            let mut loops = Vec::with_capacity(section_len);
            for ri in 0..section_len {
                let specs: Vec<LoopEdge> = profile_edges[slot][ri]
                    .iter()
                    .map(|&edge| LoopEdge::new(edge))
                    .collect();
                let lp = asm.add_loop(surface_id, &specs, ri == 0)?;
                loops.push(lp);
            }
            faces.push(asm.face(
                surface_id,
                loops,
                station_idx == 0,
                format!("{label}.{cap_name}"),
                role_str,
            ));
        }
    }

    if faces.len() > BREP_LIMITS_FACES {
        return brep_fail(
            BrepDetailCode::BadArgument,
            "a shell below the B-rep face limit",
            Some("\"reason\":\"brep-limit\""),
        );
    }
    asm.shell(faces);
    asm.finish()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::brep::measure::measure;
    use crate::brep::tolerance::ToleranceOptions;
    use crate::brep::validate::validate;

    #[test]
    fn rail_shell_builds_valid_ruled_frustum() {
        let f0 = Frame {
            o: [0.0, 0.0, 0.0],
            x: [1.0, 0.0, 0.0],
            y: [0.0, 1.0, 0.0],
            z: [0.0, 0.0, 1.0],
        };
        let f1 = Frame {
            o: [0.0, 0.0, 3.0],
            ..f0
        };
        let r0: Vec<P3> = [[0.0, 0.0], [4.0, 0.0], [4.0, 4.0], [0.0, 4.0]]
            .iter()
            .map(|&p| place_on_frame(&f0, p))
            .collect();
        let r1: Vec<P3> = [[1.0, 1.0], [3.0, 1.0], [3.0, 3.0], [1.0, 3.0]]
            .iter()
            .map(|&p| place_on_frame(&f1, p))
            .collect();
        let asm = ShapeAssembler::create(6.0, ToleranceOptions::default()).unwrap();
        let shape = build_rail_shell(RailShellInput {
            asm,
            station_profiles: vec![vec![r0], vec![r1]],
            start_frame: f0,
            end_frame: f1,
            station_params: vec![0.0, 1.0],
            path_degree: 1,
            closed: false,
            label: "frustum".into(),
            role: Some("body".into()),
        })
        .unwrap();
        let report = validate(&shape);
        assert!(report.ok, "issues: {:?}", report.issues);
        assert_eq!(shape.faces.len(), 6);
        assert_eq!(shape.faces[0].label, "frustum.wall0.0");
        assert_eq!(shape.faces[0].role, "body");
        assert_eq!(shape.faces[4].label, "frustum.start");
        assert_eq!(shape.faces[5].label, "frustum.end");
        // Frustum of 4x4 -> 2x2 over h=3 has volume (3/3)*(16 + 8 + 4) = 28
        let m = measure(&shape).unwrap();
        assert!((m.volume - 28.0).abs() < 1e-8);
    }
}
