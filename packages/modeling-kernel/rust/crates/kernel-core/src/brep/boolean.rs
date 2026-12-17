//! Exact B-Rep solid booleans (`union`, `difference`, `intersect`) across planar, cylindrical,
//! coaxial, section-cap, and NURBS-wall families, matching `@forgeax/engine-modeling`'s
//! `src/brep/boolean.ts` verbatim.
//!
//! Each planar face is cut by the closed circles where it meets a cylindrical face of the other
//! solid; each cylinder is cut into height strips at those circles. Pieces are classified in or
//! out of the other solid by ray parity through its tessellation, kept or dropped by the
//! operation's rule, and sewn into one shell from edges shared by position. Crossing planar pairs
//! delegate to [`boolean_planar_cross`] or [`boolean_planar_cross_carrying_holes`]; NURBS wall
//! unions delegate to [`union_nurbs_plane`] and [`union_nurbs_cylinder`]. Anything outside the
//! supported family returns `model-partial` rather than a partial or corrupted shape.

use std::collections::{BTreeMap, BTreeSet};

use crate::brep::adjacency::group_members;
use crate::brep::assembler::{Copier, LoopEdge, ShapeAssembler};
pub use crate::brep::boolean_planar_cross::BooleanOp;
use crate::brep::boolean_planar_cross::{
    boolean_planar_cross, boolean_planar_cross_carrying_holes, has_only_planar_faces,
};
use crate::brep::curves::curve_point;
use crate::brep::intersect::{
    intersect_surfaces, BranchPCurve, IntersectOptions, IntersectionBranch,
    IntersectionPartialCode, IntersectionWindow,
};
use crate::brep::nurbs_clip::{clip_nurbs_branches, closed_hole_loops, ClipBranchRef};
use crate::brep::nurbs_cylinder_union::{
    union_nurbs_cylinder, CylinderCapBound, CylinderLateral, NurbsCylinderSection,
    NurbsCylinderUnionInput,
};
use crate::brep::nurbs_plane_union::{union_nurbs_plane, NurbsPlaneUnionInput, NurbsSection};
use crate::brep::query::stitch::{join_branches, JoinBranch};
use crate::brep::section_cap::{plan_section_cap, CapHole};
use crate::brep::tessellate::tessellate_triangles;
use crate::brep::tolerance::ToleranceOptions;
use crate::brep::trim::{classify_on_face, face_trim, TrimClass};
use crate::brep::trim_span::{cut_branch, SpanCutKind};
use crate::brep::types::{
    brep_fail, json_quote, BrepDetailCode, BrepShape, Curve, Frame, PCurve, Surface, SurfaceKind,
};
use crate::brep::validate::validate;
use crate::brep::vec::{bounds_of, centroid, dist3, dot3, sub3, Bounds3, P3, PI, TWO_PI};
use crate::dmath::hypot3;
use crate::ops::bevel_full::BevelError;

type Side = usize;

/// Fixed directions for solid parity. Shared-edge crossings need a second direction.
const PARITY_RAYS: [P3; 4] = [
    [0.2672612419124244, 0.5345224838248488, 0.8017837257372732],
    [0.6, 0.48, 0.64],
    [0.1, 0.9, 0.42],
    [0.77, -0.21, 0.6],
];

const SAMPLES: usize = 64;
const EDGE_BAND: f64 = 1e-9;

/// Flat triangle soup retained for ray-parity solid classification.
#[derive(Debug, Clone)]
pub struct SolidTriangles {
    pub positions: Vec<P3>,
    pub triangles: Vec<[usize; 3]>,
}

/// One clipped NURBS section between a NURBS face and a plane face, as found by the pair loop.
struct NurbsSectionRecord {
    wall_side: Side,
    wall_face: usize,
    plate_side: Side,
    plate_face: usize,
    nurbs_is_a: bool,
    branch: IntersectionBranch,
    t0: f64,
    t1: f64,
    p0: P3,
    p1: P3,
}

struct NurbsCylinderRecord {
    wall_side: Side,
    lateral_side: Side,
    lateral_face: usize,
    section: NurbsCylinderSection,
}

#[derive(Debug, Clone, Copy)]
struct Lateral {
    side: Side,
    face: usize,
    frame: Frame,
    radius: f64,
    /// The two boundary circles of the cylinder face, by height along its axis.
    lo: CylinderCapBound,
    hi: CylinderCapBound,
}

#[derive(Debug, Clone, Copy)]
struct Cut {
    lateral: usize,
    h: f64,
}

#[derive(Debug, Clone, Copy)]
struct CircleSpec {
    o: P3,
    z: P3,
    r: f64,
}

#[derive(Debug, Clone, Copy)]
struct FaceRef {
    side: Side,
    face: usize,
}

/// A coplanar, opposite-normal contact: the guest's face lies inside the host's face and is
/// removed by union.
#[derive(Debug, Clone)]
struct Contact {
    host: FaceRef,
    guest: FaceRef,
    guest_outer: usize,
    pairs: Vec<(usize, usize)>,
}

/// A coaxial equal-radius contact: `guest` lies wholly inside `host`'s span; `lo`..`hi` is the
/// overlap in host coordinates.
#[derive(Debug, Clone, Copy)]
struct Coaxial {
    host: usize,
    guest: usize,
    lo: f64,
    hi: f64,
}

#[derive(Debug, Clone)]
struct CoaxialCut {
    host: usize,
    guest: usize,
    lo: f64,
    hi: f64,
    cuts: [Option<usize>; 2],
}

#[derive(Debug, Clone, Copy)]
enum BoundEdge {
    Original(usize),
    Cut(usize),
}

#[derive(Debug, Clone, Copy)]
struct StripBound {
    h: f64,
    edge: BoundEdge,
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

fn unsupported<T>(why: &str, extra_detail_json: Option<&str>) -> Result<T, BevelError> {
    brep_fail(BrepDetailCode::SsiUnsupported, why, extra_detail_json)
}

/// Tessellate `shape` at `PI / 32` and retain only vertex positions and fan triangle indices.
pub fn solid_triangles(shape: &BrepShape) -> Result<SolidTriangles, BevelError> {
    let (positions, triangles) = tessellate_triangles(shape, PI / 32.0)?;
    Ok(SolidTriangles {
        positions,
        triangles,
    })
}

/// Count Moller-Trumbore crossings, preserving edge-band ambiguity for a retry.
fn ray_parity(tris: &SolidTriangles, origin: P3, direction: P3) -> (bool, bool) {
    let [ox, oy, oz] = origin;
    let [dx, dy, dz] = direction;
    let mut inside = false;
    let mut ambiguous = false;
    for &[ia, ib, ic] in &tris.triangles {
        let [ax, ay, az] = tris.positions[ia];
        let [bx, by, bz] = tris.positions[ib];
        let [cx, cy, cz] = tris.positions[ic];
        let e1x = bx - ax;
        let e1y = by - ay;
        let e1z = bz - az;
        let e2x = cx - ax;
        let e2y = cy - ay;
        let e2z = cz - az;
        let px = dy * e2z - dz * e2y;
        let py = dz * e2x - dx * e2z;
        let pz = dx * e2y - dy * e2x;
        let det = e1x * px + e1y * py + e1z * pz;
        if det.abs() < 1e-14 {
            continue;
        }
        let inv = 1.0 / det;
        let sx = ox - ax;
        let sy = oy - ay;
        let sz = oz - az;
        let u = (sx * px + sy * py + sz * pz) * inv;
        if u < -EDGE_BAND || u > 1.0 + EDGE_BAND {
            continue;
        }
        let qx = sy * e1z - sz * e1y;
        let qy = sz * e1x - sx * e1z;
        let qz = sx * e1y - sy * e1x;
        let v = (dx * qx + dy * qy + dz * qz) * inv;
        if v < -EDGE_BAND || u + v > 1.0 + EDGE_BAND {
            continue;
        }
        if (e2x * qx + e2y * qy + e2z * qz) * inv <= 1e-12 {
            continue;
        }
        inside = !inside;
        if u.abs() < EDGE_BAND || v.abs() < EDGE_BAND || (1.0 - u - v).abs() < EDGE_BAND {
            ambiguous = true;
        }
    }
    (inside, ambiguous)
}

/// Classify whether 3D point `p` lies inside the closed solid represented by `tris`.
pub fn inside_solid(tris: &SolidTriangles, p: P3) -> bool {
    let mut first = false;
    for (i, &dir) in PARITY_RAYS.iter().enumerate() {
        let (inside, ambiguous) = ray_parity(tris, p, dir);
        if !ambiguous {
            return inside;
        }
        if i == 0 {
            first = inside;
        }
    }
    first
}

/// Sample points of a face's first loop: edge end vertices, or 8 samples per curve edge.
fn loop_samples(shape: &BrepShape, f: usize) -> Vec<P3> {
    match shape.faces.get(f).and_then(|face| face.loops.first().copied()) {
        Some(l) => loop_points(shape, l, false),
        None => Vec::new(),
    }
}

fn loop_points(shape: &BrepShape, l: usize, oriented: bool) -> Vec<P3> {
    let Some(lp) = shape.loops.get(l) else {
        return Vec::new();
    };
    let mut pts = Vec::new();
    for &c in &lp.coedges {
        let Some(co) = shape.coedges.get(c) else {
            continue;
        };
        let Some(e) = shape.edges.get(co.edge) else {
            continue;
        };
        if e.curve < 0 {
            if let Some(v) = shape.vertices.get(e.v0) {
                pts.push(v.p);
            }
            continue;
        }
        let Some(curve) = shape.curves.get(e.curve as usize) else {
            continue;
        };
        let span = e.t1 - e.t0;
        for i in 0..8 {
            let frac = (i as f64) / 8.0;
            let offset = if oriented {
                span * if co.reversed { 1.0 - frac } else { frac }
            } else {
                span * frac
            };
            pts.push(curve_point(curve, e.t0 + offset));
        }
    }
    pts
}

/// A point strictly inside a planar face, checked against that face's own trim.
fn planar_interior(shape: &BrepShape, f: usize) -> Result<P3, BevelError> {
    let pts = loop_samples(shape, f);
    if pts.is_empty() {
        return unsupported("a planar face with a loop", Some(&format!("\"face\":{f}")));
    }
    let p = centroid(&pts);
    let trim = face_trim(shape, f, None);
    if classify_on_face(&trim, p, None) == TrimClass::In {
        return Ok(p);
    }
    // An annulus centroid lies in its hole. Probe rays from the outer-loop centre instead.
    if let Some(outer) = shape
        .faces
        .get(f)
        .and_then(|face| {
            face.loops
                .iter()
                .copied()
                .find(|&l| shape.loops.get(l).is_none_or(|lp| lp.outer))
        })
    {
        let ring = loop_points(shape, outer, false);
        if !ring.is_empty() {
            let c = centroid(&ring);
            for &q in &ring {
                for t in [0.5, 0.75, 0.9, 0.97] {
                    let s: P3 = [
                        c[0] + (q[0] - c[0]) * t,
                        c[1] + (q[1] - c[1]) * t,
                        c[2] + (q[2] - c[2]) * t,
                    ];
                    if classify_on_face(&trim, s, None) == TrimClass::In {
                        return Ok(s);
                    }
                }
            }
        }
    }
    unsupported(
        "a planar face whose centroid lies inside its trim",
        Some(&format!("\"face\":{f},\"class\":\"out\"")),
    )
}

/// A point on the first edge of loop `l`, used to place a bounding hole against a cut circle.
fn loop_first_point(shape: &BrepShape, l: usize) -> P3 {
    let Some(lp) = shape.loops.get(l) else {
        return [0.0, 0.0, 0.0];
    };
    let Some(&ci) = lp.coedges.first() else {
        return [0.0, 0.0, 0.0];
    };
    let Some(co) = shape.coedges.get(ci) else {
        return [0.0, 0.0, 0.0];
    };
    let Some(e) = shape.edges.get(co.edge) else {
        return [0.0, 0.0, 0.0];
    };
    if e.curve < 0 {
        return shape.vertices.get(e.v0).map_or([0.0, 0.0, 0.0], |v| v.p);
    }
    match shape.curves.get(e.curve as usize) {
        Some(curve) => curve_point(curve, e.t0),
        None => [0.0, 0.0, 0.0],
    }
}

fn boxes_meet(a: Bounds3, b: Bounds3, tol: f64) -> bool {
    for k in 0..3 {
        if a.hi[k] < b.lo[k] - tol {
            return false;
        }
        if b.hi[k] < a.lo[k] - tol {
            return false;
        }
    }
    true
}

fn lateral_of(shape: &BrepShape, side: Side, f: usize) -> Result<Lateral, BevelError> {
    let Some(face) = shape.faces.get(f) else {
        return unsupported("a cylindrical face", Some(&format!("\"face\":{f}")));
    };
    let Some(Surface::Cylinder { frame, radius }) = shape.surfaces.get(face.surface) else {
        return unsupported("a cylindrical face", Some(&format!("\"face\":{f}")));
    };
    let Some(lp) = face
        .loops
        .first()
        .and_then(|&l| shape.loops.get(l))
        .filter(|lp| face.loops.len() == 1 && lp.coedges.len() == 4)
    else {
        return unsupported(
            "a cylinder bounded by two circles and two seams",
            Some(&format!("\"face\":{f}")),
        );
    };
    let mut circles: Vec<CylinderCapBound> = Vec::new();
    let mut seams = 0usize;
    for &c in &lp.coedges {
        let Some(co) = shape.coedges.get(c) else {
            continue;
        };
        let Some(e) = shape.edges.get(co.edge) else {
            continue;
        };
        if e.curve < 0 {
            continue;
        }
        match shape.curves.get(e.curve as usize) {
            Some(Curve::Circle { frame: cf, .. }) => {
                circles.push(CylinderCapBound {
                    h: dot3(sub3(cf.o, frame.o), frame.z),
                    edge: co.edge,
                });
            }
            Some(Curve::Line { .. }) => {
                seams += 1;
            }
            _ => {}
        }
    }
    if circles.len() != 2 || seams != 2 {
        return unsupported(
            "a cylinder bounded by two circles and two seams",
            Some(&format!("\"face\":{f}")),
        );
    }
    let (lo, hi) = if circles[0].h < circles[1].h {
        (circles[0], circles[1])
    } else {
        (circles[1], circles[0])
    };
    Ok(Lateral {
        side,
        face: f,
        frame: *frame,
        radius: *radius,
        lo,
        hi,
    })
}

#[inline]
fn seam_point(frame: &Frame, radius: f64, h: f64) -> P3 {
    let o = frame.o;
    let x = frame.x;
    let z = frame.z;
    [
        o[0] + h * z[0] + radius * x[0],
        o[1] + h * z[1] + radius * x[1],
        o[2] + h * z[2] + radius * x[2],
    ]
}

#[inline]
fn axis_point(frame: &Frame, h: f64) -> P3 {
    let o = frame.o;
    let z = frame.z;
    [o[0] + h * z[0], o[1] + h * z[1], o[2] + h * z[2]]
}

fn plane_frame(shape: &BrepShape, f: usize) -> Frame {
    let face = &shape.faces[f];
    match shape.surfaces[face.surface] {
        Surface::Plane { frame } => frame,
        _ => panic!("plane_frame called on a non-plane face"),
    }
}

fn outward_normal(shape: &BrepShape, f: usize) -> P3 {
    let face = &shape.faces[f];
    let z = plane_frame(shape, f).z;
    let k = if face.reversed { -1.0 } else { 1.0 };
    [k * z[0], k * z[1], k * z[2]]
}

fn loop_circle(shape: &BrepShape, l: usize) -> Option<CircleSpec> {
    let lp = shape.loops.get(l)?;
    if lp.coedges.len() != 1 {
        return None;
    }
    let co = shape.coedges.get(lp.coedges[0])?;
    let e = shape.edges.get(co.edge)?;
    if e.curve < 0 {
        return None;
    }
    match shape.curves.get(e.curve as usize)? {
        Curve::Circle { frame, radius } => Some(CircleSpec {
            o: frame.o,
            z: frame.z,
            r: *radius,
        }),
        _ => None,
    }
}

fn same_circle(a: CircleSpec, b: CircleSpec, tol: f64) -> bool {
    dist3(a.o, b.o) <= tol
        && (a.r - b.r).abs() <= tol
        && (dot3(a.z, b.z).abs() - 1.0).abs() <= 1e-9
}

fn loop_edge_of(shape: &BrepShape, l: usize) -> usize {
    shape.coedges[shape.loops[l].coedges[0]].edge
}

/// The span of `lat` along `host`'s axis, in the host's coordinates.
fn axial_span(host: &Lateral, lat: &Lateral) -> (f64, f64) {
    let o = host.frame.o;
    let z = host.frame.z;
    let h0 = dot3(sub3(seam_point(&lat.frame, lat.radius, lat.lo.h), o), z);
    let h1 = dot3(sub3(seam_point(&lat.frame, lat.radius, lat.hi.h), o), z);
    (h0.min(h1), h0.max(h1))
}

/// Overlap length along the first cylinder's axis of two coaxial cylinders; zero or less when
/// they only touch.
fn axial_overlap(la: &Lateral, lb: &Lateral) -> f64 {
    let (glo, ghi) = axial_span(la, lb);
    la.hi.h.min(ghi) - la.lo.h.max(glo)
}

/// The overlap in host coordinates when `guest` lies wholly inside `host`'s span and the overlap
/// is positive.
fn guest_within(host: &Lateral, guest: &Lateral, tol: f64) -> Option<(f64, f64)> {
    let (glo, ghi) = axial_span(host, guest);
    let lo = host.lo.h.max(glo);
    let hi = host.hi.h.min(ghi);
    if hi - lo <= tol {
        return None;
    }
    let guest_whole = (lo - glo).abs() <= tol && (hi - ghi).abs() <= tol;
    let host_whole = (lo - host.lo.h).abs() <= tol && (hi - host.hi.h).abs() <= tol;
    if guest_whole && !host_whole {
        Some((lo, hi))
    } else {
        None
    }
}

/// Coaxial equal-radius laterals of opposite solids, one wholly inside the other, whose material
/// lies on opposite sides of the shared surface: the overlapped band is interior to a union.
/// Every other coaxial pair stays with the refusal that names it.
fn coaxial_contacts(laterals: &[Lateral], tris: &[SolidTriangles; 2], tol: f64) -> Vec<Coaxial> {
    let mut out = Vec::new();
    for i in 0..laterals.len() {
        for j in (i + 1)..laterals.len() {
            let la = &laterals[i];
            let lb = &laterals[j];
            if la.side == lb.side {
                continue;
            }
            if (la.radius - lb.radius).abs() > tol {
                continue;
            }
            let za = la.frame.z;
            if (dot3(za, lb.frame.z).abs() - 1.0).abs() > 1e-9 {
                continue;
            }
            let off = sub3(lb.frame.o, la.frame.o);
            let along = dot3(off, za);
            if hypot3(
                off[0] - za[0] * along,
                off[1] - za[1] * along,
                off[2] - za[2] * along,
            ) > tol
            {
                continue;
            }
            let as_i = guest_within(la, lb, tol);
            let (host, guest, ov) = match as_i {
                Some(ov) => (i, j, ov),
                None => match guest_within(lb, la, tol) {
                    Some(ov) => (j, i, ov),
                    None => continue,
                },
            };
            let host_lat = &laterals[host];
            let guest_lat = &laterals[guest];
            // Probe a point just inside the shared radius at the overlap's middle: the two
            // solids' material lies on the same side when both probes agree, which is a true
            // overlap rather than a contact.
            let hm = (ov.0 + ov.1) / 2.0;
            let axis = axis_point(&host_lat.frame, hm);
            let surf = seam_point(&host_lat.frame, host_lat.radius, hm);
            let r = host_lat.radius;
            let u: P3 = [
                (surf[0] - axis[0]) / r,
                (surf[1] - axis[1]) / r,
                (surf[2] - axis[2]) / r,
            ];
            let d = r * 0.1;
            let probe: P3 = [
                axis[0] + (r - d) * u[0],
                axis[1] + (r - d) * u[1],
                axis[2] + (r - d) * u[2],
            ];
            if inside_solid(&tris[host_lat.side], probe)
                == inside_solid(&tris[guest_lat.side], probe)
            {
                continue;
            }
            out.push(Coaxial {
                host,
                guest,
                lo: ov.0,
                hi: ov.1,
            });
        }
    }
    out
}

/// Tests one role assignment of a coplanar opposite-normal pair. The guest's outer loop must lie
/// inside the host's trim; each guest hole must match a host hole exactly; each unmatched host
/// hole must lie outside the guest. Returns `Ok(None)` when the guest is not inside the host, so
/// the caller may try the other way round.
fn planar_contact(
    solids: [&BrepShape; 2],
    host: FaceRef,
    guest: FaceRef,
    tol: f64,
) -> Result<Option<Contact>, BevelError> {
    let h_shape = solids[host.side];
    let g_shape = solids[guest.side];
    let n_h = outward_normal(h_shape, host.face);
    let n_g = outward_normal(g_shape, guest.face);
    if dot3(n_h, n_g) > -1.0 + 1e-9 {
        return Ok(None);
    }
    if dot3(
        sub3(plane_frame(g_shape, guest.face).o, plane_frame(h_shape, host.face).o),
        n_h,
    )
    .abs()
        > tol
    {
        return Ok(None);
    }
    let h_outer: Vec<usize> = h_shape.faces[host.face]
        .loops
        .iter()
        .copied()
        .filter(|&l| h_shape.loops.get(l).is_none_or(|lp| lp.outer))
        .collect();
    let g_outer: Vec<usize> = g_shape.faces[guest.face]
        .loops
        .iter()
        .copied()
        .filter(|&l| g_shape.loops.get(l).is_none_or(|lp| lp.outer))
        .collect();
    if h_outer.len() != 1 || g_outer.len() != 1 {
        return unsupported("a planar contact face with one outer loop", None);
    }
    let h_trim = face_trim(h_shape, host.face, None);
    let g_trim = face_trim(g_shape, guest.face, None);
    let guest_outer = g_outer[0];
    for p in loop_points(g_shape, guest_outer, false) {
        if classify_on_face(&h_trim, p, None) != TrimClass::In {
            return Ok(None);
        }
    }
    let h_holes: Vec<usize> = h_shape.faces[host.face]
        .loops
        .iter()
        .copied()
        .filter(|&l| h_shape.loops.get(l).is_some_and(|lp| !lp.outer))
        .collect();
    let g_holes: Vec<usize> = g_shape.faces[guest.face]
        .loops
        .iter()
        .copied()
        .filter(|&l| g_shape.loops.get(l).is_some_and(|lp| !lp.outer))
        .collect();
    let mut pairs = Vec::new();
    let mut matched = BTreeSet::new();
    for gl in g_holes {
        let gc = loop_circle(g_shape, gl);
        let hl = gc.and_then(|gc| {
            h_holes.iter().copied().find(|&l| {
                loop_circle(h_shape, l).is_some_and(|hc| same_circle(hc, gc, tol))
            })
        });
        let Some(hl) = hl else {
            return unsupported("a contact hole without a matching host hole", None);
        };
        pairs.push((hl, gl));
        matched.insert(hl);
    }
    for hl in h_holes {
        if matched.contains(&hl) {
            continue;
        }
        for p in loop_points(h_shape, hl, false) {
            if classify_on_face(&g_trim, p, None) != TrimClass::Out {
                return unsupported("a host hole inside the contact region", None);
            }
        }
    }
    Ok(Some(Contact {
        host,
        guest,
        guest_outer,
        pairs,
    }))
}

fn planar_contact_either(
    solids: [&BrepShape; 2],
    a: FaceRef,
    b: FaceRef,
    tol: f64,
) -> Result<Option<Contact>, BevelError> {
    if let Some(c) = planar_contact(solids, a, b, tol)? {
        return Ok(Some(c));
    }
    planar_contact(solids, b, a, tol)
}

/// A same-direction coplanar guest face whose outer loop lies inside the host face is covered by
/// it: a union keeps the host face alone, so the guest is dropped without a contact hole.
fn same_side_absorbed(solids: [&BrepShape; 2], a: FaceRef, b: FaceRef) -> Option<FaceRef> {
    for (host, guest) in [(a, b), (b, a)] {
        let h_shape = solids[host.side];
        let g_shape = solids[guest.side];
        if dot3(
            outward_normal(h_shape, host.face),
            outward_normal(g_shape, guest.face),
        ) < 1.0 - 1e-9
        {
            continue;
        }
        let g_outer: Vec<usize> = g_shape.faces[guest.face]
            .loops
            .iter()
            .copied()
            .filter(|&l| g_shape.loops.get(l).is_none_or(|lp| lp.outer))
            .collect();
        if g_outer.len() != 1 {
            continue;
        }
        let h_trim = face_trim(h_shape, host.face, None);
        if loop_points(g_shape, g_outer[0], false)
            .into_iter()
            .all(|p| classify_on_face(&h_trim, p, None) == TrimClass::In)
        {
            return Some(guest);
        }
    }
    None
}

fn is_contact_cap(
    branch: &IntersectionBranch,
    lat: &Lateral,
    circles: &[CircleSpec],
    tol: f64,
) -> bool {
    let Curve::Circle { frame, radius } = branch.curve else {
        return false;
    };
    let bc = CircleSpec {
        o: frame.o,
        z: frame.z,
        r: radius,
    };
    let h = dot3(sub3(bc.o, lat.frame.o), lat.frame.z);
    let at_cap = (h - lat.lo.h).abs() <= tol || (h - lat.hi.h).abs() <= tol;
    at_cap && circles.iter().any(|&c| same_circle(c, bc, tol))
}

/// The height of the circle a branch makes on a cylinder, or `Ok(None)` when the circle misses
/// the planar face (wholly outside) or lies beyond the cylinder's extent. A circle that is
/// neither is unsupported.
fn circle_on_cylinder(
    branch: &IntersectionBranch,
    lat: &Lateral,
    planar_owner: &BrepShape,
    planar_face: usize,
    s_a: &Surface,
    s_b: &Surface,
    tol: f64,
    coaxial_ends: &[f64],
) -> Result<Option<f64>, BevelError> {
    let Curve::Circle { frame, .. } = branch.curve else {
        return unsupported("a closed circle branch", None);
    };
    if !branch.closed {
        return unsupported("a closed circle branch", None);
    }
    let axis = lat.frame.z;
    if (dot3(frame.z, axis).abs() - 1.0).abs() > 1e-7 {
        return unsupported("a circle normal along the cylinder axis", None);
    }
    let h = dot3(sub3(frame.o, lat.frame.o), axis);
    // The plane/cylinder intersection is the full unbounded circle; one beyond the bounded lateral
    // face cannot cut it, so it is no contact rather than an unsupported case.
    if h < lat.lo.h - tol || h > lat.hi.h + tol {
        return Ok(None);
    }
    // A coaxial contact already cuts the lateral here, and its circle is the planar face's own
    // boundary.
    if coaxial_ends.iter().any(|&e| (e - h).abs() <= tol) {
        return Ok(None);
    }
    let trim = face_trim(planar_owner, planar_face, None);
    let mut inside = 0usize;
    for i in 0..SAMPLES {
        let t = branch.t0 + ((branch.t1 - branch.t0) * (i as f64)) / (SAMPLES as f64);
        match classify_on_face(&trim, curve_point(&branch.curve, t), None) {
            TrimClass::In => inside += 1,
            TrimClass::Out => {}
            TrimClass::On => {
                return unsupported(
                    "a circle that is neither wholly in nor out of the planar face",
                    None,
                );
            }
        }
    }
    if inside == 0 {
        return Ok(None);
    }
    if inside != SAMPLES {
        return unsupported("a circle partly inside the planar face", None);
    }
    if h <= lat.lo.h + tol || h >= lat.hi.h - tol {
        return unsupported(
            "a circle on a cylinder cap or beyond its extent",
            Some(&format!("\"h\":{}", fmt_json_f64(h))),
        );
    }
    let spans = cut_branch(s_a, s_b, branch, tol);
    let u_seams = spans
        .cuts
        .iter()
        .filter(|c| c.kind == SpanCutKind::USeam)
        .count();
    if u_seams != 1 {
        return unsupported(
            "a circle crossing the cylinder seam once",
            Some(&format!("\"uSeams\":{u_seams}")),
        );
    }
    Ok(Some(h))
}

fn get_or_create_circle_edge(
    out: &mut ShapeAssembler,
    circle_edges: &mut BTreeMap<usize, usize>,
    cuts: &[Cut],
    laterals: &[Lateral],
    cut: usize,
) -> usize {
    if let Some(&known) = circle_edges.get(&cut) {
        return known;
    }
    let c = cuts[cut];
    let lat = &laterals[c.lateral];
    let frame = lat.frame;
    let curve = out.curve(Curve::Circle {
        frame: Frame {
            o: axis_point(&frame, c.h),
            x: frame.x,
            y: frame.y,
            z: frame.z,
        },
        radius: lat.radius,
    });
    let id = out.edge(curve, 0.0, TWO_PI);
    circle_edges.insert(cut, id);
    id
}

fn get_or_create_seam_edge(
    out: &mut ShapeAssembler,
    seam_edges: &mut BTreeMap<(usize, usize), usize>,
    lat: &Lateral,
    h0: f64,
    h1: f64,
) -> usize {
    let p = seam_point(&lat.frame, lat.radius, h0);
    let q = seam_point(&lat.frame, lat.radius, h1);
    let v0 = out.vertex(p);
    let v1 = out.vertex(q);
    let key = if v0 < v1 { (v0, v1) } else { (v1, v0) };
    if let Some(&known) = seam_edges.get(&key) {
        return known;
    }
    let len = dist3(p, q);
    let d: P3 = [(q[0] - p[0]) / len, (q[1] - p[1]) / len, (q[2] - p[2]) / len];
    let c = out.curve(Curve::Line { o: p, d });
    let id = out.edge(c, 0.0, len);
    seam_edges.insert(key, id);
    id
}

/// Solid boolean (`Union`, `Difference`, `Intersection`) of two validated exact B-Rep solids.
pub fn boolean_solids(
    a: &BrepShape,
    b: &BrepShape,
    op: BooleanOp,
) -> Result<BrepShape, BevelError> {
    for s in [a, b] {
        let report = validate(s);
        if !report.ok {
            return brep_fail(
                BrepDetailCode::BadArgument,
                "an input solid must validate",
                Some(&format!("\"issues\":{}", report.issues.len())),
            );
        }
    }
    let tol = a.tol.max(b.tol);

    // G2: a tool whose edges pierce a host circular cap is split first; the union then gains the
    // cap's inner loop.
    let section = if op == BooleanOp::Union {
        plan_section_cap(a, b, tol)?
    } else {
        None
    };
    let solids: [&BrepShape; 2] = match &section {
        Some(plan) => [&plan.solids[0], &plan.solids[1]],
        None => [a, b],
    };
    let empty_holes: BTreeMap<(usize, usize), CapHole> = BTreeMap::new();
    let empty_pieces: BTreeSet<(usize, usize)> = BTreeSet::new();
    let section_holes = section.as_ref().map_or(&empty_holes, |p| &p.holes);
    let section_pieces = section.as_ref().map_or(&empty_pieces, |p| &p.pieces);

    let mut laterals: Vec<Lateral> = Vec::new();
    let mut lateral_index: BTreeMap<(usize, usize), usize> = BTreeMap::new();
    for (side, shape) in solids.iter().enumerate() {
        for (f, face) in shape.faces.iter().enumerate() {
            if !matches!(shape.surfaces.get(face.surface), Some(Surface::Cylinder { .. })) {
                continue;
            }
            let lat = lateral_of(shape, side, f)?;
            lateral_index.insert((side, f), laterals.len());
            laterals.push(lat);
        }
    }

    // Every cylinder/plane branch that can bound a piece lies inside this ball around the origin.
    let mut reach = 0.0_f64;
    for sh in [a, b] {
        for v in &sh.vertices {
            reach = reach.max(dot3(v.p, v.p).sqrt());
        }
    }
    let span = IntersectionWindow {
        c: [0.0, 0.0, 0.0],
        r: 2.0 * reach + 1.0,
    };

    // Pair every face of one solid with every face of the other. Plane/plane pairs may meet only
    // where their boxes do not overlap; cylinder/cylinder pairs must not meet; plane/cylinder
    // pairs meet in closed circles, each of which cuts the planar face and the cylinder.
    let mut cuts: Vec<Cut> = Vec::new();
    let mut planar_cuts: BTreeMap<(usize, usize), Vec<usize>> = BTreeMap::new();
    let mut lateral_cuts: BTreeMap<(usize, usize), Vec<usize>> = BTreeMap::new();
    let mut contacts: Vec<Contact> = Vec::new();
    let mut contact_circles: BTreeMap<(usize, usize), Vec<CircleSpec>> = BTreeMap::new();
    let mut absorbed: BTreeSet<(usize, usize)> = BTreeSet::new();
    let mut nurbs_sections: Vec<NurbsSectionRecord> = Vec::new();
    let mut nurbs_cylinder_records: Vec<NurbsCylinderRecord> = Vec::new();

    let a_tris = solid_triangles(solids[0])?;
    let b_tris = solid_triangles(solids[1])?;
    let tris = [a_tris, b_tris];

    // Each coaxial contact cuts its host lateral at the guest's ends; the guest bore and the
    // overlapped band are dropped by the strip emission, and the guest's end circles share the
    // host's cut edges.
    let coaxial = coaxial_contacts(&laterals, &tris, tol);
    let mut coaxial_pairs: BTreeSet<(usize, usize)> = BTreeSet::new();
    let mut coaxial_skip: BTreeMap<usize, Vec<f64>> = BTreeMap::new();
    let mut coaxial_cuts: Vec<CoaxialCut> = Vec::with_capacity(coaxial.len());
    for c in &coaxial {
        let host = laterals[c.host];
        coaxial_pairs.insert((c.host.min(c.guest), c.host.max(c.guest)));
        let mut cut_ids: [Option<usize>; 2] = [None, None];
        for (slot, &h) in [c.lo, c.hi].iter().enumerate() {
            group_members(&mut coaxial_skip, c.host).push(h);
            if h <= host.lo.h + tol || h >= host.hi.h - tol {
                continue;
            }
            let id = cuts.len();
            cuts.push(Cut { lateral: c.host, h });
            group_members(&mut lateral_cuts, (host.side, host.face)).push(id);
            cut_ids[slot] = Some(id);
        }
        coaxial_cuts.push(CoaxialCut {
            host: c.host,
            guest: c.guest,
            lo: c.lo,
            hi: c.hi,
            cuts: cut_ids,
        });
    }

    let in_coaxial_overlap = |li: usize, p: P3| -> bool {
        coaxial_cuts.iter().any(|c| {
            if c.host != li && c.guest != li {
                return false;
            }
            let host = &laterals[c.host];
            let h = dot3(sub3(p, host.frame.o), host.frame.z);
            h > c.lo + tol && h < c.hi - tol
        })
    };

    // Only a union with a planar-planar pair needs the planar pass; every other operation keeps
    // the original single face-major order, so each refusal reason stays on the same surface pair.
    let planar_pass_needed = op == BooleanOp::Union
        && solids[0]
            .faces
            .iter()
            .any(|f| solids[0].surfaces.get(f.surface).is_some_and(|s| s.kind() == SurfaceKind::Plane))
        && solids[1]
            .faces
            .iter()
            .any(|f| solids[1].surfaces.get(f.surface).is_some_and(|s| s.kind() == SurfaceKind::Plane));

    {
        let sa: Side = 0;
        let sb: Side = 1;
        let phases: &[Option<bool>] = if planar_pass_needed {
            &[Some(true), Some(false)]
        } else {
            &[None]
        };
        for &planar_phase in phases {
            for fa in 0..solids[sa].faces.len() {
                for fb in 0..solids[sb].faces.len() {
                    let face_a = &solids[sa].faces[fa];
                    let face_b = &solids[sb].faces[fb];
                    let surf_a = &solids[sa].surfaces[face_a.surface];
                    let surf_b = &solids[sb].surfaces[face_b.surface];
                    let ka_kind = surf_a.kind();
                    let kb_kind = surf_b.kind();
                    let kinds = format!("{}/{}", surf_a.kind_str(), surf_b.kind_str());
                    let kinds_detail = format!("\"kinds\":{}", json_quote(&kinds));

                    // NURBS faces enter only against a plane or cylinder; NURBS x NURBS stays refused.
                    let nurbs_plane = (ka_kind == SurfaceKind::Nurbs
                        && kb_kind == SurfaceKind::Plane)
                        || (ka_kind == SurfaceKind::Plane && kb_kind == SurfaceKind::Nurbs);
                    let nurbs_cylinder = (ka_kind == SurfaceKind::Nurbs
                        && kb_kind == SurfaceKind::Cylinder)
                        || (ka_kind == SurfaceKind::Cylinder && kb_kind == SurfaceKind::Nurbs);
                    if ka_kind != SurfaceKind::Plane
                        && ka_kind != SurfaceKind::Cylinder
                        && !nurbs_plane
                        && !nurbs_cylinder
                    {
                        return unsupported("plane or cylinder faces", Some(&kinds_detail));
                    }
                    if kb_kind != SurfaceKind::Plane
                        && kb_kind != SurfaceKind::Cylinder
                        && !nurbs_plane
                        && !nurbs_cylinder
                    {
                        return unsupported("plane or cylinder faces", Some(&kinds_detail));
                    }
                    if let Some(want_plane_pair) = planar_phase {
                        let is_plane_pair =
                            ka_kind == SurfaceKind::Plane && kb_kind == SurfaceKind::Plane;
                        if is_plane_pair != want_plane_pair {
                            continue;
                        }
                    }
                    if ka_kind == SurfaceKind::Cylinder && kb_kind == SurfaceKind::Cylinder {
                        if let (Some(&ia), Some(&ib)) =
                            (lateral_index.get(&(sa, fa)), lateral_index.get(&(sb, fb)))
                        {
                            if coaxial_pairs.contains(&(ia.min(ib), ia.max(ib))) {
                                continue;
                            }
                        }
                    }

                    let opts = IntersectOptions {
                        window: Some(span),
                        ids: Some([sa, sb]),
                    };
                    let r = intersect_surfaces(surf_a, surf_b, tol, Some(&opts))?;
                    let partial = r.partials.first();
                    let coplanar = ka_kind == SurfaceKind::Plane
                        && kb_kind == SurfaceKind::Plane
                        && partial.is_some_and(|p| p.code == IntersectionPartialCode::SsiCoincident);

                    if ka_kind == SurfaceKind::Cylinder
                        && kb_kind == SurfaceKind::Cylinder
                        && partial.is_some_and(|p| p.code == IntersectionPartialCode::SsiCoincident)
                    {
                        let la = lateral_index.get(&(sa, fa)).and_then(|&i| laterals.get(i));
                        let lb = lateral_index.get(&(sb, fb)).and_then(|&i| laterals.get(i));
                        let (Some(la), Some(lb)) = (la, lb) else {
                            return unsupported("a cylinder in the index", Some(&kinds_detail));
                        };
                        if axial_overlap(la, lb) <= tol {
                            continue;
                        }
                        return unsupported("coaxial cylinders that overlap", Some(&kinds_detail));
                    }

                    if nurbs_cylinder {
                        let join_inputs: Vec<JoinBranch> = r
                            .branches
                            .iter()
                            .map(|br| JoinBranch {
                                closed: br.closed,
                                ends: [curve_point(&br.curve, br.t0), curve_point(&br.curve, br.t1)],
                                stops: None,
                            })
                            .collect();
                        let chains = join_branches(&join_inputs, tol * 10.0);
                        let loops = closed_hole_loops(&chains, partial.map(|p| p.code.as_str()))?;
                        if loops.is_empty() {
                            continue;
                        }
                        let nurbs_is_a = ka_kind == SurfaceKind::Nurbs;
                        let branch = r.branches.first();
                        let section_parts = branch.and_then(|br| {
                            if loops.len() != 1 || r.branches.len() != 1 || !br.closed {
                                return None;
                            }
                            let Curve::Nurbs(ref curve) = br.curve else {
                                return None;
                            };
                            let on_wall_pc = if nurbs_is_a { &br.on_a } else { &br.on_b };
                            let on_cyl_pc = if nurbs_is_a { &br.on_b } else { &br.on_a };
                            let BranchPCurve::Exact(PCurve::Nurbs(ref on_wall)) = *on_wall_pc else {
                                return None;
                            };
                            let BranchPCurve::Exact(PCurve::Nurbs(ref on_cyl)) = *on_cyl_pc else {
                                return None;
                            };
                            Some((
                                curve.clone(),
                                on_wall.clone(),
                                on_cyl.clone(),
                                br.t0,
                                br.t1,
                            ))
                        });
                        let Some((curve, on_wall, on_cylinder, t0, t1)) = section_parts else {
                            return unsupported(
                                "nurbs-assembly-pending",
                                Some(&format!(
                                    "\"reason\":\"cylinder-hole-assembly\",\"loops\":{}",
                                    loops.len()
                                )),
                            );
                        };
                        let wall_face = if nurbs_is_a { fa } else { fb };
                        nurbs_cylinder_records.push(NurbsCylinderRecord {
                            wall_side: if nurbs_is_a { sa } else { sb },
                            lateral_side: if nurbs_is_a { sb } else { sa },
                            lateral_face: if nurbs_is_a { fb } else { fa },
                            section: NurbsCylinderSection {
                                wall_face,
                                curve,
                                on_wall,
                                on_cylinder,
                                t0,
                                t1,
                            },
                        });
                        continue;
                    }

                    if let Some(p) = partial {
                        if !coplanar {
                            return brep_fail(
                                p.code.as_detail_code(),
                                "a tangent or unsupported surface pair",
                                None,
                            );
                        }
                    }
                    if r.branches.is_empty() && !coplanar {
                        continue;
                    }

                    if ka_kind == SurfaceKind::Plane && kb_kind == SurfaceKind::Plane {
                        // A section-capped host cap meets its tool's split pieces only along their
                        // shared section edge.
                        let ka = (sa, fa);
                        let kb = (sb, fb);
                        if (section_holes.contains_key(&ka) && section_pieces.contains(&kb))
                            || (section_holes.contains_key(&kb) && section_pieces.contains(&ka))
                        {
                            continue;
                        }
                        // A section piece lying inside the other solid is discarded by union, so
                        // its edge contact with that solid's face needs no cut.
                        let inside_piece = |side: Side, face: usize, other: Side| -> bool {
                            if !section_pieces.contains(&(side, face)) {
                                return false;
                            }
                            planar_interior(solids[side], face)
                                .is_ok_and(|p| inside_solid(&tris[other], p))
                        };
                        if !coplanar && (inside_piece(sa, fa, sb) || inside_piece(sb, fb, sa)) {
                            continue;
                        }
                        // Coplanar or crossing planes only matter where their own loops meet;
                        // disjoint loops never do.
                        let box_a = bounds_of(&loop_samples(solids[sa], fa));
                        let box_b = bounds_of(&loop_samples(solids[sb], fb));
                        if !boxes_meet(box_a, box_b, tol) {
                            continue;
                        }
                        if coplanar && op == BooleanOp::Union {
                            if let Some(g) = same_side_absorbed(
                                solids,
                                FaceRef { side: sa, face: fa },
                                FaceRef { side: sb, face: fb },
                            ) {
                                absorbed.insert((g.side, g.face));
                                continue;
                            }
                        }
                        let c = if coplanar && op == BooleanOp::Union {
                            planar_contact_either(
                                solids,
                                FaceRef { side: sa, face: fa },
                                FaceRef { side: sb, face: fb },
                                tol,
                            )?
                        } else {
                            None
                        };
                        let Some(contact) = c else {
                            if has_only_planar_faces(solids) {
                                return boolean_planar_cross(solids, tol, op);
                            }
                            if let Some(carried) =
                                boolean_planar_cross_carrying_holes(solids, tol, op)
                            {
                                return carried;
                            }
                            // Reaching here means a curved face is present (the all-planar case
                            // returned above), so the missing piece is a planar arrangement that
                            // carries circle loops, not the planar cut graph.
                            return unsupported(
                                "planar faces that meet along a line",
                                Some(&format!(
                                    "{kinds_detail},\"reason\":\"planar-chord-with-curved-solid\""
                                )),
                            );
                        };
                        let mut circles = Vec::new();
                        if let Some(outer) =
                            loop_circle(solids[contact.guest.side], contact.guest_outer)
                        {
                            circles.push(outer);
                        }
                        for &(_, guest_hole) in &contact.pairs {
                            if let Some(hc) = loop_circle(solids[contact.guest.side], guest_hole) {
                                circles.push(hc);
                            }
                        }
                        for key in [(sa, fa), (sb, fb)] {
                            group_members(&mut contact_circles, key).extend_from_slice(&circles);
                        }
                        contacts.push(contact);
                        continue;
                    }

                    if ka_kind == SurfaceKind::Cylinder && kb_kind == SurfaceKind::Cylinder {
                        return unsupported("cylinders that meet", Some(&kinds_detail));
                    }

                    if nurbs_plane {
                        if r.branches.is_empty() {
                            continue;
                        }
                        let plane_side_n = if ka_kind == SurfaceKind::Plane { sa } else { sb };
                        let plane_face_n = if ka_kind == SurfaceKind::Plane { fa } else { fb };
                        let clip_refs: Vec<ClipBranchRef<'_>> = r
                            .branches
                            .iter()
                            .map(|br| ClipBranchRef {
                                curve: &br.curve,
                                t0: br.t0,
                                t1: br.t1,
                            })
                            .collect();
                        let plane_loop_pts = solids[plane_side_n]
                            .faces
                            .get(plane_face_n)
                            .and_then(|f| f.loops.first().copied())
                            .map_or_else(Vec::new, |l| loop_points(solids[plane_side_n], l, true));
                        let clipped = clip_nurbs_branches(
                            &clip_refs,
                            &plane_loop_pts,
                            outward_normal(solids[plane_side_n], plane_face_n),
                            tol,
                        )?;
                        let nurbs_is_a = ka_kind == SurfaceKind::Nurbs;
                        for ci in clipped {
                            let br = r.branches[ci.branch].clone();
                            nurbs_sections.push(NurbsSectionRecord {
                                wall_face: if nurbs_is_a { fa } else { fb },
                                plate_face: plane_face_n,
                                wall_side: if nurbs_is_a { sa } else { sb },
                                plate_side: plane_side_n,
                                nurbs_is_a,
                                branch: br,
                                t0: ci.t0,
                                t1: ci.t1,
                                p0: ci.p0,
                                p1: ci.p1,
                            });
                        }
                        continue;
                    }

                    let plane_side = if ka_kind == SurfaceKind::Plane { sa } else { sb };
                    let plane_face = if ka_kind == SurfaceKind::Plane { fa } else { fb };
                    let lateral_side = 1 - plane_side;
                    let lateral_face = if ka_kind == SurfaceKind::Plane { fb } else { fa };
                    let Some(&li) = lateral_index.get(&(lateral_side, lateral_face)) else {
                        return unsupported(
                            "a cylinder in the index",
                            Some(&format!("\"face\":{lateral_face}")),
                        );
                    };
                    let lat = laterals[li];

                    // A planar face whose every sampled point lies strictly inside the cylinder's
                    // radius cannot meet its lateral surface; the convex footprint then stays
                    // inside the disc, so no branch exists.
                    let footprint = loop_samples(solids[plane_side], plane_face);
                    let inside_disc = footprint.iter().all(|&q| {
                        let w = sub3(q, lat.frame.o);
                        let along = dot3(w, lat.frame.z);
                        let perp = sub3(
                            w,
                            [
                                lat.frame.z[0] * along,
                                lat.frame.z[1] * along,
                                lat.frame.z[2] * along,
                            ],
                        );
                        dot3(perp, perp).sqrt() < lat.radius - tol
                    });
                    if inside_disc && !footprint.is_empty() {
                        continue;
                    }

                    let empty_circles: &[CircleSpec] = &[];
                    let face_circles = contact_circles
                        .get(&(plane_side, plane_face))
                        .map_or(empty_circles, Vec::as_slice);
                    let empty_skip: &[f64] = &[];
                    let skip_ends = coaxial_skip
                        .get(&li)
                        .map_or(empty_skip, Vec::as_slice);

                    for branch in &r.branches {
                        if is_contact_cap(branch, &lat, face_circles, tol) {
                            continue;
                        }
                        let Some(h) = circle_on_cylinder(
                            branch,
                            &lat,
                            solids[plane_side],
                            plane_face,
                            surf_a,
                            surf_b,
                            tol,
                            skip_ends,
                        )?
                        else {
                            continue;
                        };
                        let dup = cuts
                            .iter()
                            .any(|c| c.lateral == li && (c.h - h).abs() < tol);
                        if dup {
                            return unsupported("a circle reached by two faces", None);
                        }
                        let id = cuts.len();
                        cuts.push(Cut { lateral: li, h });
                        group_members(&mut planar_cuts, (plane_side, plane_face)).push(id);
                        group_members(&mut lateral_cuts, (lateral_side, lateral_face)).push(id);
                    }
                }
            }
        }
    }

    let a_pts: Vec<P3> = a.vertices.iter().map(|v| v.p).collect();
    let a_box = bounds_of(&a_pts);
    let diag = dist3(a_box.lo, a_box.hi);

    if !nurbs_cylinder_records.is_empty() {
        // S4: NURBS walls with one cylinder, each section a closed loop; bare union only.
        let rec = &nurbs_cylinder_records[0];
        let same_lateral = nurbs_cylinder_records.iter().all(|x| {
            x.lateral_side == rec.lateral_side
                && x.lateral_face == rec.lateral_face
                && x.wall_side == rec.wall_side
        });
        let lat = lateral_index
            .get(&(rec.lateral_side, rec.lateral_face))
            .and_then(|&i| laterals.get(i));
        let bare = op == BooleanOp::Union
            && same_lateral
            && nurbs_sections.is_empty()
            && cuts.is_empty()
            && contacts.is_empty()
            && absorbed.is_empty()
            && coaxial.is_empty()
            && section_holes.is_empty()
            && section_pieces.is_empty();
        let Some(lat) = lat.filter(|_| bare) else {
            return unsupported(
                "nurbs-assembly-pending",
                Some("\"reason\":\"cylinder-hole-assembly\""),
            );
        };
        let wall_side = rec.wall_side;
        let lateral_side = rec.lateral_side;
        let sections: Vec<NurbsCylinderSection> = nurbs_cylinder_records
            .into_iter()
            .map(|x| x.section)
            .collect();
        return union_nurbs_cylinder(NurbsCylinderUnionInput {
            solids,
            wall_side,
            lateral_side,
            lateral: CylinderLateral {
                frame: lat.frame,
                radius: lat.radius,
                lo: lat.lo,
                hi: lat.hi,
                face: lat.face,
            },
            sections: &sections,
            diag,
            tol,
            inside: |side, p| inside_solid(&tris[side], p),
        });
    }

    if !nurbs_sections.is_empty() {
        // S2b2: only the bare union of one NURBS wall with one plate is assembled. Any other
        // planar or cylinder work in the same pair loop keeps its refusal by name.
        let bare_union = op == BooleanOp::Union
            && cuts.is_empty()
            && contacts.is_empty()
            && absorbed.is_empty()
            && coaxial.is_empty()
            && section_holes.is_empty()
            && section_pieces.is_empty()
            && nurbs_sections.iter().all(|s| s.wall_side != s.plate_side);
        if !bare_union {
            return unsupported(
                "nurbs-assembly-pending",
                Some(&format!("\"sections\":{}", nurbs_sections.len())),
            );
        }
        let wall_side = nurbs_sections[0].wall_side;
        if nurbs_sections.iter().any(|s| s.wall_side != wall_side) {
            return unsupported(
                "nurbs-assembly-pending",
                Some("\"reason\":\"walls-on-both-solids\""),
            );
        }
        let mut sections = Vec::with_capacity(nurbs_sections.len());
        for s in nurbs_sections {
            let on_wall = if s.nurbs_is_a {
                &s.branch.on_a
            } else {
                &s.branch.on_b
            };
            let on_plate = if s.nurbs_is_a {
                &s.branch.on_b
            } else {
                &s.branch.on_a
            };
            let (
                Curve::Nurbs(curve),
                BranchPCurve::Exact(PCurve::Nurbs(on_wall)),
                BranchPCurve::Exact(PCurve::Nurbs(on_plate)),
            ) = (&s.branch.curve, on_wall, on_plate)
            else {
                return unsupported(
                    "nurbs-assembly-pending",
                    Some("\"reason\":\"section-pcurve-kind\""),
                );
            };
            sections.push(NurbsSection {
                wall_face: s.wall_face,
                plate_face: s.plate_face,
                curve: curve.clone(),
                on_wall: on_wall.clone(),
                on_plate: on_plate.clone(),
                t0: s.t0,
                t1: s.t1,
                p0: s.p0,
                p1: s.p1,
            });
        }
        return union_nurbs_plane(NurbsPlaneUnionInput {
            solids,
            wall_side,
            sections: &sections,
            diag,
            tol,
            inside: |side, p| inside_solid(&tris[side], p),
        });
    }

    let mut out = ShapeAssembler::create(diag.max(tol), ToleranceOptions::default())?;
    let mut copiers = [Copier::new(solids[0]), Copier::new(solids[1])];
    let mut circle_edges: BTreeMap<usize, usize> = BTreeMap::new();
    let mut seam_edges: BTreeMap<(usize, usize), usize> = BTreeMap::new();

    // A piece of side `side` survives when its location against the other solid matches the rule.
    let keep = |side: Side, inside_other: bool| -> bool {
        match op {
            BooleanOp::Union => !inside_other,
            BooleanOp::Intersection => inside_other,
            BooleanOp::Difference => {
                if side == 0 {
                    !inside_other
                } else {
                    inside_other
                }
            }
        }
    };
    // A surviving piece of `b` inside `a` faces into the void a difference leaves, so its normal flips.
    let flip = |side: Side| -> bool { op == BooleanOp::Difference && side == 1 };

    // Coincident bore circles of a contact are one edge: the guest's copy reuses the host's.
    for c in &contacts {
        for &(host_hole, guest_hole) in &c.pairs {
            let host_edge =
                copiers[c.host.side].edge(&mut out, loop_edge_of(solids[c.host.side], host_hole));
            copiers[c.guest.side].alias(loop_edge_of(solids[c.guest.side], guest_hole), host_edge);
        }
    }

    // A coaxial guest's end circles are the host's cut circles at the same heights (or the host's own end).
    for c in &coaxial_cuts {
        let host = &laterals[c.host];
        let guest = &laterals[c.guest];
        for end in [guest.lo, guest.hi] {
            let eh = dot3(
                sub3(seam_point(&guest.frame, guest.radius, end.h), host.frame.o),
                host.frame.z,
            );
            let k = if (eh - c.lo).abs() <= tol { 0 } else { 1 };
            let target = match c.cuts[k] {
                Some(cut) => {
                    get_or_create_circle_edge(&mut out, &mut circle_edges, &cuts, &laterals, cut)
                }
                None => {
                    let host_end_edge = if k == 0 { host.lo.edge } else { host.hi.edge };
                    copiers[host.side].edge(&mut out, host_end_edge)
                }
            };
            copiers[guest.side].alias(end.edge, target);
        }
    }

    let mut hosts_of: BTreeMap<(usize, usize), Vec<usize>> = BTreeMap::new();
    let mut guest_faces: BTreeSet<(usize, usize)> = BTreeSet::new();
    for (idx, c) in contacts.iter().enumerate() {
        group_members(&mut hosts_of, (c.host.side, c.host.face)).push(idx);
        guest_faces.insert((c.guest.side, c.guest.face));
    }

    let mut faces: Vec<usize> = Vec::new();
    for (side, &shape) in solids.iter().enumerate() {
        let other = 1 - side;
        for (f, face) in shape.faces.iter().enumerate() {
            let surf = copiers[side].surface(&mut out, face.surface);
            let reversed = face.reversed != flip(side);
            let surface_kind = shape.surfaces[face.surface].kind();

            if surface_kind == SurfaceKind::Plane {
                let key = (side, f);
                if guest_faces.contains(&key) || absorbed.contains(&key) {
                    continue;
                }
                if let Some(hosted_indices) = hosts_of.get(&key) {
                    if planar_cuts.get(&key).is_some_and(|v| !v.is_empty()) {
                        return unsupported(
                            "a planar contact face with a cylinder cut",
                            Some(&format!("\"face\":{f}")),
                        );
                    }
                    let Some(outer) = face
                        .loops
                        .iter()
                        .copied()
                        .find(|&l| shape.loops.get(l).is_none_or(|lp| lp.outer))
                    else {
                        return unsupported(
                            "a planar face with an outer loop",
                            Some(&format!("\"face\":{f}")),
                        );
                    };
                    let mut matched_host = BTreeSet::new();
                    for &ci in hosted_indices {
                        for &(host_hole, _) in &contacts[ci].pairs {
                            matched_host.insert(host_hole);
                        }
                    }
                    let mut loop_ids = Vec::new();
                    let outer_edges = copiers[side].loop_edges(&mut out, outer, false);
                    loop_ids.push(out.add_loop(surf, &outer_edges, true)?);
                    for &l in &face.loops {
                        if l == outer || matched_host.contains(&l) {
                            continue;
                        }
                        let hole_edges = copiers[side].loop_edges(&mut out, l, false);
                        loop_ids.push(out.add_loop(surf, &hole_edges, false)?);
                    }
                    for &ci in hosted_indices {
                        let c = &contacts[ci];
                        let guest_edges =
                            copiers[c.guest.side].loop_edges(&mut out, c.guest_outer, false);
                        loop_ids.push(out.add_loop(surf, &guest_edges, false)?);
                    }
                    faces.push(out.face(
                        surf,
                        loop_ids,
                        reversed,
                        face.label.clone(),
                        face.role.clone(),
                    ));
                    continue;
                }
                if let Some(hole) = section_holes.get(&key) {
                    // Union keeps the cap outside the tool's section: the inner loop is the
                    // section polygon.
                    let outer = face
                        .loops
                        .iter()
                        .copied()
                        .find(|&l| shape.loops.get(l).is_none_or(|lp| lp.outer));
                    let Some(outer) = outer.filter(|_| face.loops.len() == 1) else {
                        return unsupported(
                            "a section cap with one outer loop",
                            Some(&format!("\"face\":{f}")),
                        );
                    };
                    let outer_edges = copiers[side].loop_edges(&mut out, outer, false);
                    let outer_id = out.add_loop(surf, &outer_edges, true)?;
                    let hole_edges: Vec<LoopEdge> = hole
                        .edges
                        .iter()
                        .map(|&e| LoopEdge::new(copiers[hole.tool].edge(&mut out, e)))
                        .collect();
                    let hole_id = out.add_loop(surf, &hole_edges, false)?;
                    faces.push(out.face(
                        surf,
                        vec![outer_id, hole_id],
                        reversed,
                        face.label.clone(),
                        face.role.clone(),
                    ));
                    continue;
                }
                let cs = planar_cuts.get(&key).map_or(&[][..], Vec::as_slice);
                if cs.is_empty() {
                    let p = planar_interior(shape, f)?;
                    if !keep(side, inside_solid(&tris[other], p)) {
                        continue;
                    }
                    let copied = copiers[side].face(&mut out, face, reversed, false)?;
                    faces.push(copied);
                    continue;
                }
                let outers: Vec<usize> = face
                    .loops
                    .iter()
                    .copied()
                    .filter(|&l| shape.loops.get(l).is_none_or(|lp| lp.outer))
                    .collect();
                let holes: Vec<usize> = face
                    .loops
                    .iter()
                    .copied()
                    .filter(|&l| shape.loops.get(l).is_some_and(|lp| !lp.outer))
                    .collect();
                if cs.len() != 1 || outers.len() != 1 {
                    return unsupported(
                        "one circle on a planar face with one outer loop",
                        Some(&format!("\"face\":{f}")),
                    );
                }
                let outer_loop = outers[0];
                let cut_id = cs[0];
                let c = cuts[cut_id];
                let lat = laterals[c.lateral];
                let center = axis_point(&lat.frame, c.h);
                let disc_inside = inside_solid(&tris[other], center);
                // The disc and the annulus are the two pieces of the planar face cut by the
                // circle. Holes that already bound the face go with the piece that contains them.
                // Each piece is built only when kept, so no unused loop is left behind.
                let mut holes_in = Vec::new();
                let mut holes_out = Vec::new();
                for l in holes {
                    if dist3(loop_first_point(shape, l), center) < lat.radius {
                        holes_in.push(l);
                    } else {
                        holes_out.push(l);
                    }
                }
                let keep_annulus = keep(side, !disc_inside);
                let keep_disc = keep(side, disc_inside);
                if keep_annulus {
                    let mut loop_ids = Vec::new();
                    let outer_edges = copiers[side].loop_edges(&mut out, outer_loop, false);
                    loop_ids.push(out.add_loop(surf, &outer_edges, true)?);
                    for l in holes_out {
                        let he = copiers[side].loop_edges(&mut out, l, false);
                        loop_ids.push(out.add_loop(surf, &he, false)?);
                    }
                    let ce = get_or_create_circle_edge(
                        &mut out,
                        &mut circle_edges,
                        &cuts,
                        &laterals,
                        cut_id,
                    );
                    loop_ids.push(out.add_loop(surf, &[LoopEdge::new(ce)], false)?);
                    faces.push(out.face(
                        surf,
                        loop_ids,
                        reversed,
                        face.label.clone(),
                        face.role.clone(),
                    ));
                }
                if keep_disc {
                    let mut loop_ids = Vec::new();
                    let ce = get_or_create_circle_edge(
                        &mut out,
                        &mut circle_edges,
                        &cuts,
                        &laterals,
                        cut_id,
                    );
                    loop_ids.push(out.add_loop(surf, &[LoopEdge::new(ce)], true)?);
                    for l in holes_in {
                        let he = copiers[side].loop_edges(&mut out, l, false);
                        loop_ids.push(out.add_loop(surf, &he, false)?);
                    }
                    faces.push(out.face(
                        surf,
                        loop_ids,
                        reversed,
                        face.label.clone(),
                        face.role.clone(),
                    ));
                }
                continue;
            }

            let Some(&li) = lateral_index.get(&(side, f)) else {
                return unsupported(
                    "a lateral face in the index",
                    Some(&format!("\"face\":{f}")),
                );
            };
            let lat = laterals[li];
            let cs = lateral_cuts.get(&(side, f)).map_or(&[][..], Vec::as_slice);
            if cs.is_empty() {
                let mid = seam_point(&lat.frame, lat.radius, (lat.lo.h + lat.hi.h) / 2.0);
                if in_coaxial_overlap(li, mid) {
                    continue;
                }
                if !keep(side, inside_solid(&tris[other], mid)) {
                    continue;
                }
                let copied = copiers[side].face(&mut out, face, reversed, false)?;
                faces.push(copied);
                continue;
            }
            let mut bounds = Vec::with_capacity(cs.len() + 2);
            bounds.push(StripBound {
                h: lat.lo.h,
                edge: BoundEdge::Original(lat.lo.edge),
            });
            for &id in cs {
                bounds.push(StripBound {
                    h: cuts[id].h,
                    edge: BoundEdge::Cut(id),
                });
            }
            bounds.push(StripBound {
                h: lat.hi.h,
                edge: BoundEdge::Original(lat.hi.edge),
            });
            bounds.sort_by(|x, y| x.h.total_cmp(&y.h));

            for pair in bounds.windows(2) {
                let lo = pair[0];
                let hi = pair[1];
                let mid = seam_point(&lat.frame, lat.radius, (lo.h + hi.h) / 2.0);
                if in_coaxial_overlap(li, mid) {
                    continue;
                }
                if !keep(side, inside_solid(&tris[other], mid)) {
                    continue;
                }
                let lo_edge = match lo.edge {
                    BoundEdge::Original(e) => copiers[side].edge(&mut out, e),
                    BoundEdge::Cut(id) => get_or_create_circle_edge(
                        &mut out,
                        &mut circle_edges,
                        &cuts,
                        &laterals,
                        id,
                    ),
                };
                let hi_edge = match hi.edge {
                    BoundEdge::Original(e) => copiers[side].edge(&mut out, e),
                    BoundEdge::Cut(id) => get_or_create_circle_edge(
                        &mut out,
                        &mut circle_edges,
                        &cuts,
                        &laterals,
                        id,
                    ),
                };
                let seam_edge = get_or_create_seam_edge(&mut out, &mut seam_edges, &lat, lo.h, hi.h);
                let strip_loop = out.add_loop(
                    surf,
                    &[
                        LoopEdge::new(lo_edge),
                        LoopEdge::new(seam_edge),
                        LoopEdge::new(hi_edge),
                        LoopEdge::new(seam_edge),
                    ],
                    true,
                )?;
                faces.push(out.face(
                    surf,
                    vec![strip_loop],
                    reversed,
                    face.label.clone(),
                    face.role.clone(),
                ));
            }
        }
    }

    out.shell(faces);
    out.finish()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::brep::build::{
        build_box, build_cylinder, build_sphere, BoxOptions, CylinderOptions, SphereOptions,
    };
    use crate::brep::measure::measure;
    use crate::brep::surfaces::make_frame;
    use crate::brep::sweep::{sweep, SweepOptions};
    use crate::brep::transform::{axis_rotation, transform_shape, Placement, IDENTITY_PLACEMENT};
    use crate::brep::vec::HALF_PI;
    use crate::dmath::acos;

    fn make_box(size: P3, center: P3) -> BrepShape {
        build_box(&BoxOptions {
            size,
            frame: Some(make_frame(center, [0.0, 0.0, 1.0], Some([1.0, 0.0, 0.0]))),
            ..Default::default()
        })
        .unwrap()
    }

    fn make_cyl(radius: f64, height: f64, center: P3) -> BrepShape {
        let raw = build_cylinder(&CylinderOptions {
            radius,
            height,
            ..Default::default()
        })
        .unwrap();
        transform_shape(
            &raw,
            &Placement {
                rot: IDENTITY_PLACEMENT.rot,
                t: center,
            },
        )
        .unwrap()
    }

    fn assert_close(actual: f64, expected: f64, tol: f64) {
        let err = (actual - expected).abs();
        assert!(
            err < tol,
            "actual={actual}, expected={expected}, err={err} >= tol={tol}"
        );
    }

    #[test]
    fn box_box_union_difference_and_intersection() {
        let a = make_box([4.0, 2.0, 2.0], [0.0, 0.0, 0.0]);
        let b = make_box([2.0, 2.0, 2.0], [1.5, 0.5, 0.0]);
        // Overlap x in [0.5, 2.0] (1.5), y in [-0.5, 1.0] (1.5), z in [-1.0, 1.0] (2.0) => vol 4.5
        let va = 16.0;
        let vb = 8.0;
        let v_inter = 4.5;

        let u = boolean_solids(&a, &b, BooleanOp::Union).unwrap();
        assert!(validate(&u).ok);
        assert_close(measure(&u).unwrap().volume, va + vb - v_inter, 1e-8);

        let d = boolean_solids(&a, &b, BooleanOp::Difference).unwrap();
        assert!(validate(&d).ok);
        assert_close(measure(&d).unwrap().volume, va - v_inter, 1e-8);

        let i = boolean_solids(&a, &b, BooleanOp::Intersection).unwrap();
        assert!(validate(&i).ok);
        assert_close(measure(&i).unwrap().volume, v_inter, 1e-8);
    }

    #[test]
    fn box_cylinder_through_hole_blind_hole_and_boss() {
        let plate = make_box([6.0, 6.0, 2.0], [0.0, 0.0, 0.0]);

        // Through-hole: cylinder spans z in [-2, 2], plate z in [-1, 1]
        let through = make_cyl(0.8, 4.0, [0.0, 0.0, 0.0]);
        let drilled = boolean_solids(&plate, &through, BooleanOp::Difference).unwrap();
        assert!(validate(&drilled).ok);
        let expected_through = 6.0 * 6.0 * 2.0 - PI * 0.8 * 0.8 * 2.0;
        assert_close(measure(&drilled).unwrap().volume, expected_through, 1e-8);

        // Blind-hole: cylinder spans z in [0, 3] (radius 0.8), enters top face z=1 by depth 1
        let blind = make_cyl(0.8, 3.0, [0.0, 0.0, 1.5]);
        let pocket = boolean_solids(&plate, &blind, BooleanOp::Difference).unwrap();
        assert!(validate(&pocket).ok);
        let expected_blind = 6.0 * 6.0 * 2.0 - PI * 0.8 * 0.8 * 1.0;
        assert_close(measure(&pocket).unwrap().volume, expected_blind, 1e-8);

        // Boss union: cylinder spans z in [0, 3], adds height 2 above top face z=1
        let boss = boolean_solids(&plate, &blind, BooleanOp::Union).unwrap();
        assert!(validate(&boss).ok);
        let expected_boss = 6.0 * 6.0 * 2.0 + PI * 0.8 * 0.8 * 2.0;
        assert_close(measure(&boss).unwrap().volume, expected_boss, 1e-8);

        // Intersection of plate and blind cylinder: cylinder of height 1 inside plate
        let inter = boolean_solids(&plate, &blind, BooleanOp::Intersection).unwrap();
        assert!(validate(&inter).ok);
        let expected_inter = PI * 0.8 * 0.8 * 1.0;
        assert_close(measure(&inter).unwrap().volume, expected_inter, 1e-8);
    }

    #[test]
    fn coaxial_cylinder_cylinder_difference_and_contact_union() {
        let outer = make_cyl(3.0, 2.0, [0.0, 0.0, 0.0]);
        let inner = make_cyl(1.0, 4.0, [0.0, 0.0, 0.0]);
        let tube = boolean_solids(&outer, &inner, BooleanOp::Difference).unwrap();
        assert!(validate(&tube).ok);
        let expected_tube = PI * (9.0 - 1.0) * 2.0;
        assert_close(measure(&tube).unwrap().volume, expected_tube, 1e-8);

        // Coaxial equal-radius pin inserted through the tube's bore (material on opposite sides of
        // the shared r=1 wall): tube bore spans z in [-1, 1], wholly inside pin z in [-2, 2].
        let pin = make_cyl(1.0, 4.0, [0.0, 0.0, 0.0]);
        let joined = boolean_solids(&tube, &pin, BooleanOp::Union).unwrap();
        assert!(validate(&joined).ok);
        let expected_joined = expected_tube + PI * 1.0 * 1.0 * 4.0;
        assert_close(measure(&joined).unwrap().volume, expected_joined, 1e-8);

        // Coaxial equal-radius difference stays refused rather than guessing.
        assert!(boolean_solids(&tube, &pin, BooleanOp::Difference).is_err());
    }

    #[test]
    fn sphere_box_refuses_cleanly_as_ssi_unsupported() {
        let sph = build_sphere(&SphereOptions {
            radius: 1.0,
            ..Default::default()
        })
        .unwrap();
        let bx = make_box([2.0, 2.0, 2.0], [0.5, 0.0, 0.0]);
        let err = boolean_solids(&sph, &bx, BooleanOp::Union).unwrap_err();
        assert_eq!(err.code, "model-partial");
        assert!(err.detail_json.contains("\"brep\":\"brep-ssi-unsupported\""));
        assert!(err.detail_json.contains("\"kinds\":\"sphere/plane\""));
    }

    #[test]
    fn multi_hole_plate_chained_differences() {
        let mut plate = make_box([10.0, 6.0, 2.0], [0.0, 0.0, 0.0]);
        let centers = [[-3.0, -1.5, 0.0], [0.0, 0.0, 0.0], [3.0, 1.5, 0.0]];
        let r = 0.6;
        for c in centers {
            let drill = make_cyl(r, 4.0, c);
            plate = boolean_solids(&plate, &drill, BooleanOp::Difference).unwrap();
            assert!(validate(&plate).ok);
        }
        assert_eq!(plate.faces.len(), 6 + centers.len());
        let expected = 10.0 * 6.0 * 2.0 - (centers.len() as f64) * PI * r * r * 2.0;
        assert_close(measure(&plate).unwrap().volume, expected, 1e-8);
    }

    fn quarter_torus_stub() -> BrepShape {
        let sq = vec![[-0.25, -0.25], [0.25, -0.25], [0.25, 0.25], [-0.25, 0.25]];
        let frame = Frame {
            o: [0.0, 0.0, 0.0],
            x: [1.0, 0.0, 0.0],
            y: [0.0, 1.0, 0.0],
            z: [0.0, 0.0, 1.0],
        };
        sweep(&SweepOptions {
            profile: sq,
            holes: Vec::new(),
            path: Curve::Circle { frame, radius: 4.0 },
            range: Some([0.0, HALF_PI]),
            stations: Some(17),
            fit_tolerance: None,
            twist: None,
            x_hint: Some([0.0, 0.0, 1.0]),
            tol: None,
            max_tol: None,
            label: None,
            role: None,
        })
        .unwrap()
    }

    #[test]
    fn nurbs_wall_plus_plate_union_matches_analytic_volume() {
        let stub = quarter_torus_stub();
        let plate = make_box([1.0, 0.3, 0.2], [4.0, 0.35, 0.0]);
        let u = boolean_solids(&stub, &plate, BooleanOp::Union).unwrap();
        assert!(validate(&u).ok);

        let antideriv = |r2: f64, y: f64| -> f64 {
            (y / 2.0) * (r2 - y * y).sqrt() + (r2 / 2.0) * (HALF_PI - acos(y / r2.sqrt()))
        };
        let overlap_area = antideriv(4.25 * 4.25, 0.5)
            - antideriv(3.75 * 3.75, 0.5)
            - (antideriv(4.25 * 4.25, 0.2) - antideriv(3.75 * 3.75, 0.2));
        let analytic_union = HALF_PI + 1.0 * 0.3 * 0.2 - 0.2 * overlap_area;
        assert_close(measure(&u).unwrap().volume, analytic_union, 1e-3);
    }

    #[test]
    fn nurbs_wall_plus_cylinder_union_validates_and_matches_volume() {
        let stub = quarter_torus_stub();
        let rod = make_cyl(0.12, 1.0, [3.2, 2.4, 0.0]);
        let u = boolean_solids(&stub, &rod, BooleanOp::Union).unwrap();
        assert!(validate(&u).ok);

        let va = measure(&stub).unwrap().volume;
        let vb = measure(&rod).unwrap().volume;
        let vu = measure(&u).unwrap().volume;
        assert!(vu >= va.max(vb));
        assert!(vu <= va + vb);
        assert_close(vu, HALF_PI + 0.02262, 1e-3);
    }

    #[test]
    fn section_cap_rib_on_cylinder_union_validates_and_matches_volume() {
        let disc = make_cyl(10.0, 2.0, [0.0, 0.0, 0.0]);
        // Rib spans z in [0, 4], piercing top cap z = 1 inside radius 10.
        let rib = make_box([4.0, 1.0, 4.0], [2.0, 0.0, 2.0]);
        let u = boolean_solids(&disc, &rib, BooleanOp::Union).unwrap();
        assert!(validate(&u).ok);
        let expected = PI * 100.0 * 2.0 + 4.0 * 1.0 * 3.0;
        assert_close(measure(&u).unwrap().volume, expected, 1e-7);

        // Also test reversed operand order with rotated rib
        let rotated_rib = transform_shape(
            &rib,
            &Placement {
                rot: axis_rotation(2, 0.3),
                t: [0.0, 0.0, 0.0],
            },
        )
        .unwrap();
        let u2 = boolean_solids(&rotated_rib, &disc, BooleanOp::Union).unwrap();
        assert!(validate(&u2).ok);
        assert_close(measure(&u2).unwrap().volume, expected, 1e-7);
    }
}
