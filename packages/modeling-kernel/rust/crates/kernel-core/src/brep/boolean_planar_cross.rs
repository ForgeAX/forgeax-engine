//! Closed planar crossing solid booleans (union, difference, intersection) on all-planar solids
//! and planar solids carrying cylindrical through-holes.
//!
//! Matches `@forgeax/engine-modeling`'s `src/brep/boolean-planar-cross.ts`.

use std::collections::BTreeMap;

use crate::brep::adjacency::group_members;
use crate::brep::assembler::{Copier, LoopEdge, ShapeAssembler};
use crate::brep::planar_cross_merge::{
    carried_holes, clear_of_faces, component_count, containing_faces, cut_holes_into_polygons,
    holds_circle, interior_point, locate_by_ray, merge_coplanar_cells, CarriedHoles,
    CircleContainment, KeptCell, RayFace, RayLocation,
};
use crate::brep::planar_section::section_polygon;
use crate::brep::tolerance::ToleranceOptions;
use crate::brep::types::{
    brep_fail, json_quote, BrepDetailCode, BrepShape, Curve, Face, Frame, Surface,
};
use crate::brep::vec::{centroid, cross3, dist3, dot3, len3, sub3, unit3, P3};
use crate::ops::bevel_full::BevelError;

/// Solid boolean operation kind shared across exact B-Rep boolean stages.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum BooleanOp {
    Union,
    Difference,
    Intersection,
}

impl BooleanOp {
    /// Wire/diagnostic string matching `@forgeax/engine-modeling`'s `BooleanOp` union.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Union => "union",
            Self::Difference => "difference",
            Self::Intersection => "intersect",
        }
    }
}

struct FacePolygon<'a> {
    index: usize,
    face: &'a Face,
    frame: Frame,
    points: Vec<P3>,
    holes: Vec<Vec<P3>>,
}

fn refuse<T>(reason: &str, extra_json: Option<&str>) -> Result<T, BevelError> {
    let mut fields = format!(
        "\"reason\":{}",
        json_quote(&format!("planar-cross-{reason}"))
    );
    if let Some(extra) = extra_json {
        let trimmed = extra.trim();
        if !trimmed.is_empty() {
            fields.push(',');
            fields.push_str(trimmed);
        }
    }
    brep_fail(
        BrepDetailCode::SsiUnsupported,
        "a closed planar crossing boolean",
        Some(&fields),
    )
}

#[inline]
fn outward(face: &Face, frame: &Frame) -> P3 {
    if face.reversed {
        [-frame.z[0], -frame.z[1], -frame.z[2]]
    } else {
        frame.z
    }
}

/// True when every face of both input solids lies on a planar surface.
pub fn has_only_planar_faces(solids: [&BrepShape; 2]) -> bool {
    solids.iter().all(|shape| {
        shape
            .faces
            .iter()
            .all(|face| matches!(shape.surfaces.get(face.surface), Some(Surface::Plane { .. })))
    })
}

fn loop_points(shape: &BrepShape, loop_index: usize, face: usize) -> Result<Vec<P3>, BevelError> {
    let Some(lp) = shape.loops.get(loop_index) else {
        return refuse("face-loop", Some(&format!("\"face\":{face}")));
    };
    if lp.coedges.len() < 3 {
        return refuse("face-loop", Some(&format!("\"face\":{face}")));
    }
    let mut points: Vec<P3> = Vec::with_capacity(lp.coedges.len());
    for &ci in &lp.coedges {
        let coedge = shape.coedges.get(ci);
        let edge = coedge.and_then(|c| shape.edges.get(c.edge));
        let curve = edge.and_then(|e| {
            if e.curve < 0 {
                None
            } else {
                shape.curves.get(e.curve as usize)
            }
        });
        let (Some(co), Some(ed), Some(Curve::Line { .. })) = (coedge, edge, curve) else {
            return refuse("curved-boundary", Some(&format!("\"face\":{face}")));
        };
        let vid = if co.reversed { ed.v1 } else { ed.v0 };
        let Some(vertex) = shape.vertices.get(vid) else {
            return refuse("boundary-vertex", Some(&format!("\"face\":{face}")));
        };
        points.push(vertex.p);
    }
    Ok(points)
}

fn polygons<'a>(
    shape: &'a BrepShape,
    carry: Option<&CarriedHoles>,
) -> Result<Vec<FacePolygon<'a>>, BevelError> {
    let mut out: Vec<FacePolygon<'a>> = Vec::with_capacity(shape.faces.len());
    for (fi, face) in shape.faces.iter().enumerate() {
        if carry.is_some_and(|c| c.lateral_faces.contains(&fi)) {
            continue;
        }
        let Some(Surface::Plane { frame }) = shape.surfaces.get(face.surface) else {
            return refuse("non-planar-input", Some(&format!("\"face\":{fi}")));
        };
        let Some(&outer_index) = face.loops.first() else {
            return refuse("face-loop", Some(&format!("\"face\":{fi}")));
        };
        if !shape.loops.get(outer_index).is_some_and(|l| l.outer) {
            return refuse("face-loop", Some(&format!("\"face\":{fi}")));
        }
        let points = loop_points(shape, outer_index, fi)?;
        let mut holes: Vec<Vec<P3>> = Vec::new();
        for &inner in &face.loops[1..] {
            if carry.is_some_and(|c| c.hole_loops.contains(&inner)) {
                continue;
            }
            if !shape.loops.get(inner).is_some_and(|l| !l.outer) {
                return refuse("face-loop", Some(&format!("\"face\":{fi}")));
            }
            let ring = loop_points(shape, inner, fi)?;
            holes.push(ring);
        }
        out.push(FacePolygon {
            index: fi,
            face,
            frame: *frame,
            points,
            holes,
        });
    }
    Ok(out)
}

fn convex(shape: &BrepShape, faces: &[FacePolygon<'_>], tol: f64) -> bool {
    for face in faces {
        if !face.holes.is_empty() {
            return false;
        }
        let n = outward(face.face, &face.frame);
        for v in &shape.vertices {
            if dot3(sub3(v.p, face.frame.o), n) > tol {
                return false;
            }
        }
        let m = face.points.len();
        for i in 0..m {
            let a = face.points[i];
            let b = face.points[(i + 1) % m];
            let c = face.points[(i + 2) % m];
            let turn = dot3(cross3(sub3(b, a), sub3(c, b)), face.frame.z);
            if turn < -tol * 1.0_f64.max(dist3(a, b)).max(dist3(b, c)) {
                return false;
            }
        }
    }
    true
}

fn split_against(
    polygon: &[P3],
    faces: &[FacePolygon<'_>],
    tol: f64,
) -> Result<Vec<Vec<P3>>, BevelError> {
    let mut pieces: Vec<Vec<P3>> = vec![polygon.to_vec()];
    let mut planes: Vec<Frame> = Vec::new();
    for face in faces {
        let known = planes.iter().any(|plane| {
            dot3(sub3(face.frame.o, plane.o), plane.z).abs() <= tol
                && 1.0 - dot3(face.frame.z, plane.z).abs() <= tol * tol
        });
        if !known {
            planes.push(face.frame);
        }
    }
    for plane in &planes {
        let mut next: Vec<Vec<P3>> = Vec::with_capacity(pieces.len());
        for piece in pieces {
            match section_polygon(&piece, plane, tol)? {
                None => next.push(piece),
                Some(split) => next.extend(split),
            }
        }
        pieces = next;
    }
    Ok(pieces)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Location {
    Inside,
    Outside,
    On,
}

fn locate(point: P3, faces: &[FacePolygon<'_>], tol: f64) -> Location {
    let mut maximum = f64::NEG_INFINITY;
    for face in faces {
        let d = dot3(sub3(point, face.frame.o), outward(face.face, &face.frame));
        if d > maximum {
            maximum = d;
        }
    }
    if maximum > tol {
        Location::Outside
    } else if maximum >= -tol {
        Location::On
    } else {
        Location::Inside
    }
}

fn non_degenerate(points: &[P3], tol: f64) -> bool {
    if points.len() < 3 {
        return false;
    }
    let mut area: P3 = [0.0, 0.0, 0.0];
    let origin = points[0];
    for i in 1..(points.len() - 1) {
        let wedge = cross3(sub3(points[i], origin), sub3(points[i + 1], origin));
        area = [area[0] + wedge[0], area[1] + wedge[1], area[2] + wedge[2]];
    }
    len3(area) > tol * tol
}

/// Orientation of a coplanar piece against the face of the other solid it lies on: `Some(true)`
/// when both outward normals agree, `Some(false)` when they oppose, `None` when no face holds the
/// piece or the faces there disagree.
fn same_orientation(
    polygon: &[P3],
    probe: P3,
    source: &FacePolygon<'_>,
    others: &[RayFace],
    tol: f64,
) -> Option<bool> {
    let hosts = containing_faces(polygon, probe, others, tol);
    if hosts.is_empty() {
        return None;
    }
    let own = outward(source.face, &source.frame);
    let mut saw_true = false;
    let mut saw_false = false;
    for host in hosts {
        if dot3(own, host.outward) > 0.0 {
            saw_true = true;
        } else {
            saw_false = true;
        }
    }
    if saw_true && saw_false {
        None
    } else {
        Some(saw_true)
    }
}

/// Regularized rule for a piece on the other solid's boundary. Both solids carry the piece, so only
/// the first solid's copy can be kept: union and intersection keep it when the outward normals
/// agree (the surface bounds both and remains a boundary) and drop both copies when they oppose
/// (the contact is interior to the union, absent from the intersection); difference keeps the
/// first solid's copy exactly when they oppose, since it subtracts the complement's flipped
/// boundary.
#[inline]
fn keep_on_boundary(op: BooleanOp, side: usize, same: bool) -> bool {
    if side == 1 {
        return false;
    }
    match op {
        BooleanOp::Difference => !same,
        BooleanOp::Union | BooleanOp::Intersection => same,
    }
}

#[inline]
fn keep_for(op: BooleanOp, side: usize, inside: bool) -> bool {
    match op {
        BooleanOp::Union => !inside,
        BooleanOp::Intersection => inside,
        BooleanOp::Difference => {
            if side == 0 {
                !inside
            } else {
                inside
            }
        }
    }
}

/// True when an undirected edge bounds more than two result faces: solids that meet only along it.
fn overused_edge(rings: &[Vec<&[usize]>]) -> bool {
    let mut uses: BTreeMap<(usize, usize), usize> = BTreeMap::new();
    for face in rings {
        for ring in face {
            let n = ring.len();
            for i in 0..n {
                let a = ring[i];
                let b = ring[(i + 1) % n];
                let key = if a < b { (a, b) } else { (b, a) };
                let entry = uses.entry(key).or_insert(0);
                *entry += 1;
                if *entry > 2 {
                    return true;
                }
            }
        }
    }
    false
}

/// Closed planar crossing boolean of two all-planar solids (`Union`, `Difference`, or `Intersection`).
pub fn boolean_planar_cross(
    solids: [&BrepShape; 2],
    tol: f64,
    op: BooleanOp,
) -> Result<BrepShape, BevelError> {
    let first = polygons(solids[0], None)?;
    let second = polygons(solids[1], None)?;
    cross_polygons(solids, [first, second], [None, None], tol, op)
}

/// The planar crossing for one solid with drilled through-holes (circle cap loops and cylinder
/// walls) and one all-planar solid that stays clear of every hole. Hole walls pass through whole
/// and each circle loop stays a circle loop of the cap region that contains it. Returns `None`
/// when the pair is outside that scope.
pub fn boolean_planar_cross_carrying_holes(
    solids: [&BrepShape; 2],
    tol: f64,
    op: BooleanOp,
) -> Option<Result<BrepShape, BevelError>> {
    let curved0 = solids[0]
        .faces
        .iter()
        .any(|f| !matches!(solids[0].surfaces.get(f.surface), Some(Surface::Plane { .. })));
    let curved1 = solids[1]
        .faces
        .iter()
        .any(|f| !matches!(solids[1].surfaces.get(f.surface), Some(Surface::Plane { .. })));
    if curved0 == curved1 {
        return None;
    }
    let holed: usize = if curved0 { 0 } else { 1 };
    let carried = carried_holes(solids[holed])?;
    if carried.laterals.is_empty() {
        return None;
    }
    let plain = polygons(solids[1 - holed], None).ok()?;
    let rings: Vec<&[P3]> = plain
        .iter()
        .flat_map(|f| {
            std::iter::once(f.points.as_slice()).chain(f.holes.iter().map(Vec::as_slice))
        })
        .collect();
    if !carried
        .laterals
        .iter()
        .all(|lateral| clear_of_faces(lateral, &rings, tol))
    {
        return None;
    }
    let own = polygons(solids[holed], Some(&carried)).ok()?;
    let (faces, carry) = if holed == 0 {
        ([own, plain], [Some(carried), None])
    } else {
        ([plain, own], [None, Some(carried)])
    };
    Some(cross_polygons(solids, faces, carry, tol, op))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum HolePlacement {
    Touching,
    Outside,
    Home(usize),
}

fn edge_between(
    asm: &mut ShapeAssembler,
    edges: &mut BTreeMap<(usize, usize), usize>,
    vertices: &BTreeMap<usize, P3>,
    va: usize,
    vb: usize,
) -> usize {
    let key = if va < vb { (va, vb) } else { (vb, va) };
    if let Some(&known) = edges.get(&key) {
        return known;
    }
    let pa = vertices[&va];
    let pb = vertices[&vb];
    let curve = asm.curve(Curve::Line {
        o: pa,
        d: unit3(sub3(pb, pa)),
    });
    let edge = asm.edge(curve, 0.0, dist3(pa, pb));
    edges.insert(key, edge);
    edge
}

fn ring_loop(
    asm: &mut ShapeAssembler,
    edges: &mut BTreeMap<(usize, usize), usize>,
    vertices: &BTreeMap<usize, P3>,
    surface_id: usize,
    ring: &[usize],
    outer: bool,
) -> Result<usize, BevelError> {
    let n = ring.len();
    let mut loop_edges = Vec::with_capacity(n);
    for i in 0..n {
        let e = edge_between(asm, edges, vertices, ring[i], ring[(i + 1) % n]);
        loop_edges.push(LoopEdge::new(e));
    }
    asm.add_loop(surface_id, &loop_edges, outer)
}

fn cross_polygons(
    solids: [&BrepShape; 2],
    faces: [Vec<FacePolygon<'_>>; 2],
    carry: [Option<CarriedHoles>; 2],
    tol: f64,
    op: BooleanOp,
) -> Result<BrepShape, BevelError> {
    let is_convex = [
        convex(solids[0], &faces[0], tol),
        convex(solids[1], &faces[1], tol),
    ];
    let ray_faces: [Vec<RayFace>; 2] = [
        faces[0]
            .iter()
            .map(|f| RayFace {
                points: f.points.clone(),
                holes: f.holes.clone(),
                origin: f.frame.o,
                outward: outward(f.face, &f.frame),
            })
            .collect(),
        faces[1]
            .iter()
            .map(|f| RayFace {
                points: f.points.clone(),
                holes: f.holes.clone(),
                origin: f.frame.o,
                outward: outward(f.face, &f.frame),
            })
            .collect(),
    ];

    let mut diagonal = 0.0_f64;
    for shape in solids {
        for vertex in &shape.vertices {
            diagonal = diagonal.max(len3(vertex.p));
        }
    }
    let mut asm = ShapeAssembler::create(
        diagonal.max(1.0),
        ToleranceOptions {
            tol: Some(tol),
            max_tol: Some(solids[0].max_tol.max(solids[1].max_tol).max(tol)),
        },
    )?;

    let mut copied_surfaces: [BTreeMap<usize, usize>; 2] = [BTreeMap::new(), BTreeMap::new()];
    let mut edges: BTreeMap<(usize, usize), usize> = BTreeMap::new();
    let mut vertices: BTreeMap<usize, P3> = BTreeMap::new();
    let mut result_faces: Vec<usize> = Vec::new();

    let mut kept: Vec<KeptCell> = Vec::new();
    // Each group records `(side, face_polygon_idx)` into `faces[side]`.
    let mut groups: Vec<(usize, usize)> = Vec::new();

    for side in 0..2 {
        let other = 1 - side;
        for (fi, source_face) in faces[side].iter().enumerate() {
            let parts = if source_face.holes.is_empty() {
                vec![source_face.points.clone()]
            } else {
                let Some(bridged) = cut_holes_into_polygons(
                    &source_face.points,
                    &source_face.holes,
                    source_face.frame.z,
                    tol,
                ) else {
                    return refuse(
                        "hole-bridge",
                        Some(&format!("\"side\":{side},\"face\":{fi}")),
                    );
                };
                bridged
            };

            let mut pieces: Vec<Vec<P3>> = Vec::new();
            for part in &parts {
                let split = split_against(part, &faces[other], tol)?;
                pieces.extend(split);
            }

            let group = groups.len();
            groups.push((side, fi));
            for polygon in &pieces {
                if !non_degenerate(polygon, tol) {
                    return refuse(
                        "area-below-tolerance",
                        Some(&format!("\"side\":{side},\"face\":{fi}")),
                    );
                }
                let probe = if is_convex[other] {
                    Some(centroid(polygon))
                } else {
                    interior_point(polygon, source_face.frame.z)
                };
                let Some(probe) = probe else {
                    return refuse(
                        "area-below-tolerance",
                        Some(&format!("\"side\":{side},\"face\":{fi}")),
                    );
                };
                let location = if is_convex[other] {
                    match locate(probe, &faces[other], tol) {
                        Location::Inside => RayLocation::Inside,
                        Location::Outside => RayLocation::Outside,
                        Location::On => RayLocation::On,
                    }
                } else {
                    locate_by_ray(probe, &ray_faces[other], tol)
                };
                let keep = match location {
                    RayLocation::Ambiguous => {
                        return refuse(
                            "ray-ambiguous",
                            Some(&format!("\"side\":{side},\"face\":{fi}")),
                        );
                    }
                    RayLocation::On => {
                        let Some(same) =
                            same_orientation(polygon, probe, source_face, &ray_faces[other], tol)
                        else {
                            return refuse(
                                "coplanar-or-tolerance-contact",
                                Some(&format!("\"side\":{side},\"face\":{fi}")),
                            );
                        };
                        keep_on_boundary(op, side, same)
                    }
                    RayLocation::Inside => keep_for(op, side, true),
                    RayLocation::Outside => keep_for(op, side, false),
                };
                if keep {
                    let ring: Vec<usize> = polygon
                        .iter()
                        .map(|&p| {
                            let id = asm.vertex(p);
                            vertices.entry(id).or_insert(p);
                            id
                        })
                        .collect();
                    kept.push(KeptCell { group, ring });
                }
            }
        }
    }

    let regions = merge_coplanar_cells(
        &kept,
        |id| vertices[&id],
        |group| {
            let (side, fi) = groups[group];
            faces[side][fi].frame.z
        },
    );
    if regions.is_empty() {
        return refuse(
            "empty-result",
            Some(&format!("\"operation\":{}", json_quote(op.as_str()))),
        );
    }

    let rings: Vec<Vec<&[usize]>> = regions
        .iter()
        .map(|region| {
            let mut r = Vec::with_capacity(1 + region.holes.len());
            r.push(region.outer.as_slice());
            for h in &region.holes {
                r.push(h.as_slice());
            }
            r
        })
        .collect();
    if overused_edge(&rings) {
        return refuse(
            "non-manifold-contact",
            Some(&format!("\"operation\":{}", json_quote(op.as_str()))),
        );
    }
    if component_count(&rings) != 1 {
        return refuse(
            "multi-component-result",
            Some(&format!("\"operation\":{}", json_quote(op.as_str()))),
        );
    }

    let mut copiers = [Copier::new(solids[0]), Copier::new(solids[1])];
    let mut circle_loops: BTreeMap<usize, Vec<usize>> = BTreeMap::new();

    for side in 0..2 {
        let Some(carried) = carry[side].as_ref() else {
            continue;
        };
        let other = 1 - side;
        let mut placed: Vec<HolePlacement> = Vec::with_capacity(carried.holes.len());
        for hole in &carried.holes {
            // clear_of_faces kept every bounded chord of the other solid off this circle, so each
            // merged region of the cap holds the whole circle or none of it; Touching means failure.
            let mut home = HolePlacement::Outside;
            for (r, region) in regions.iter().enumerate() {
                let (s, fi) = groups[region.group];
                let source = &faces[s][fi];
                if s != side || source.index != hole.face {
                    continue;
                }
                let mut ring_points: Vec<Vec<P3>> = Vec::with_capacity(1 + region.holes.len());
                ring_points.push(region.outer.iter().map(|&id| vertices[&id]).collect());
                for h in &region.holes {
                    ring_points.push(h.iter().map(|&id| vertices[&id]).collect());
                }
                match holds_circle(&ring_points, hole, source.frame.z, tol) {
                    CircleContainment::Touching => {
                        home = HolePlacement::Touching;
                        break;
                    }
                    CircleContainment::Inside => {
                        home = HolePlacement::Home(r);
                    }
                    CircleContainment::Outside => {}
                }
            }
            placed.push(home);
        }
        if placed.contains(&HolePlacement::Touching) {
            return refuse("circle-hole-contact", Some(&format!("\"side\":{side}")));
        }

        for (li, lateral) in carried.laterals.iter().enumerate() {
            let loc = if is_convex[other] {
                match locate(lateral.probe, &faces[other], tol) {
                    Location::Inside => RayLocation::Inside,
                    Location::Outside => RayLocation::Outside,
                    Location::On => RayLocation::On,
                }
            } else {
                locate_by_ray(lateral.probe, &ray_faces[other], tol)
            };
            let inside = match loc {
                RayLocation::Inside => true,
                RayLocation::Outside => false,
                RayLocation::On | RayLocation::Ambiguous => {
                    return refuse(
                        "circle-hole-contact",
                        Some(&format!("\"side\":{side},\"face\":{}", lateral.face)),
                    );
                }
            };
            let keep_wall = keep_for(op, side, inside);
            let inconsistent = carried
                .holes
                .iter()
                .enumerate()
                .filter(|(_, hole)| hole.lateral == li)
                .any(|(h, _)| matches!(placed[h], HolePlacement::Home(_)) != keep_wall);
            if inconsistent {
                return refuse(
                    "circle-hole-inconsistent",
                    Some(&format!("\"side\":{side},\"face\":{}", lateral.face)),
                );
            }
            if !keep_wall {
                continue;
            }
            let wall = &solids[side].faces[lateral.face];
            let surface_id = copiers[side].surface(&mut asm, wall.surface);
            let mut loops: Vec<usize> = Vec::with_capacity(wall.loops.len());
            for &l in &wall.loops {
                let loop_edges = copiers[side].loop_edges(&mut asm, l, false);
                match asm.add_loop(surface_id, &loop_edges, true) {
                    Ok(id) => loops.push(id),
                    Err(err) => {
                        return refuse(
                            "loop-assembly",
                            Some(&format!(
                                "\"face\":{},\"cause\":{}",
                                lateral.face, err.detail_json
                            )),
                        );
                    }
                }
            }
            let reversed = if side == 1 && op == BooleanOp::Difference {
                !wall.reversed
            } else {
                wall.reversed
            };
            result_faces.push(asm.face(
                surface_id,
                loops,
                reversed,
                wall.label.clone(),
                wall.role.clone(),
            ));
        }

        for (h, hole) in carried.holes.iter().enumerate() {
            if let HolePlacement::Home(home) = placed[h] {
                group_members(&mut circle_loops, home).push(hole.loop_idx);
            }
        }
    }

    for (r, region) in regions.iter().enumerate() {
        let (side, fi) = groups[region.group];
        let source = &faces[side][fi];
        let surface_id = if let Some(&id) = copied_surfaces[side].get(&source.face.surface) {
            id
        } else {
            let id = asm.surface(Surface::Plane {
                frame: source.frame,
            });
            copied_surfaces[side].insert(source.face.surface, id);
            id
        };

        let outer = match ring_loop(&mut asm, &mut edges, &vertices, surface_id, &region.outer, true)
        {
            Ok(id) => id,
            Err(err) => {
                return refuse(
                    "loop-assembly",
                    Some(&format!(
                        "\"group\":{},\"cause\":{}",
                        region.group, err.detail_json
                    )),
                );
            }
        };
        let mut loops = vec![outer];
        for hole in &region.holes {
            match ring_loop(&mut asm, &mut edges, &vertices, surface_id, hole, false) {
                Ok(id) => loops.push(id),
                Err(err) => {
                    return refuse(
                        "loop-assembly",
                        Some(&format!(
                            "\"group\":{},\"cause\":{}",
                            region.group, err.detail_json
                        )),
                    );
                }
            }
        }
        if let Some(circles) = circle_loops.get(&r) {
            for &circle in circles {
                let loop_edges = copiers[side].loop_edges(&mut asm, circle, false);
                match asm.add_loop(surface_id, &loop_edges, false) {
                    Ok(id) => loops.push(id),
                    Err(err) => {
                        return refuse(
                            "loop-assembly",
                            Some(&format!(
                                "\"group\":{},\"cause\":{}",
                                region.group, err.detail_json
                            )),
                        );
                    }
                }
            }
        }
        let reversed = if side == 1 && op == BooleanOp::Difference {
            !source.face.reversed
        } else {
            source.face.reversed
        };
        result_faces.push(asm.face(
            surface_id,
            loops,
            reversed,
            source.face.label.clone(),
            source.face.role.clone(),
        ));
    }

    asm.shell(result_faces);
    asm.finish()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::brep::build::{
        build_box, build_cylinder, build_extrude, BoxOptions, CylinderOptions, ExtrudeOptions,
    };
    use crate::brep::measure::measure;
    use crate::brep::surfaces::make_frame;
    use crate::brep::validate::validate;
    use crate::brep::vec::{PI, TWO_PI};

    fn block(size: P3, centre: P3) -> BrepShape {
        build_box(&BoxOptions {
            size,
            frame: Some(make_frame(centre, [0.0, 0.0, 1.0], Some([1.0, 0.0, 0.0]))),
            tol: Some(1e-8),
            ..Default::default()
        })
        .unwrap()
    }

    fn assert_rel_close(actual: f64, expected: f64, rel_tol: f64) {
        let err = (actual - expected).abs() / expected.abs().max(1.0);
        assert!(
            err < rel_tol,
            "actual={actual}, expected={expected}, rel_err={err}"
        );
    }

    /// Build a centered box `[sx, sy, sz]` with one vertical circular through-hole of radius `r`
    /// centered at `(hx, hy)` directly via `ShapeAssembler`, validated with `validate()`.
    fn build_drilled_plate(sx: f64, sy: f64, sz: f64, hx: f64, hy: f64, r: f64) -> BrepShape {
        let tol = 1e-8;
        let x0 = -sx * 0.5;
        let x1 = sx * 0.5;
        let y0 = -sy * 0.5;
        let y1 = sy * 0.5;
        let z0 = -sz * 0.5;
        let z1 = sz * 0.5;

        let mut asm = ShapeAssembler::create(
            sx.max(sy).max(sz) * 2.0,
            ToleranceOptions {
                tol: Some(tol),
                max_tol: Some(1e-4),
            },
        )
        .unwrap();

        // 8 box corners
        let p000 = [x0, y0, z0];
        let p100 = [x1, y0, z0];
        let p110 = [x1, y1, z0];
        let p010 = [x0, y1, z0];
        let p001 = [x0, y0, z1];
        let p101 = [x1, y0, z1];
        let p111 = [x1, y1, z1];
        let p011 = [x0, y1, z1];

        // 4 side faces of the plate
        let f_px = asm
            .planar_face(&[p100, p110, p111, p101], [1.0, 0.0, 0.0], "plate.px")
            .unwrap();
        let f_nx = asm
            .planar_face(&[p000, p001, p011, p010], [-1.0, 0.0, 0.0], "plate.nx")
            .unwrap();
        let f_py = asm
            .planar_face(&[p010, p011, p111, p110], [0.0, 1.0, 0.0], "plate.py")
            .unwrap();
        let f_ny = asm
            .planar_face(&[p000, p100, p101, p001], [0.0, -1.0, 0.0], "plate.ny")
            .unwrap();

        // Cylinder bore surface (reversed = true so outward normal points into the hole)
        let cyl_frame = make_frame([hx, hy, 0.0], [0.0, 0.0, 1.0], Some([1.0, 0.0, 0.0]));
        let s_cyl = asm.surface(Surface::Cylinder {
            frame: cyl_frame,
            radius: r,
        });

        // Bottom and top bore circle curves & edges
        let bot_circle_frame =
            make_frame([hx, hy, z0], [0.0, 0.0, 1.0], Some([1.0, 0.0, 0.0]));
        let top_circle_frame =
            make_frame([hx, hy, z1], [0.0, 0.0, 1.0], Some([1.0, 0.0, 0.0]));
        let c_bot = asm.curve(Curve::Circle {
            frame: bot_circle_frame,
            radius: r,
        });
        let c_top = asm.curve(Curve::Circle {
            frame: top_circle_frame,
            radius: r,
        });
        let e_bot = asm.edge(c_bot, 0.0, TWO_PI);
        let e_top = asm.edge(c_top, 0.0, TWO_PI);

        // Seam line on the bore cylinder at u = 0: (hx + r, hy, z0..z1)
        let c_seam = asm.curve(Curve::Line {
            o: [hx + r, hy, z0],
            d: [0.0, 0.0, 1.0],
        });
        let e_seam = asm.edge(c_seam, 0.0, sz);

        // Cylinder wall face (reversed = true for inward-pointing bore normal)
        let cyl_loop = asm
            .add_loop(
                s_cyl,
                &[
                    LoopEdge::new(e_bot),
                    LoopEdge::new(e_seam),
                    LoopEdge::new(e_top),
                    LoopEdge::new(e_seam),
                ],
                true,
            )
            .unwrap();
        let f_bore = asm.face(s_cyl, vec![cyl_loop], true, "plate.bore", "bore");

        // Top planar cap (+z) with circular inner hole
        let s_top = asm.surface(Surface::Plane {
            frame: make_frame(p001, [0.0, 0.0, 1.0], Some([1.0, 0.0, 0.0])),
        });
        let top_outer = [
            asm.line(p001, p101),
            asm.line(p101, p111),
            asm.line(p111, p011),
            asm.line(p011, p001),
        ];
        let l_top_outer = asm.add_loop(s_top, &top_outer, true).unwrap();
        let l_top_hole = asm.add_loop(s_top, &[LoopEdge::new(e_top)], false).unwrap();
        let f_top = asm.face(s_top, vec![l_top_outer, l_top_hole], false, "plate.pz", "");

        // Bottom planar cap (-z) with circular inner hole
        let s_bot = asm.surface(Surface::Plane {
            frame: make_frame(p000, [0.0, 0.0, -1.0], Some([1.0, 0.0, 0.0])),
        });
        let bot_outer = [
            asm.line(p000, p010),
            asm.line(p010, p110),
            asm.line(p110, p100),
            asm.line(p100, p000),
        ];
        let l_bot_outer = asm.add_loop(s_bot, &bot_outer, true).unwrap();
        let l_bot_hole = asm.add_loop(s_bot, &[LoopEdge::new(e_bot)], false).unwrap();
        let f_bot = asm.face(s_bot, vec![l_bot_outer, l_bot_hole], false, "plate.nz", "");

        asm.shell(vec![f_px, f_nx, f_py, f_ny, f_bore, f_top, f_bot]);
        let shape = asm.finish().unwrap();
        assert!(validate(&shape).ok);
        shape
    }

    #[test]
    fn has_only_planar_faces_distinguishes_boxes_from_cylinders() {
        let a = block([2.0, 2.0, 2.0], [0.0, 0.0, 0.0]);
        let b = block([1.0, 1.0, 1.0], [0.5, 0.0, 0.0]);
        let c = build_cylinder(&CylinderOptions {
            radius: 1.0,
            height: 2.0,
            ..Default::default()
        })
        .unwrap();

        assert!(has_only_planar_faces([&a, &b]));
        assert!(!has_only_planar_faces([&a, &c]));
        assert!(!has_only_planar_faces([&c, &a]));
    }

    #[test]
    fn boolean_planar_cross_difference_through_slot_and_blind_pocket() {
        let host = block([4.0, 4.0, 4.0], [0.0, 0.0, 0.0]);

        // Through-slot difference: 10 faces, 2 holed caps
        let slot = block([0.6, 1.4, 6.0], [0.0, 0.0, 0.0]);
        let res = boolean_planar_cross([&host, &slot], 1e-8, BooleanOp::Difference).unwrap();
        assert!(validate(&res).ok);
        assert_eq!(res.faces.len(), 10);
        let holed_caps = res.faces.iter().filter(|f| f.loops.len() == 2).count();
        assert_eq!(holed_caps, 2);
        let expected_slot_vol = 64.0 - 0.6 * 1.4 * 4.0;
        assert_rel_close(measure(&res).unwrap().volume, expected_slot_vol, 1e-9);

        // Blind pocket difference: 11 faces
        let pocket = block([1.2, 1.2, 1.4], [0.0, 0.0, 1.4]);
        let res_p = boolean_planar_cross([&host, &pocket], 1e-8, BooleanOp::Difference).unwrap();
        assert!(validate(&res_p).ok);
        assert_eq!(res_p.faces.len(), 11);
        let expected_pocket_vol = 64.0 - 1.2 * 1.2 * 1.3;
        assert_rel_close(measure(&res_p).unwrap().volume, expected_pocket_vol, 1e-9);

        // Chained difference on holed operand
        let chained = boolean_planar_cross([&res, &pocket], 1e-8, BooleanOp::Difference).unwrap();
        assert!(validate(&chained).ok);
    }

    #[test]
    fn boolean_planar_cross_union_intersection_and_coplanar_regularization() {
        let bar = block([4.0, 1.0, 1.0], [0.0, 0.0, 0.0]);

        // T-shaped block union & intersection
        let cross_b = block([1.0, 2.0, 1.3], [0.13, 1.2, 0.17]);
        let u = boolean_planar_cross([&bar, &cross_b], 1e-8, BooleanOp::Union).unwrap();
        let i = boolean_planar_cross([&bar, &cross_b], 1e-8, BooleanOp::Intersection).unwrap();
        assert!(validate(&u).ok);
        assert!(validate(&i).ok);
        assert_eq!(u.faces.len(), 12);
        assert_eq!(i.faces.len(), 6);
        let vu = measure(&u).unwrap().volume;
        let vi = measure(&i).unwrap().volume;
        assert_rel_close(vu, 6.306, 1e-9);
        assert_rel_close(vi, 0.294, 1e-9);
        assert_rel_close(
            vu + vi,
            measure(&bar).unwrap().volume + measure(&cross_b).unwrap().volume,
            1e-9,
        );

        // Overlapping coplanar faces (same z extents -0.5..0.5)
        let coplanar_b = block([1.0, 2.0, 1.0], [0.13, 1.0, 0.0]);
        for (op, expected_vol) in [
            (BooleanOp::Union, 5.5),
            (BooleanOp::Intersection, 0.5),
            (BooleanOp::Difference, 3.5),
        ] {
            let res = boolean_planar_cross([&bar, &coplanar_b], 1e-8, op).unwrap();
            assert!(validate(&res).ok, "op={:?}", op);
            assert_rel_close(measure(&res).unwrap().volume, expected_vol, 1e-9);
        }
    }

    #[test]
    fn boolean_planar_cross_works_on_extruded_triangular_prism_and_box() {
        // Right triangular prism: base (0,0)-(2,0)-(0,2), z = 0..2 (area = 2, volume = 4)
        let prism = build_extrude(&ExtrudeOptions {
            profile: vec![[0.0, 0.0], [2.0, 0.0], [0.0, 2.0]],
            holes: vec![],
            depth: 2.0,
            tol: Some(1e-8),
            ..Default::default()
        })
        .unwrap();
        // Box covering x in [-0.5, 0.5], y in [-0.5, 0.5], z in [0.5, 1.5]
        // Overlap with prism is x in [0, 0.5], y in [0, 0.5], z in [0.5, 1.5] => vol = 0.25
        let cutter = block([1.0, 1.0, 1.0], [0.0, 0.0, 1.0]);

        let diff = boolean_planar_cross([&prism, &cutter], 1e-8, BooleanOp::Difference).unwrap();
        let inter = boolean_planar_cross([&prism, &cutter], 1e-8, BooleanOp::Intersection).unwrap();
        let uni = boolean_planar_cross([&prism, &cutter], 1e-8, BooleanOp::Union).unwrap();
        assert!(validate(&diff).ok);
        assert!(validate(&inter).ok);
        assert!(validate(&uni).ok);

        assert_rel_close(measure(&inter).unwrap().volume, 0.25, 1e-9);
        assert_rel_close(measure(&diff).unwrap().volume, 4.0 - 0.25, 1e-9);
        assert_rel_close(measure(&uni).unwrap().volume, 4.0 + 1.0 - 0.25, 1e-9);
    }

    #[test]
    fn boolean_planar_cross_refuses_near_coplanar_tolerance_contact_and_disjoint_intersection() {
        let host = block([4.0, 4.0, 4.0], [0.0, 0.0, 0.0]);
        let near = block([1.2, 1.2, 1.4], [0.0, 0.0, 1.3 - 5e-9]);
        let err = boolean_planar_cross([&host, &near], 1e-8, BooleanOp::Difference).unwrap_err();
        assert!(err
            .detail_json
            .contains("\"reason\":\"planar-cross-tolerance-contact\""));

        let separate = block([1.0, 1.0, 1.0], [10.0, 0.0, 0.0]);
        let err_empty =
            boolean_planar_cross([&host, &separate], 1e-8, BooleanOp::Intersection).unwrap_err();
        assert!(err_empty
            .detail_json
            .contains("\"reason\":\"planar-cross-empty-result\""));
    }

    #[test]
    fn boolean_planar_cross_carrying_holes_preserves_bore_and_measures_exact_volume_and_area() {
        let r = 0.1;
        let plate = build_drilled_plate(2.0, 2.0, 0.5, -0.5, 0.0, r);
        let hole_vol = PI * r * r * 0.5;
        let hole_area = -2.0 * PI * r * r + 2.0 * PI * r * 0.5;

        // Verify baseline drilled plate volume & area
        let mp = measure(&plate).unwrap();
        assert_rel_close(mp.volume, 2.0 - hole_vol, 1e-9);
        assert_rel_close(mp.area, 12.0 + hole_area, 1e-9);

        // 1. Difference with notch slot clear of the bore hole
        let slot = block([0.9, 0.2, 2.0], [0.75, 0.0, 0.0]);
        let slot_vol = 0.7 * 0.2 * 0.5;
        let slot_area = -2.0 * 0.7 * 0.2 - 0.2 * 0.5 + 2.0 * 0.7 * 0.5 + 0.2 * 0.5;
        let notched = boolean_planar_cross_carrying_holes([&plate, &slot], 1e-8, BooleanOp::Difference)
            .expect("within carrying-holes scope")
            .expect("notched shape");
        assert!(validate(&notched).ok);
        let mn = measure(&notched).unwrap();
        assert_rel_close(mn.volume, 2.0 - hole_vol - slot_vol, 1e-9);
        assert_rel_close(mn.area, 12.0 + hole_area + slot_area, 1e-9);
        let cyl_count = notched
            .surfaces
            .iter()
            .filter(|s| matches!(s, Surface::Cylinder { .. }))
            .count();
        assert_eq!(cyl_count, 1);
        let circle_hole_loops = notched
            .loops
            .iter()
            .filter(|lp| {
                !lp.outer
                    && lp.coedges.len() == 1
                    && matches!(
                        notched
                            .edges
                            .get(notched.coedges[lp.coedges[0]].edge)
                            .and_then(|e| if e.curve >= 0 {
                                notched.curves.get(e.curve as usize)
                            } else {
                                None
                            }),
                        Some(Curve::Circle { .. })
                    )
            })
            .count();
        assert_eq!(circle_hole_loops, 2);

        // 2. Union with clear tenon in both operand orders
        let tenon = block([0.4, 0.4, 0.4], [0.7, 0.6, 0.45]);
        let expected_union_vol = 2.0 - hole_vol + 0.4_f64.powi(3);
        let expected_union_area = 12.0 + hole_area + 4.0 * 0.16;
        for solids in [[&plate, &tenon], [&tenon, &plate]] {
            let u = boolean_planar_cross_carrying_holes(solids, 1e-8, BooleanOp::Union)
                .expect("within carrying-holes scope")
                .expect("union shape");
            assert!(validate(&u).ok);
            let mu = measure(&u).unwrap();
            assert_rel_close(mu.volume, expected_union_vol, 1e-9);
            assert_rel_close(mu.area, expected_union_area, 1e-9);
        }

        // 3. Intersection drops the hole wall when the hole lies outside the intersection
        let inter =
            boolean_planar_cross_carrying_holes([&slot, &plate], 1e-8, BooleanOp::Intersection)
                .expect("within carrying-holes scope")
                .expect("intersection shape");
        assert!(validate(&inter).ok);
        let mi = measure(&inter).unwrap();
        assert_rel_close(mi.volume, slot_vol, 1e-9);
        assert_rel_close(
            mi.area,
            2.0 * 0.7 * 0.2 + 2.0 * 0.7 * 0.5 + 2.0 * 0.2 * 0.5,
            1e-9,
        );
        assert_eq!(
            inter
                .surfaces
                .iter()
                .filter(|s| matches!(s, Surface::Cylinder { .. }))
                .count(),
            0
        );

        // 4. Out-of-scope refusal (returns None) when a slot reaches the bore hole
        let through = block([1.6, 0.2, 2.0], [0.4, 0.0, 0.0]);
        assert!(
            boolean_planar_cross_carrying_holes([&plate, &through], 1e-8, BooleanOp::Difference)
                .is_none()
        );
    }
}
