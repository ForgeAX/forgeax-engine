//! Subdivision support loops operator (`supportLoops`):
//! inserts one or two parallel edge loops at fixed metric offsets on both sides
//! of selected edges, tagging the resulting support strips with `"support"`.

use std::collections::{BTreeMap, BTreeSet, HashMap};

use crate::error::{KernelError, KernelErrorCode};
use crate::mesh::geom::{add, length, scale, sub};
use crate::mesh::rewrite::{rewrite_faces_with_parent, CornerSource, FaceRewrite};
use crate::mesh::{EditMesh, NONE};
use crate::ops::packet::{json_f64, BinReader, OpError, OpPacketResult, OpReportPacket};
use crate::ops::primitives::check_primitive_size;

struct EdgeSplit {
    vertices: Vec<i32>,
    t: Vec<f64>,
}

fn kernel_err_to_op_error(err: KernelError) -> OpError {
    let code = match err.code {
        KernelErrorCode::InvalidArgument
        | KernelErrorCode::InvalidValue
        | KernelErrorCode::InvalidHandle => "model-invalid-argument",
        KernelErrorCode::Precondition => "model-precondition",
        KernelErrorCode::Degenerate => "model-degenerate",
        KernelErrorCode::SelectionEmpty => "model-selection-empty",
        KernelErrorCode::SelectionCardinality => "model-selection-cardinality",
        KernelErrorCode::WorkBudget => "model-work-budget",
        KernelErrorCode::Cancelled => "model-cancelled",
        KernelErrorCode::CapabilityUnavailable => "model-capability-unavailable",
        KernelErrorCode::OpNoEffect => "model-op-no-effect",
        KernelErrorCode::Partial => "model-partial",
        KernelErrorCode::SolverDiverged => "model-solver-diverged",
        KernelErrorCode::Internal => "model-internal",
    };
    OpError::new(code, err.reason)
}

fn insert_edge_vertices(
    mesh: &mut EditMesh,
    e: i32,
    t: Vec<f64>,
    parent: &mut HashMap<i32, (i32, i32)>,
) -> Result<EdgeSplit, OpError> {
    let [a, b] = mesh.edge_vertices(e);
    let pa = mesh.position(a);
    let pb = mesh.position(b);
    let delta = sub(pb, pa);
    let mut vertices = Vec::with_capacity(t.len());
    for &s in &t {
        let p = add(pa, scale(delta, s));
        let v = mesh
            .add_vertex(p[0], p[1], p[2])
            .map_err(kernel_err_to_op_error)?;
        parent.insert(v, (a, b));
        vertices.push(v);
    }
    Ok(EdgeSplit { vertices, t })
}

/// Insert split vertices into a face loop, interpolating corner values along each split edge.
fn expanded_loop(
    mesh: &EditMesh,
    f: i32,
    splits: &HashMap<i32, EdgeSplit>,
) -> (Vec<CornerSource>, HashMap<i32, usize>) {
    let mut loop_cs: Vec<CornerSource> = Vec::new();
    let mut runs: HashMap<i32, usize> = HashMap::new();
    for h in mesh.face_halves(f) {
        loop_cs.push(CornerSource::from_corner(mesh.h_vert[h as usize], h));
        let Some(split) = splits.get(&(h >> 1)) else {
            continue;
        };
        runs.insert(h, loop_cs.len());
        let forward = (h & 1) == 0;
        let n = split.vertices.len();
        let next = mesh.h_next[h as usize];
        for k in 0..n {
            let i = if forward { k } else { n - 1 - k };
            let t = split.t[i];
            loop_cs.push(CornerSource::from_interp(
                split.vertices[i],
                h,
                next,
                if forward { t } else { 1.0 - t },
            ));
        }
    }
    (loop_cs, runs)
}

fn format_f64_array(values: &[f64]) -> String {
    let mut s = String::from("[");
    for (i, &v) in values.iter().enumerate() {
        if i > 0 {
            s.push(',');
        }
        s.push_str(&json_f64(v));
    }
    s.push(']');
    s
}

/// Core `supportLoops` operator over `EditMesh`.
pub fn support_loops(mesh: &mut EditMesh, selected: &[i32], offsets: &[f64]) -> OpPacketResult {
    if offsets.is_empty()
        || offsets.len() > 2
        || !offsets.iter().all(|&o| o.is_finite() && o > 0.0)
        || (offsets.len() == 2 && !(offsets[0] < offsets[1]))
    {
        let offset_json = if offsets.len() == 1 {
            json_f64(offsets[0])
        } else {
            format_f64_array(offsets)
        };
        return Err(
            OpError::invalid_argument("offset is one or two rising positive distances")
                .with_detail(format!("{{\"offset\":{offset_json}}}")),
        );
    }

    let chosen: BTreeSet<i32> = selected
        .iter()
        .copied()
        .filter(|&e| mesh.is_edge_alive(e))
        .collect();

    // Side faces (`face -> selected half-edge`) and per rung edge the selected vertex it is measured from.
    let mut sides: BTreeMap<i32, i32> = BTreeMap::new();
    let mut anchors: BTreeMap<i32, i32> = BTreeMap::new();

    for &e in &chosen {
        for h in [2 * e, 2 * e + 1] {
            let f = mesh.h_face[h as usize];
            if f == NONE {
                continue;
            }
            if sides.contains_key(&f) {
                return Err(
                    OpError::precondition("each side face touches one selected edge")
                        .with_detail(format!("{{\"face\":{f}}}"))
                        .with_hint(
                            "support corners and one-face strips with markSharp, or select one chain at a time",
                        ),
                );
            }
            sides.insert(f, h);
            let h_next = mesh.h_next[h as usize];
            let h_prev = mesh.h_prev[h as usize];
            let rungs = [
                (h_next, mesh.h_vert[h_next as usize]),
                (h_prev, mesh.h_vert[h as usize]),
            ];
            for (rung, anchor) in rungs {
                let edge = rung >> 1;
                if chosen.contains(&edge) {
                    return Err(
                        OpError::precondition("each side face touches one selected edge")
                            .with_detail(format!("{{\"face\":{f}}}"))
                            .with_hint(
                                "support corners and one-face strips with markSharp, or select one chain at a time",
                            ),
                    );
                }
                if let Some(&previous) = anchors.get(&edge) {
                    if previous != anchor {
                        return Err(OpError::precondition("a rung joins two selected edges")
                            .with_detail(format!("{{\"edge\":{edge}}}")));
                    }
                }
                anchors.insert(edge, anchor);
            }
        }
    }

    if sides.is_empty() {
        return Err(OpError::no_effect("a selected edge has a face"));
    }

    // Validate all rung lengths before mutating the mesh so failures are atomic.
    let mut planned_splits: Vec<(i32, Vec<f64>)> = Vec::with_capacity(anchors.len());
    for (&edge, &anchor) in &anchors {
        let [a, b] = mesh.edge_vertices(edge);
        let rung_length = length(sub(mesh.position(b), mesh.position(a)));
        let fractions: Vec<f64> = offsets.iter().map(|&o| o / rung_length).collect();
        let max_frac = *fractions.last().unwrap();
        if !max_frac.is_finite() || max_frac >= 0.5 {
            return Err(OpError::precondition(
                "every support offset stays below half of the rung it lies on",
            )
            .with_detail(format!(
                "{{\"edge\":{edge},\"rung\":{},\"offsets\":{}}}",
                json_f64(rung_length),
                format_f64_array(offsets)
            ))
            .with_hint("lower the offset or add a loop cut first"));
        }
        let t = if anchor == a {
            fractions
        } else {
            fractions.iter().rev().map(|&x| 1.0 - x).collect()
        };
        planned_splits.push((edge, t));
    }

    check_primitive_size(mesh, (planned_splits.len() as u128) * (offsets.len() as u128))
        .map_err(kernel_err_to_op_error)?;

    let mut parent: HashMap<i32, (i32, i32)> = HashMap::new();
    let mut splits: HashMap<i32, EdgeSplit> = HashMap::with_capacity(planned_splits.len());
    for (edge, t) in planned_splits {
        let split = insert_edge_vertices(mesh, edge, t, &mut parent)?;
        splits.insert(edge, split);
    }

    let mut rewrites: Vec<FaceRewrite> = Vec::new();
    let mut strips: Vec<usize> = Vec::with_capacity(sides.len());
    let mut touched: BTreeSet<i32> = BTreeSet::new();
    for &edge in anchors.keys() {
        for h in [2 * edge, 2 * edge + 1] {
            let f = mesh.h_face[h as usize];
            if f != NONE && !sides.contains_key(&f) {
                touched.insert(f);
            }
        }
    }
    for f in touched {
        let (lp, _) = expanded_loop(mesh, f, &splits);
        rewrites.push(FaceRewrite {
            face: f,
            loops: vec![lp],
        });
    }

    let count = offsets.len();
    for (&f, &h) in &sides {
        let (loop_cs, runs) = expanded_loop(mesh, f, &splits);
        let n = loop_cs.len() as isize;
        let at = |i: isize| -> CornerSource { loop_cs[i.rem_euclid(n) as usize].clone() };
        let start = loop_cs
            .iter()
            .position(|c| c.corner == Some(h))
            .ok_or_else(|| OpError::internal("selected half-edge missing in face loop"))?
            as isize;
        // Rung after the selected edge runs outward from b; the one before it ends at a.
        let out = *runs
            .get(&mesh.h_next[h as usize])
            .ok_or_else(|| OpError::internal("outgoing rung split missing"))?
            as isize;
        let back = (*runs
            .get(&mesh.h_prev[h as usize])
            .ok_or_else(|| OpError::internal("incoming rung split missing"))?
            + count
            - 1) as isize;
        let p = |k: usize| -> CornerSource { at(out + k as isize) };
        let q = |k: usize| -> CornerSource { at(back - k as isize) };

        let mut loops: Vec<Vec<CornerSource>> = Vec::with_capacity(count + 1);
        loops.push(vec![at(start), at(start + 1), p(0), q(0)]);
        for k in 1..count {
            loops.push(vec![q(k - 1), p(k - 1), p(k), q(k)]);
        }
        let mut rest: Vec<CornerSource> = Vec::new();
        let end = back - (count as isize) + 1;
        let mut i = out + (count as isize) - 1;
        loop {
            rest.push(at(i));
            if (i - end).rem_euclid(n) == 0 {
                break;
            }
            i += 1;
        }
        loops.push(rest);
        rewrites.push(FaceRewrite { face: f, loops });
        strips.push(rewrites.len() - 1);
    }

    let created = rewrite_faces_with_parent(mesh, &rewrites, &parent)
        .map_err(kernel_err_to_op_error)?;
    let tag = mesh.tag_index("support", true);
    let mut support: u32 = 0;
    for index in strips {
        for &face in created[index].iter().take(count) {
            mesh.add_tag(face, tag);
            support += 1;
        }
    }

    Ok(OpReportPacket::new().with_role("support", support))
}

/// Binary packet entrypoint for `supportLoops`.
///
/// Packet layout (little-endian):
/// 1. `edges`: `vec_i32` (`u32` count followed by `count * i32` edge IDs)
/// 2. `offsets`: `vec_f64` (`u32` count followed by `count * f64` distances in meters;
///    scalar `{ offset: d }` is encoded as a 1-element slice `[d]`)
pub fn exec_support_loops_packet(mesh: &mut EditMesh, reader: &mut BinReader<'_>) -> OpPacketResult {
    let edges = reader.vec_i32()?;
    let offsets = reader.vec_f64()?;
    support_loops(mesh, &edges, &offsets)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mesh::geom::{dot, face_centroid, face_normal};
    use crate::ops::primitives::{append_box, append_plane, Attribution};
    use crate::ops::subdivide::{subdivide, SubdivisionBoundary, SubdivisionScheme};

    fn folded_plane() -> EditMesh {
        let mut mesh = EditMesh::new();
        append_plane(&mut mesh, 1.0, 1.0, 4, 4, [0.0, 0.0, 0.0], Attribution::default()).unwrap();
        let angle = 40.0_f64.to_radians();
        let c = angle.cos();
        let s = angle.sin();
        let mut to_rotate = BTreeSet::new();
        for f in mesh.faces() {
            if face_centroid(&mesh, f)[1] > 0.01 {
                for v in mesh.face_vertices(f) {
                    to_rotate.insert(v);
                }
            }
        }
        for v in to_rotate {
            let [x, y, z] = mesh.position(v);
            mesh.set_position(v, x, c * y - s * z, s * y + c * z);
        }
        mesh
    }

    fn crease_edges(mesh: &EditMesh) -> Vec<i32> {
        let cos_thresh = 20.0_f64.to_radians().cos();
        mesh.edges()
            .into_iter()
            .filter(|&e| {
                if mesh.is_boundary_edge(e) {
                    return false;
                }
                let f0 = mesh.h_face[(e * 2) as usize];
                let f1 = mesh.h_face[(e * 2 + 1) as usize];
                dot(face_normal(mesh, f0), face_normal(mesh, f1)) < cos_thresh
            })
            .collect()
    }

    fn crease_sag(mesh: &mut EditMesh) -> f64 {
        let all_faces = mesh.faces();
        subdivide(
            mesh,
            &all_faces,
            2,
            SubdivisionScheme::CatmullClark,
            SubdivisionBoundary::EdgeAndCorner,
            10.0,
            100_000,
        )
        .unwrap();
        let mut sag = f64::INFINITY;
        for v in mesh.vertices() {
            let [x, y, z] = mesh.position(v);
            if x.abs() < 0.3 {
                sag = sag.min((y * y + z * z).sqrt());
            }
        }
        sag
    }

    fn encode_packet(edges: &[i32], offsets: &[f64]) -> Vec<u8> {
        let mut buf = Vec::new();
        buf.extend_from_slice(&(edges.len() as u32).to_le_bytes());
        for &e in edges {
            buf.extend_from_slice(&e.to_le_bytes());
        }
        buf.extend_from_slice(&(offsets.len() as u32).to_le_bytes());
        for &o in offsets {
            buf.extend_from_slice(&o.to_le_bytes());
        }
        buf
    }

    #[test]
    fn adds_one_or_two_support_loops_and_tags_strips() {
        let mut m = folded_plane();
        let edges = crease_edges(&m);
        let pkt = encode_packet(&edges, &[0.02]);
        let report = exec_support_loops_packet(&mut m, &mut BinReader::new(&pkt)).unwrap();
        assert_eq!(report.roles, vec![("support".to_string(), 8)]);
        assert_eq!(m.face_count(), 24);
        let tag = m.find_tag_index("support");
        assert!(tag >= 0);
        let tagged = m.faces().into_iter().filter(|&f| m.has_tag(f, tag)).count();
        assert_eq!(tagged, 8);

        let mut two = folded_plane();
        let edges2 = crease_edges(&two);
        let report2 = support_loops(&mut two, &edges2, &[0.01, 0.03]).unwrap();
        assert_eq!(report2.roles, vec![("support".to_string(), 16)]);
        assert_eq!(two.face_count(), 32);
        let tag2 = two.find_tag_index("support");
        let tagged2 = two
            .faces()
            .into_iter()
            .filter(|&f| two.has_tag(f, tag2))
            .count();
        assert_eq!(tagged2, 16);
    }

    #[test]
    fn keeps_subdivided_crease_crisper() {
        let mut plain = folded_plane();
        let plain_sag = crease_sag(&mut plain);

        let mut supported = folded_plane();
        let edges = crease_edges(&supported);
        support_loops(&mut supported, &edges, &[0.01]).unwrap();
        let crisp_sag = crease_sag(&mut supported);

        assert!(plain_sag > 0.01);
        assert!(crisp_sag < plain_sag / 5.0);
    }

    #[test]
    fn rejects_corners_oversized_and_malformed_offsets() {
        let mut box_mesh = EditMesh::new();
        append_box(
            &mut box_mesh,
            [1.0, 1.0, 1.0],
            [1, 1, 1],
            [0.0, 0.0, 0.0],
            Attribution::default(),
        )
        .unwrap();
        let all = box_mesh.edges();
        let err = support_loops(&mut box_mesh, &all, &[0.01]).unwrap_err();
        assert_eq!(err.code, "model-precondition");
        assert!(err.hint.is_some());

        let mut m = folded_plane();
        let v_before = m.vertex_count();
        let edges = crease_edges(&m);
        let err = support_loops(&mut m, &edges, &[0.2]).unwrap_err();
        assert_eq!(err.code, "model-precondition");
        assert!(err.hint.is_some());
        assert_eq!(m.vertex_count(), v_before);

        let err = support_loops(&mut m, &edges, &[0.03, 0.01]).unwrap_err();
        assert_eq!(err.code, "model-invalid-argument");

        let err = support_loops(&mut m, &edges, &[]).unwrap_err();
        assert_eq!(err.code, "model-invalid-argument");

        let err = support_loops(&mut m, &edges, &[0.01, 0.02, 0.03]).unwrap_err();
        assert_eq!(err.code, "model-invalid-argument");
    }
}
