//! `weldEdgeSequence` repair operator: stitch two facing boundary edge sequences
//! by inserting missing vertices at shared arc-length parameters and merging paired
//! seam vertices at their midpoints.

use std::collections::{BTreeMap, HashMap, HashSet};

use crate::error::{KernelError, KernelErrorCode};
use crate::mesh::geom::{length, sub, Vec3};
use crate::mesh::rewrite::{rewrite_faces, rewrite_faces_with_parent, CornerSource, FaceRewrite};
use crate::mesh::{EditMesh, NONE};
use crate::ops::packet::{json_f64, json_vec3, BinReader, OpError, OpPacketResult, OpReportPacket};

const MAX_REPAIR_SITES: usize = 32;
const PARAM_EPS: f64 = 1e-9;

#[derive(Debug, Clone, Copy)]
struct RepairSite {
    at: Vec3,
    deviation: f64,
}

#[derive(Debug, Clone)]
struct BoundaryChain {
    halves: Vec<i32>,
    closed: bool,
}

#[derive(Debug, Clone, Copy)]
enum PlannedNode {
    Existing(i32),
    Inserted { pos: Vec3, face_h: i32, insert_t: f64 },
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

/// Faceless halves of the selected boundary edges, chained head to tail.
fn boundary_chains(mesh: &EditMesh, edges: &[i32]) -> Result<Vec<BoundaryChain>, OpError> {
    let mut free: HashMap<i32, i32> = HashMap::with_capacity(edges.len());
    let mut free_order: Vec<i32> = Vec::with_capacity(edges.len());

    for &e in edges {
        if !mesh.is_edge_alive(e) || !mesh.is_boundary_edge(e) {
            return Err(OpError::precondition("weldEdgeSequence takes boundary edges")
                .with_detail(format!("{{\"edge\":{e}}}"))
                .with_hint("select the two open edge sequences with sel.edges.meshBoundary()"));
        }
        let h = if mesh.h_face[(e * 2) as usize] == NONE {
            e * 2
        } else {
            e * 2 + 1
        };
        let start = mesh.h_vert[h as usize];
        if free.contains_key(&start) {
            return Err(
                OpError::precondition("each selected boundary vertex starts one selected edge")
                    .with_detail(format!("{{\"vertex\":{start}}}")),
            );
        }
        free.insert(start, h);
        free_order.push(h);
    }

    let mut ends: HashMap<i32, i32> = HashMap::with_capacity(free_order.len());
    for &h in &free_order {
        ends.insert(mesh.h_vert[(h ^ 1) as usize], h);
    }

    let mut sorted_halves = free_order;
    sorted_halves.sort_unstable();

    let mut used: HashSet<i32> = HashSet::with_capacity(sorted_halves.len());
    let mut chains: Vec<BoundaryChain> = Vec::new();

    for &h in &sorted_halves {
        if used.contains(&h) {
            continue;
        }
        let mut first = h;
        let mut seen_back: HashSet<i32> = HashSet::new();
        seen_back.insert(first);
        while let Some(&previous) = ends.get(&mesh.h_vert[first as usize]) {
            if previous == h || !seen_back.insert(previous) {
                break;
            }
            first = previous;
        }
        let mut halves: Vec<i32> = Vec::new();
        let mut at = first;
        loop {
            halves.push(at);
            used.insert(at);
            let next = free.get(&mesh.h_vert[(at ^ 1) as usize]).copied();
            match next {
                None => break,
                Some(n) if n == first || used.contains(&n) => break,
                Some(n) => at = n,
            }
        }
        let closed = free.get(&mesh.h_vert[(at ^ 1) as usize]).copied() == Some(first);
        chains.push(BoundaryChain { halves, closed });
    }

    Ok(chains)
}

fn arc_parameters(points: &[Vec3], closed: bool) -> Vec<f64> {
    let n = if closed {
        points.len()
    } else {
        points.len().saturating_sub(1)
    };
    let mut out = Vec::with_capacity(n + 1);
    out.push(0.0);
    let mut sum = 0.0f64;
    for i in 0..n {
        sum += length(sub(points[(i + 1) % points.len()], points[i]));
        out.push(sum);
    }
    if sum == 0.0 {
        for v in &mut out {
            *v = 0.0;
        }
    } else {
        for v in &mut out {
            *v /= sum;
        }
    }
    out
}

/// Insert vertices into face edges: `inserts` maps a face half-edge to the vertices
/// placed after its start, ordered by increasing parameter `t` in `(0, 1)`.
fn insert_into_faces(
    mesh: &mut EditMesh,
    inserts: &HashMap<i32, Vec<(i32, f64)>>,
) -> Result<usize, OpError> {
    let mut by_face: BTreeMap<i32, Vec<i32>> = BTreeMap::new();
    for &h in inserts.keys() {
        let f = mesh.h_face[h as usize];
        if f != NONE {
            by_face.entry(f).or_default().push(h);
        }
    }
    let mut parent: HashMap<i32, (i32, i32)> = HashMap::new();
    let mut rewrites: Vec<FaceRewrite> = Vec::with_capacity(by_face.len());
    let mut inserted = 0usize;

    for (&f, _) in &by_face {
        let mut loop_cs: Vec<CornerSource> = Vec::new();
        let mut present: HashSet<i32> = mesh.face_vertices(f).into_iter().collect();
        for h in mesh.face_halves(f) {
            let hv = mesh.h_vert[h as usize];
            loop_cs.push(CornerSource::from_corner(hv, h));
            let next = mesh.h_next[h as usize];
            if let Some(list) = inserts.get(&h) {
                let next_v = mesh.h_vert[next as usize];
                for &(vertex, t) in list {
                    if !present.insert(vertex) {
                        continue;
                    }
                    loop_cs.push(CornerSource::from_interp(vertex, h, next, t));
                    parent.insert(vertex, (hv, next_v));
                    inserted += 1;
                }
            }
        }
        rewrites.push(FaceRewrite {
            face: f,
            loops: vec![loop_cs],
        });
    }

    rewrite_faces_with_parent(mesh, &rewrites, &parent).map_err(kernel_err_to_op_error)?;
    Ok(inserted)
}

fn format_repair_json(events: &[RepairSite], inserted: usize) -> String {
    let mut sites = events.to_vec();
    sites.sort_by(|a, b| {
        b.deviation
            .total_cmp(&a.deviation)
            .then_with(|| a.at[0].total_cmp(&b.at[0]))
            .then_with(|| a.at[1].total_cmp(&b.at[1]))
            .then_with(|| a.at[2].total_cmp(&b.at[2]))
    });
    sites.truncate(MAX_REPAIR_SITES);

    let mut s = format!(
        "{{\"op\":\"weldEdgeSequence\",\"changed\":{},\"sites\":[",
        events.len()
    );
    for (i, site) in sites.iter().enumerate() {
        if i > 0 {
            s.push(',');
        }
        s.push_str("{\"at\":");
        s.push_str(&json_vec3(site.at));
        s.push_str(",\"deviation\":");
        s.push_str(&json_f64(site.deviation));
        s.push('}');
    }
    s.push_str("],\"inserted\":");
    s.push_str(&inserted.to_string());
    s.push('}');
    s
}

/// Core `weldEdgeSequence` operator over `EditMesh`.
pub fn weld_edge_sequence(
    mesh: &mut EditMesh,
    edges: &[i32],
    max_distance: f64,
) -> OpPacketResult {
    let chains = boundary_chains(mesh, edges)?;
    if chains.len() != 2 || chains[0].closed != chains[1].closed {
        let mut seq_json = String::from("{\"sequences\":[");
        for (i, c) in chains.iter().enumerate() {
            if i > 0 {
                seq_json.push(',');
            }
            seq_json.push_str(&format!(
                "{{\"edges\":{},\"closed\":{}}}",
                c.halves.len(),
                c.closed
            ));
        }
        seq_json.push_str("]}");
        return Err(OpError::precondition(
            "the selection is two boundary edge sequences, both open or both closed",
        )
        .with_detail(seq_json));
    }

    let closed = chains[0].closed;
    let vertices_of = |halves: &[i32]| -> Vec<i32> {
        let mut vs: Vec<i32> = halves
            .iter()
            .map(|&h| mesh.h_vert[h as usize])
            .collect();
        if !closed {
            if let Some(&last) = halves.last() {
                vs.push(mesh.h_vert[(last ^ 1) as usize]);
            }
        }
        vs
    };

    let first = vertices_of(&chains[0].halves);
    let mut second = vertices_of(&chains[1].halves);
    second.reverse();
    if closed && !second.is_empty() && !first.is_empty() {
        let p0 = mesh.position(first[0]);
        let mut best = 0usize;
        let mut best_dist = length(sub(mesh.position(second[0]), p0));
        for (i, &v) in second.iter().enumerate().skip(1) {
            let d = length(sub(mesh.position(v), p0));
            if d < best_dist {
                best = i;
                best_dist = d;
            }
        }
        second.rotate_left(best);
    }

    let sequences = [first, second];
    let params: [Vec<f64>; 2] = [
        {
            let pts: Vec<Vec3> = sequences[0].iter().map(|&v| mesh.position(v)).collect();
            arc_parameters(&pts, closed)
        },
        {
            let pts: Vec<Vec3> = sequences[1].iter().map(|&v| mesh.position(v)).collect();
            arc_parameters(&pts, closed)
        },
    ];

    let mut merged: Vec<f64> = Vec::with_capacity(params[0].len() + params[1].len());
    merged.extend_from_slice(&params[0]);
    merged.extend_from_slice(&params[1]);
    merged.sort_by(|a, b| a.total_cmp(b));

    let mut grid: Vec<f64> = Vec::with_capacity(merged.len());
    for t in merged {
        if grid.is_empty() || t - *grid.last().unwrap() > PARAM_EPS {
            grid.push(t);
        }
    }

    // Plan insertions first so precondition / degenerate failures leave `mesh` untouched.
    let mut planned: [Vec<PlannedNode>; 2] = [Vec::new(), Vec::new()];
    for s in 0..2 {
        let vs = &sequences[s];
        let own = &params[s];
        let mut out: Vec<PlannedNode> = Vec::with_capacity(grid.len());
        let mut segment = 0usize;
        for &t in &grid {
            while segment + 1 < own.len().saturating_sub(1) && own[segment + 1] <= t + PARAM_EPS {
                segment += 1;
            }
            if let Some(at) = own.iter().position(|&u| (u - t).abs() <= PARAM_EPS) {
                if at < vs.len() {
                    out.push(PlannedNode::Existing(vs[at]));
                    continue;
                }
                if closed && at == vs.len() {
                    continue;
                }
            }
            let a = vs[segment];
            let b = vs[(segment + 1) % vs.len()];
            let local = (t - own[segment]) / (own[segment + 1] - own[segment]);
            let pa = mesh.position(a);
            let pb = mesh.position(b);
            let pos = [
                pa[0] + (pb[0] - pa[0]) * local,
                pa[1] + (pb[1] - pa[1]) * local,
                pa[2] + (pb[2] - pa[2]) * local,
            ];
            let ab = mesh.find_half(a, b);
            if ab == NONE {
                return Err(OpError::internal("boundary chain half-edge not found"));
            }
            let forward = mesh.h_face[ab as usize] != NONE;
            let face_h = if forward { ab } else { ab ^ 1 };
            let insert_t = if forward { local } else { 1.0 - local };
            out.push(PlannedNode::Inserted {
                pos,
                face_h,
                insert_t,
            });
        }
        planned[s] = out;
    }

    if planned[0].len() != planned[1].len() {
        return Err(
            OpError::degenerate("both sequences reach the same vertex count").with_detail(
                format!("{{\"counts\":[{},{}]}}", planned[0].len(), planned[1].len()),
            ),
        );
    }

    let node_pos = |mesh: &EditMesh, node: PlannedNode| -> Vec3 {
        match node {
            PlannedNode::Existing(v) => mesh.position(v),
            PlannedNode::Inserted { pos, .. } => pos,
        }
    };

    for i in 0..planned[0].len() {
        let p_node = planned[0][i];
        let q_node = planned[1][i];
        if let (PlannedNode::Existing(a), PlannedNode::Existing(b)) = (p_node, q_node) {
            if a == b {
                continue;
            }
        }
        let pa = node_pos(mesh, p_node);
        let pb = node_pos(mesh, q_node);
        let gap = length(sub(pa, pb));
        if gap > max_distance {
            return Err(OpError::precondition(format!(
                "paired seam vertices are within {max_distance} m"
            ))
            .with_detail(format!(
                "{{\"gap\":{},\"at\":{}}}",
                json_f64(gap),
                json_vec3(pa)
            ))
            .with_hint("move the sequences together first, or raise maxDistance"));
        }
    }

    // Materialize inserted vertices in exact TS order (sequence 0 then sequence 1).
    let mut inserts: HashMap<i32, Vec<(i32, f64)>> = HashMap::new();
    let mut full: [Vec<i32>; 2] = [
        Vec::with_capacity(planned[0].len()),
        Vec::with_capacity(planned[1].len()),
    ];
    for s in 0..2 {
        for &node in &planned[s] {
            match node {
                PlannedNode::Existing(v) => full[s].push(v),
                PlannedNode::Inserted {
                    pos,
                    face_h,
                    insert_t,
                } => {
                    let v = mesh
                        .add_vertex(pos[0], pos[1], pos[2])
                        .map_err(kernel_err_to_op_error)?;
                    full[s].push(v);
                    inserts.entry(face_h).or_default().push((v, insert_t));
                }
            }
        }
    }

    for list in inserts.values_mut() {
        list.sort_by(|x, y| x.1.total_cmp(&y.1));
    }
    let inserted = if inserts.is_empty() {
        0
    } else {
        insert_into_faces(mesh, &inserts)?
    };

    let [p, q] = full;
    let mut partner: HashMap<i32, i32> = HashMap::new();
    let mut partner_order: Vec<i32> = Vec::new();
    let mut events: Vec<RepairSite> = Vec::new();

    for i in 0..p.len() {
        let a = p[i];
        let b = q[i];
        if a == b {
            continue;
        }
        let pa = mesh.position(a);
        let pb = mesh.position(b);
        let gap = length(sub(pa, pb));
        if partner.insert(b, a).is_none() {
            partner_order.push(b);
        }
        events.push(RepairSite {
            at: [
                (pa[0] + pb[0]) * 0.5,
                (pa[1] + pb[1]) * 0.5,
                (pa[2] + pb[2]) * 0.5,
            ],
            deviation: gap * 0.5,
        });
    }

    let mut rewrites: Vec<FaceRewrite> = Vec::new();
    for f in mesh.faces() {
        let halves = mesh.face_halves(f);
        if !halves
            .iter()
            .any(|&h| partner.contains_key(&mesh.h_vert[h as usize]))
        {
            continue;
        }
        let loop_cs: Vec<CornerSource> = halves
            .into_iter()
            .map(|h| {
                let v = mesh.h_vert[h as usize];
                let mapped = partner.get(&v).copied().unwrap_or(v);
                CornerSource::from_corner(mapped, h)
            })
            .collect();
        rewrites.push(FaceRewrite {
            face: f,
            loops: vec![loop_cs],
        });
    }

    for &b in &partner_order {
        let a = partner[&b];
        let pa = mesh.position(a);
        let pb = mesh.position(b);
        mesh.set_position(
            a,
            (pa[0] + pb[0]) * 0.5,
            (pa[1] + pb[1]) * 0.5,
            (pa[2] + pb[2]) * 0.5,
        );
    }

    rewrite_faces(mesh, &rewrites).map_err(kernel_err_to_op_error)?;
    for &b in &partner_order {
        mesh.remove_vertex(b);
    }

    let repair_json = format_repair_json(&events, inserted);
    Ok(OpReportPacket {
        repair_json: Some(repair_json),
        ..OpReportPacket::default()
    })
}

/// Binary packet entrypoint for `weldEdgeSequence`.
///
/// Packet layout (little-endian):
/// 1. `edges`: `vec_i32` (`u32` count followed by `count * i32` edge IDs)
/// 2. `max_distance`: `f64` (pass `+Infinity` when omitted)
pub fn exec_weld_edges_packet(mesh: &mut EditMesh, reader: &mut BinReader<'_>) -> OpPacketResult {
    let edges = reader.vec_i32()?;
    let max_distance = reader.f64()?;
    weld_edge_sequence(mesh, &edges, max_distance)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ops::primitives::{append_box, append_cylinder, append_plane, Attribution};

    fn boundary_edge_count(mesh: &EditMesh) -> usize {
        mesh.edges()
            .into_iter()
            .filter(|&e| mesh.is_boundary_edge(e))
            .count()
    }

    fn seam_edges_y_range(mesh: &EditMesh, lo: f64, hi: f64) -> Vec<i32> {
        mesh.edges()
            .into_iter()
            .filter(|&e| {
                mesh.is_boundary_edge(e)
                    && mesh.edge_vertices(e).iter().all(|&v| {
                        let y = mesh.position(v)[1];
                        y >= lo && y <= hi
                    })
            })
            .collect()
    }

    fn encode_packet(edges: &[i32], max_distance: f64) -> Vec<u8> {
        let mut buf = Vec::new();
        buf.extend_from_slice(&(edges.len() as u32).to_le_bytes());
        for &e in edges {
            buf.extend_from_slice(&e.to_le_bytes());
        }
        buf.extend_from_slice(&max_distance.to_le_bytes());
        buf
    }

    #[test]
    fn stitches_two_open_sequences_with_different_vertex_counts() {
        let mut mesh = EditMesh::new();
        append_plane(&mut mesh, 2.0, 1.0, 2, 1, [0.0, 0.5, 0.0], Attribution::default()).unwrap();
        append_plane(&mut mesh, 2.0, 1.0, 3, 1, [0.0, 1.5, 0.0], Attribution::default()).unwrap();
        assert_eq!(boundary_edge_count(&mesh), 14);

        let seam = seam_edges_y_range(&mesh, 1.0 - 1e-9, 1.0 + 1e-9);
        let pkt = encode_packet(&seam, f64::INFINITY);
        let report = exec_weld_edges_packet(&mut mesh, &mut BinReader::new(&pkt)).unwrap();
        assert!(report.roles.is_empty());
        assert!(report.diagnostics.is_empty());
        let repair = report.repair_json.as_deref().unwrap();
        assert!(repair.contains("\"op\":\"weldEdgeSequence\""));
        assert!(repair.contains("\"changed\":5"));
        assert!(repair.contains("\"inserted\":3"));
        assert_eq!(boundary_edge_count(&mesh), 9);

        for e in mesh.edges() {
            let [a, b] = mesh.edge_vertices(e);
            if (mesh.position(a)[1] - 1.0).abs() < 1e-9 && (mesh.position(b)[1] - 1.0).abs() < 1e-9
            {
                assert_ne!(mesh.h_face[(e * 2) as usize], NONE);
                assert_ne!(mesh.h_face[(e * 2 + 1) as usize], NONE);
            }
        }
    }

    #[test]
    fn reports_half_gap_deviation_and_midpoint() {
        let mut mesh = EditMesh::new();
        append_plane(&mut mesh, 2.0, 1.0, 2, 1, [0.0, 0.5, 0.0], Attribution::default()).unwrap();
        append_plane(
            &mut mesh,
            2.0,
            1.0,
            2,
            1,
            [0.0, 1.502, 0.0],
            Attribution::default(),
        )
        .unwrap();

        let seam = seam_edges_y_range(&mesh, 0.999, 1.003);
        let report = weld_edge_sequence(&mut mesh, &seam, f64::INFINITY).unwrap();
        let repair = report.repair_json.as_deref().unwrap();
        assert!(repair.contains("\"changed\":3"));
        assert!(repair.contains("\"inserted\":0"));
        assert!(repair.contains("1.001"));
    }

    #[test]
    fn closes_two_cylinder_loops_and_rejects_bad_inputs() {
        let mut tube = EditMesh::new();
        append_cylinder(
            &mut tube,
            1.0,
            1.0,
            1.0,
            8,
            1,
            true,
            [0.0, 0.5, 0.0],
            Attribution::default(),
        )
        .unwrap();
        append_cylinder(
            &mut tube,
            1.0,
            1.0,
            1.0,
            12,
            1,
            true,
            [0.0, 1.5, 0.0],
            Attribution::default(),
        )
        .unwrap();
        let seam = seam_edges_y_range(&tube, 1.0 - 1e-9, 1.0 + 1e-9);
        let report = weld_edge_sequence(&mut tube, &seam, f64::INFINITY).unwrap();
        assert!(report.repair_json.is_some());
        assert_eq!(boundary_edge_count(&tube), 20);

        // Single sequence rejected.
        let mut one = EditMesh::new();
        append_plane(&mut one, 2.0, 1.0, 1, 1, [0.0, 0.5, 0.0], Attribution::default()).unwrap();
        let seam_one = seam_edges_y_range(&one, 0.999, 1.001);
        let err = weld_edge_sequence(&mut one, &seam_one, f64::INFINITY).unwrap_err();
        assert_eq!(err.code, "model-precondition");

        // Wide gap rejected without mutating mesh.
        let mut apart = EditMesh::new();
        append_plane(&mut apart, 2.0, 1.0, 1, 1, [0.0, 0.5, 0.0], Attribution::default()).unwrap();
        append_plane(&mut apart, 2.0, 1.0, 1, 1, [0.0, 1.5, 0.5], Attribution::default()).unwrap();
        let v_before = apart.vertex_count();
        let seam_apart = seam_edges_y_range(&apart, 0.999, 1.001);
        let err = weld_edge_sequence(&mut apart, &seam_apart, 0.1).unwrap_err();
        assert_eq!(err.code, "model-precondition");
        assert!(err.hint.is_some());
        assert_eq!(apart.vertex_count(), v_before);

        // Interior edges rejected.
        let mut box_mesh = EditMesh::new();
        append_box(
            &mut box_mesh,
            [1.0, 1.0, 1.0],
            [1, 1, 1],
            [0.0, 0.0, 0.0],
            Attribution::default(),
        )
        .unwrap();
        let all_edges = box_mesh.edges();
        let err = weld_edge_sequence(&mut box_mesh, &all_edges, f64::INFINITY).unwrap_err();
        assert_eq!(err.code, "model-precondition");
    }
}
