//! G2 section cap planning: a tool solid whose straight edges pierce a host planar circular cap
//! at interior points so the tool's section becomes a closed inner loop of the cap.
//!
//! Matches `@forgeax/engine-modeling`'s `src/brep/section-cap.ts`.

use std::collections::{BTreeMap, BTreeSet};

use crate::brep::split::{split_edge_at, split_face_at_vertices};
use crate::brep::types::{BrepShape, Curve, Edge, Face, Surface};
use crate::brep::vec::{dot3, sub3, P3};
use crate::ops::bevel_full::BevelError;

/// One inner hole loop planned for a host circular cap.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CapHole {
    /// Side (`0` or `1`) whose edges form the hole loop.
    pub tool: usize,
    /// Edges of the tool shape in cyclic order around the hole.
    pub edges: Vec<usize>,
}

/// Planned section cap split for a union of two solids.
#[derive(Debug, Clone, PartialEq)]
pub struct SectionPlan {
    pub solids: [BrepShape; 2],
    /// Key `(side, face)` of a host cap, mapped to its inner loop.
    pub holes: BTreeMap<(usize, usize), CapHole>,
    /// Keys `(side, face)` of tool faces that the section split; the host cap and these never meet
    /// as plane pairs.
    pub pieces: BTreeSet<(usize, usize)>,
    pub cap_key: (usize, usize),
}

struct CircleCap {
    o: P3,
    x: P3,
    y: P3,
    r: f64,
}

fn circle_cap(shape: &BrepShape, face: &Face) -> Option<CircleCap> {
    if face.loops.len() != 1 {
        return None;
    }
    let lp = shape.loops.get(face.loops[0])?;
    if lp.coedges.len() != 1 {
        return None;
    }
    let co = shape.coedges.get(lp.coedges[0])?;
    let e = shape.edges.get(co.edge)?;
    if e.curve < 0 {
        return None;
    }
    let Curve::Circle { frame, radius } = shape.curves.get(e.curve as usize)? else {
        return None;
    };
    Some(CircleCap {
        o: frame.o,
        x: frame.x,
        y: frame.y,
        r: *radius,
    })
}

#[inline]
fn line_param(o: P3, d: P3, p: P3) -> f64 {
    dot3(sub3(p, o), d) / dot3(d, d)
}

#[inline]
fn vertex_p(shape: &BrepShape, v: usize) -> P3 {
    shape.vertices[v].p
}

struct Pierce {
    edge: usize,
    t: f64,
}

/// Plan the single section cap for `host` and `tool`, or `None` when the pattern does not apply.
fn plan_for(host: &BrepShape, tool: &BrepShape, host_side: usize, tol: f64) -> Option<SectionPlan> {
    let tool_side = 1 - host_side;
    for (hf, hface) in host.faces.iter().enumerate() {
        let Some(Surface::Plane { frame: hs_frame }) = host.surfaces.get(hface.surface) else {
            continue;
        };
        let Some(cap) = circle_cap(host, hface) else {
            continue;
        };
        let n = hs_frame.z;
        let signed = |p: P3| -> f64 { dot3(sub3(p, cap.o), n) };

        // Piercing edges: straight tool edges whose endpoints lie strictly on opposite sides.
        let mut pierce: Vec<Pierce> = Vec::new();
        let mut applicable = true;
        for (ei, e) in tool.edges.iter().enumerate() {
            if !applicable {
                break;
            }
            if e.curve < 0 {
                continue;
            }
            let c = &tool.curves[e.curve as usize];
            let p0 = vertex_p(tool, e.v0);
            let p1 = vertex_p(tool, e.v1);
            let s0 = signed(p0);
            let s1 = signed(p1);
            if !(s0 * s1 < 0.0 && s0.abs() > tol && s1.abs() > tol) {
                continue;
            }
            let Curve::Line { o: lo, d: ld } = *c else {
                applicable = false;
                break;
            };
            let k = s0 / (s0 - s1);
            let p: P3 = [
                p0[0] + (p1[0] - p0[0]) * k,
                p0[1] + (p1[1] - p0[1]) * k,
                p0[2] + (p1[2] - p0[2]) * k,
            ];
            let d = sub3(p, cap.o);
            let along = dot3(d, n);
            let in_plane: P3 = [
                d[0] - along * n[0],
                d[1] - along * n[1],
                d[2] - along * n[2],
            ];
            if dot3(in_plane, in_plane).sqrt() >= cap.r - tol {
                applicable = false;
                break;
            }
            pierce.push(Pierce {
                edge: ei,
                t: line_param(lo, ld, p),
            });
        }
        if !applicable || pierce.len() < 3 || tool.faces.is_empty() {
            continue;
        }

        // Split each piercing edge at its crossing; the vertex of each crossing is kept by id.
        let mut shape = tool.clone();
        let mut crossing: BTreeSet<usize> = BTreeSet::new();
        for pc in &pierce {
            let Ok(r) = split_edge_at(&shape, pc.edge, pc.t) else {
                return None;
            };
            shape = r.shape;
            crossing.insert(r.vertex);
        }

        // Chord every tool planar face that now has exactly two crossing vertices on its outer loop.
        let mut chord_edges: BTreeSet<usize> = BTreeSet::new();
        for _guard in 0..(4 * pierce.len()) {
            let mut target: Option<usize> = None;
            let mut pair: (usize, usize) = (0, 0);
            for (f, face) in shape.faces.iter().enumerate() {
                if target.is_some() {
                    break;
                }
                if !matches!(shape.surfaces.get(face.surface), Some(Surface::Plane { .. }))
                    || face.loops.len() != 1
                {
                    continue;
                }
                let lp = &shape.loops[face.loops[0]];
                let mut hits: Vec<usize> = Vec::new();
                let mut chorded = false;
                for &ci in &lp.coedges {
                    let Some(co) = shape.coedges.get(ci) else {
                        continue;
                    };
                    if chord_edges.contains(&co.edge) {
                        chorded = true;
                    }
                    let e = &shape.edges[co.edge];
                    let start = if co.reversed { e.v1 } else { e.v0 };
                    if crossing.contains(&start) {
                        hits.push(start);
                    }
                }
                if chorded || hits.is_empty() {
                    continue;
                }
                if hits.len() == 2 {
                    target = Some(f);
                    pair = (hits[0], hits[1]);
                } else {
                    return None;
                }
            }
            let Some(tf) = target else {
                break;
            };
            let Ok(r) = split_face_at_vertices(&shape, tf, pair.0, pair.1) else {
                return None;
            };
            shape = r.shape;
            chord_edges.insert(shape.edges.len() - 1);
        }
        if chord_edges.len() != pierce.len() {
            return None;
        }

        // The chords must close into one cycle through every crossing vertex.
        let chords: Vec<(usize, Edge)> = chord_edges
            .iter()
            .map(|&e| (e, shape.edges[e]))
            .collect();
        let &(first_id, first_edge) = chords.first()?;
        let mut cycle: Vec<usize> = Vec::with_capacity(chords.len());
        let mut at = first_edge.v1;
        let mut used: BTreeSet<usize> = BTreeSet::new();
        used.insert(first_id);
        cycle.push(first_id);
        while cycle.len() < chords.len() {
            let next = chords
                .iter()
                .find(|&&(id, e)| !used.contains(&id) && (e.v0 == at || e.v1 == at))?;
            used.insert(next.0);
            cycle.push(next.0);
            at = if next.1.v0 == at {
                next.1.v1
            } else {
                next.1.v0
            };
        }
        if at != first_edge.v0 {
            return None;
        }

        // Inner loops are clockwise in the cap plane.
        let pts: Vec<P3> = cycle
            .iter()
            .map(|&id| vertex_p(&shape, shape.edges[id].v0))
            .collect();
        let mut area = 0.0;
        for i in 0..pts.len() {
            let p = pts[i];
            let q = pts[(i + 1) % pts.len()];
            let pu = dot3(sub3(p, cap.o), cap.x);
            let pv = dot3(sub3(p, cap.o), cap.y);
            let qu = dot3(sub3(q, cap.o), cap.x);
            let qv = dot3(sub3(q, cap.o), cap.y);
            area += pu * qv - qu * pv;
        }
        let order = if area > 0.0 {
            let mut rev = cycle;
            rev.reverse();
            rev
        } else {
            cycle
        };

        // Pieces: tool faces that carry a chord.
        let mut pieces: BTreeSet<(usize, usize)> = BTreeSet::new();
        for (fi, face) in shape.faces.iter().enumerate() {
            let Some(&loop_idx) = face.loops.first() else {
                continue;
            };
            let Some(lp) = shape.loops.get(loop_idx) else {
                continue;
            };
            if lp
                .coedges
                .iter()
                .any(|&ci| chord_edges.contains(&shape.coedges[ci].edge))
            {
                pieces.insert((tool_side, fi));
            }
        }

        let solids = if host_side == 0 {
            [host.clone(), shape]
        } else {
            [shape, host.clone()]
        };
        let cap_key = (host_side, hf);
        let mut holes = BTreeMap::new();
        holes.insert(
            cap_key,
            CapHole {
                tool: tool_side,
                edges: order,
            },
        );
        return Some(SectionPlan {
            solids,
            holes,
            pieces,
            cap_key,
        });
    }
    None
}

/// Plan the section cap for a union of `a` and `b`. Returns `Ok(None)` when neither side has the
/// pattern, so the caller keeps its existing handling; never a partial result.
pub fn plan_section_cap(
    a: &BrepShape,
    b: &BrepShape,
    tol: f64,
) -> Result<Option<SectionPlan>, BevelError> {
    if let Some(pa) = plan_for(a, b, 0, tol) {
        return Ok(Some(pa));
    }
    Ok(plan_for(b, a, 1, tol))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::brep::build::{build_box, build_cylinder, BoxOptions, CylinderOptions};
    use crate::brep::surfaces::make_frame;
    use crate::brep::validate::validate;

    fn make_rib(origin: P3, size: P3) -> BrepShape {
        build_box(&BoxOptions {
            size,
            frame: Some(make_frame(origin, [0.0, 0.0, 1.0], Some([1.0, 0.0, 0.0]))),
            tol: Some(1e-6),
            ..Default::default()
        })
        .unwrap()
    }

    fn make_plate(radius: f64, height: f64) -> BrepShape {
        build_cylinder(&CylinderOptions {
            radius,
            height,
            tol: Some(1e-6),
            ..Default::default()
        })
        .unwrap()
    }

    #[test]
    fn plan_section_cap_splits_rib_piercing_cylinder_cap_in_both_orders() {
        let plate = make_plate(60.0, 8.0); // caps at z = -4 and z = +4
        let rib = make_rib([26.0, 0.0, 5.0], [20.0, 4.0, 10.0]); // z = 0..10 pierces z = +4 cap

        // Host first (side 0), tool second (side 1)
        let plan = plan_section_cap(&plate, &rib, 1e-6)
            .expect("ok")
            .expect("section plan");
        assert_eq!(plan.cap_key.0, 0);
        assert_eq!(plan.holes.len(), 1);
        let hole = plan.holes.get(&plan.cap_key).expect("cap hole");
        assert_eq!(hole.tool, 1);
        assert_eq!(hole.edges.len(), 4);
        // 4 side faces of the box were each split into 2 pieces = 8 pieces carrying chords.
        assert_eq!(plan.pieces.len(), 8);
        assert!(validate(&plan.solids[0]).ok);
        assert!(validate(&plan.solids[1]).ok);

        // Tool first (side 0), host second (side 1)
        let plan_rev = plan_section_cap(&rib, &plate, 1e-6)
            .expect("ok")
            .expect("reversed section plan");
        assert_eq!(plan_rev.cap_key.0, 1);
        let hole_rev = plan_rev.holes.get(&plan_rev.cap_key).expect("cap hole");
        assert_eq!(hole_rev.tool, 0);
        assert_eq!(hole_rev.edges.len(), 4);
        assert_eq!(plan_rev.pieces.len(), 8);
        assert!(validate(&plan_rev.solids[0]).ok);
        assert!(validate(&plan_rev.solids[1]).ok);
    }

    #[test]
    fn plan_section_cap_returns_none_when_pattern_does_not_apply() {
        let plate = make_plate(10.0, 8.0);

        // Box completely above the cylinder (does not pierce either cap).
        let floating = make_rib([0.0, 0.0, 20.0], [2.0, 2.0, 2.0]);
        assert!(plan_section_cap(&plate, &floating, 1e-6).unwrap().is_none());

        // Box extends outside the cap radius (piercings outside circle r=10).
        let overhang = make_rib([10.0, 0.0, 5.0], [4.0, 4.0, 6.0]);
        assert!(plan_section_cap(&plate, &overhang, 1e-6).unwrap().is_none());

        // Two boxes (no circular cap).
        let a = make_rib([0.0, 0.0, 0.0], [4.0, 4.0, 4.0]);
        let b = make_rib([0.0, 0.0, 2.0], [2.0, 2.0, 4.0]);
        assert!(plan_section_cap(&a, &b, 1e-6).unwrap().is_none());
    }
}
