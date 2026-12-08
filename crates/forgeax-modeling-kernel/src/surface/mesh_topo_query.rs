//! Pure-`std` live-store `EditMesh` winding number, signed volume, and topological
//! connectivity queries.
//!
//! Exact ports of:
//! - `windingNumber`, `meshVolume`, `facesVolume` from `packages/modeling/src/geom.ts`
//! - `edgeConnectedFaces`, `meshShells`, `vertexComponents` from `packages/modeling/src/mesh-topology.ts`

use std::collections::BTreeMap;
use std::f64::consts::PI;

use crate::mesh::dmath;
use crate::mesh::geom::{dot, face_normal};
use crate::mesh::{CornerChannelKind, EditMesh, EDGE_SEAM, EDGE_SHARP, NONE};

/// Triple product below this share of the three edge lengths' product reads as in-plane.
const IN_PLANE: f64 = 1e-12;

#[inline]
fn hypot3(x: f64, y: f64, z: f64) -> f64 {
    (x * x + y * y + z * z).sqrt()
}

/// Generalized winding number of `faces` around `p` (Van Oosterom and Strackee solid angles).
///
/// Matches `windingNumber` in `packages/modeling/src/geom.ts` bit-for-bit using `dmath::atan2`.
pub fn winding_number_faces(mesh: &EditMesh, faces: &[i32], p: [f64; 3]) -> f64 {
    let [px, py, pz] = p;
    let mut total = 0.0_f64;

    for &face in faces {
        if !mesh.is_face_alive(face) {
            continue;
        }
        let first = mesh.f_half[face as usize];
        if first == NONE {
            continue;
        }
        let anchor = (mesh.h_vert[first as usize] as usize) * 3;
        let ax = mesh.pos[anchor] - px;
        let ay = mesh.pos[anchor + 1] - py;
        let az = mesh.pos[anchor + 2] - pz;
        let la = hypot3(ax, ay, az);

        let second = mesh.h_next[first as usize];
        if second == NONE || second == first {
            continue;
        }
        let next = (mesh.h_vert[second as usize] as usize) * 3;
        let mut bx = mesh.pos[next] - px;
        let mut by = mesh.pos[next + 1] - py;
        let mut bz = mesh.pos[next + 2] - pz;
        let mut lb = hypot3(bx, by, bz);

        let mut half = mesh.h_next[second as usize];
        while half != first && half != NONE {
            let corner = (mesh.h_vert[half as usize] as usize) * 3;
            let cx = mesh.pos[corner] - px;
            let cy = mesh.pos[corner + 1] - py;
            let cz = mesh.pos[corner + 2] - pz;
            let lc = hypot3(cx, cy, cz);
            let num =
                ax * (by * cz - bz * cy) + ay * (bz * cx - bx * cz) + az * (bx * cy - by * cx);
            if !(num.abs() <= IN_PLANE * la * lb * lc) {
                let den = la * lb * lc
                    + (ax * bx + ay * by + az * bz) * lc
                    + (ax * cx + ay * cy + az * cz) * lb
                    + (bx * cx + by * cy + bz * cz) * la;
                total += 2.0 * dmath::atan2(num, den);
            }
            bx = cx;
            by = cy;
            bz = cz;
            lb = lc;
            half = mesh.h_next[half as usize];
        }
    }

    total / (4.0 * PI)
}

/// Generalized winding number of all alive faces in `mesh` around `p`.
pub fn winding_number_point(mesh: &EditMesh, p: [f64; 3]) -> f64 {
    let faces: Vec<i32> = (0..mesh.face_high_water)
        .filter(|&f| mesh.is_face_alive(f))
        .collect();
    winding_number_faces(mesh, &faces, p)
}

/// Signed volume enclosed by `faces`, matching `facesVolume` in `packages/modeling/src/geom.ts`.
pub fn faces_volume(mesh: &EditMesh, faces: &[i32], reference: Option<[f64; 3]>) -> f64 {
    let pivot = match reference {
        Some(r) => r,
        None => {
            let Some(&first_face) = faces.iter().find(|&&f| mesh.is_face_alive(f)) else {
                return 0.0;
            };
            let fh = mesh.f_half[first_face as usize];
            if fh == NONE {
                return 0.0;
            }
            mesh.position(mesh.h_vert[fh as usize])
        }
    };

    let mut volume = 0.0_f64;
    for &f in faces {
        if !mesh.is_face_alive(f) {
            continue;
        }
        let start = mesh.f_half[f as usize];
        if start == NONE {
            continue;
        }
        let origin = (mesh.h_vert[start as usize] as usize) * 3;
        let ox = mesh.pos[origin] - pivot[0];
        let oy = mesh.pos[origin + 1] - pivot[1];
        let oz = mesh.pos[origin + 2] - pivot[2];

        let second = mesh.h_next[start as usize];
        if second == NONE || second == start {
            continue;
        }
        let i0 = (mesh.h_vert[second as usize] as usize) * 3;
        let mut ax = mesh.pos[i0] - pivot[0];
        let mut ay = mesh.pos[i0 + 1] - pivot[1];
        let mut az = mesh.pos[i0 + 2] - pivot[2];

        let mut half = mesh.h_next[second as usize];
        while half != start && half != NONE {
            let i = (mesh.h_vert[half as usize] as usize) * 3;
            let bx = mesh.pos[i] - pivot[0];
            let by = mesh.pos[i + 1] - pivot[1];
            let bz = mesh.pos[i + 2] - pivot[2];
            volume += (ox * (ay * bz - az * by)
                + oy * (az * bx - ax * bz)
                + oz * (ax * by - ay * bx))
                / 6.0;
            ax = bx;
            ay = by;
            az = bz;
            half = mesh.h_next[half as usize];
        }
    }
    volume
}

/// Signed volume of all alive faces in `mesh`, matching `meshVolume` in `geom.ts`.
pub fn mesh_volume(mesh: &EditMesh) -> f64 {
    let faces: Vec<i32> = (0..mesh.face_high_water)
        .filter(|&f| mesh.is_face_alive(f))
        .collect();
    faces_volume(mesh, &faces, None)
}

/// Depth-first mesh shells paired with per-shell closedness flags.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MeshShellsResult {
    pub shells: Vec<Vec<u32>>,
    pub closed: Vec<bool>,
}

/// Depth-first mesh shells over `selection` (or all alive faces when `None`), retaining
/// exact face visitation order for winding-number reductions.
///
/// Matches `meshShells` in `packages/modeling/src/mesh-topology.ts`.
pub fn mesh_shells_with_closed(mesh: &EditMesh, selection: Option<&[i32]>) -> MeshShellsResult {
    let fhw = mesh.face_high_water.max(0) as usize;
    let mut visited = vec![false; fhw];
    let in_selection: Option<Vec<bool>> = selection.map(|sel| {
        let mut flags = vec![false; fhw];
        for &f in sel {
            if mesh.is_face_alive(f) {
                flags[f as usize] = true;
            }
        }
        flags
    });

    let seeds: Vec<i32> = match selection {
        Some(sel) => sel
            .iter()
            .copied()
            .filter(|&f| mesh.is_face_alive(f))
            .collect(),
        None => (0..mesh.face_high_water)
            .filter(|&f| mesh.is_face_alive(f))
            .collect(),
    };

    let mut shells: Vec<Vec<u32>> = Vec::new();
    let mut closed: Vec<bool> = Vec::new();
    let mut stack: Vec<i32> = Vec::new();

    for seed in seeds {
        if visited[seed as usize] {
            continue;
        }
        let mut list: Vec<u32> = Vec::new();
        let mut is_closed = true;
        stack.push(seed);
        visited[seed as usize] = true;

        while let Some(f) = stack.pop() {
            list.push(f as u32);
            let first = mesh.f_half[f as usize];
            if first == NONE {
                is_closed = false;
                continue;
            }
            let mut h = first;
            loop {
                let g = mesh.h_face[(h ^ 1) as usize];
                let admitted = if g == NONE || !mesh.is_face_alive(g) {
                    false
                } else if let Some(ref sel_flags) = in_selection {
                    sel_flags[g as usize]
                } else {
                    true
                };
                if !admitted {
                    is_closed = false;
                } else if !visited[g as usize] {
                    visited[g as usize] = true;
                    stack.push(g);
                }
                h = mesh.h_next[h as usize];
                if h == first || h == NONE {
                    break;
                }
            }
        }
        shells.push(list);
        closed.push(is_closed);
    }

    MeshShellsResult { shells, closed }
}

/// Depth-first connected shells of all alive faces in `mesh`.
pub fn mesh_shells(mesh: &EditMesh) -> Vec<Vec<u32>> {
    mesh_shells_with_closed(mesh, None).shells
}

struct UnionFind {
    parent: Vec<i32>,
}

impl UnionFind {
    fn new(size: usize) -> Self {
        Self {
            parent: (0..size as i32).collect(),
        }
    }

    #[inline]
    fn find(&mut self, mut i: i32) -> i32 {
        loop {
            let next = self.parent[i as usize];
            if next == i {
                return i;
            }
            let above = self.parent[next as usize];
            if above == next {
                return next;
            }
            self.parent[i as usize] = above;
            i = above;
        }
    }

    #[inline]
    fn union(&mut self, a: i32, b: i32) {
        let ra = self.find(a);
        let rb = self.find(b);
        if ra < rb {
            self.parent[rb as usize] = ra;
        } else if rb < ra {
            self.parent[ra as usize] = rb;
        }
    }
}

/// Vertex-connected face components for `faces`, ordered by first face.
///
/// Matches `vertexComponents` in `packages/modeling/src/mesh-topology.ts` exactly.
pub fn vertex_components_for(mesh: &EditMesh, faces: &[i32], ascending: bool) -> Vec<Vec<u32>> {
    let live: Vec<i32> = faces
        .iter()
        .copied()
        .filter(|&f| mesh.is_face_alive(f))
        .collect();
    if live.is_empty() {
        return Vec::new();
    }

    let vhw = mesh.vertex_high_water.max(0) as usize;
    let mut uf = UnionFind::new(vhw);
    let mut is_ascending = true;
    let mut previous = -1_i32;

    for &f in &live {
        if f < previous {
            is_ascending = false;
        }
        previous = f;
        let first = mesh.f_half[f as usize];
        if first == NONE {
            continue;
        }
        let v0 = mesh.h_vert[first as usize];
        let mut h = mesh.h_next[first as usize];
        while h != first && h != NONE {
            uf.union(v0, mesh.h_vert[h as usize]);
            h = mesh.h_next[h as usize];
        }
    }

    let ordered: Vec<i32> = if !is_ascending && ascending {
        let mut sorted = live;
        sorted.sort_unstable();
        sorted
    } else {
        live
    };

    let mut root_to_group: BTreeMap<i32, usize> = BTreeMap::new();
    let mut groups: Vec<Vec<u32>> = Vec::new();
    for f in ordered {
        let first = mesh.f_half[f as usize];
        if first == NONE {
            continue;
        }
        let r = uf.find(mesh.h_vert[first as usize]);
        if let Some(&gi) = root_to_group.get(&r) {
            groups[gi].push(f as u32);
        } else {
            let gi = groups.len();
            root_to_group.insert(r, gi);
            groups.push(vec![f as u32]);
        }
    }

    if !is_ascending && !ascending {
        groups.sort_by_key(|g| g[0]);
    }
    groups
}

/// Vertex-connected face components of all alive faces in `mesh` (ascending face order).
pub fn vertex_components(mesh: &EditMesh) -> Vec<Vec<u32>> {
    let faces: Vec<i32> = (0..mesh.face_high_water)
        .filter(|&f| mesh.is_face_alive(f))
        .collect();
    vertex_components_for(mesh, &faces, true)
}

/// Edge-admission rule for [`edge_connected_face_groups`].
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum EdgeJoinMode {
    /// Join across every shared interior edge.
    AnyShared,
    /// Join where both ends of the paired half-edge have equal authored corner values.
    JoinedCornerChannel {
        channel: CornerChannelKind,
        coordinates: Option<usize>,
    },
    /// Join across shared edges not marked `EDGE_SEAM`.
    NoSeam,
    /// Join across shared edges not marked `EDGE_SHARP`.
    NoSharp,
    /// Join across shared edges satisfying optional seam/sharp filters and `dot(nA, nB) >= cos_limit`.
    NormalAngle {
        cos_limit: f64,
        respect_seam: bool,
        respect_sharp: bool,
    },
}

fn joined_corner_edge(
    mesh: &EditMesh,
    channel: CornerChannelKind,
    coordinates: Option<usize>,
    h: i32,
) -> bool {
    let Some(data) = mesh.channels[channel as usize].as_ref() else {
        return false;
    };
    let width = coordinates.unwrap_or(data.dim).min(data.dim);
    let same = |a: i32, b: i32| -> bool {
        if a < 0 || b < 0 {
            return false;
        }
        let au = a as usize;
        let bu = b as usize;
        if au >= data.set.len() || bu >= data.set.len() || data.set[au] == 0 || data.set[bu] == 0 {
            return false;
        }
        let x = au * data.dim;
        let y = bu * data.dim;
        if x + width > data.values.len() || y + width > data.values.len() {
            return false;
        }
        for k in 0..width {
            if data.values[x + k] != data.values[y + k] {
                return false;
            }
        }
        true
    };
    let twin = h ^ 1;
    let h_next = mesh.h_next[h as usize];
    let twin_next = mesh.h_next[twin as usize];
    same(h, twin_next) && same(h_next, twin)
}

/// All alive faces reachable from `start_faces` across shared interior half-edges,
/// returned sorted in ascending face-ID order.
pub fn edge_connected_faces(mesh: &EditMesh, start_faces: &[u32]) -> Vec<u32> {
    let fhw = mesh.face_high_water.max(0) as usize;
    let mut visited = vec![false; fhw];
    let mut stack: Vec<i32> = Vec::new();
    let mut out: Vec<u32> = Vec::new();

    for &sf in start_faces {
        let f = sf as i32;
        if f >= 0 && mesh.is_face_alive(f) && !visited[f as usize] {
            visited[f as usize] = true;
            stack.push(f);
        }
    }

    while let Some(f) = stack.pop() {
        out.push(f as u32);
        let first = mesh.f_half[f as usize];
        if first == NONE {
            continue;
        }
        let mut h = first;
        loop {
            let g = mesh.h_face[(h ^ 1) as usize];
            if g != NONE && mesh.is_face_alive(g) && !visited[g as usize] {
                visited[g as usize] = true;
                stack.push(g);
            }
            h = mesh.h_next[h as usize];
            if h == first || h == NONE {
                break;
            }
        }
    }

    out.sort_unstable();
    out
}

/// Partition `faces` into edge-connected components across edges admitted by `mode`,
/// matching `edgeConnectedFaces` in `packages/modeling/src/mesh-topology.ts` exactly.
pub fn edge_connected_face_groups(
    mesh: &EditMesh,
    faces: &[i32],
    mode: EdgeJoinMode,
    ascending: bool,
) -> Vec<Vec<u32>> {
    let live: Vec<i32> = faces
        .iter()
        .copied()
        .filter(|&f| mesh.is_face_alive(f))
        .collect();
    if live.is_empty() {
        return Vec::new();
    }

    let fhw = mesh.face_high_water.max(0) as usize;
    let mut local = vec![NONE; fhw];
    let mut is_ascending = true;
    for (i, &f) in live.iter().enumerate() {
        local[f as usize] = i as i32;
        if i > 0 && f < live[i - 1] {
            is_ascending = false;
        }
    }

    let normals: Option<Vec<[f64; 3]>> = match mode {
        EdgeJoinMode::NormalAngle { .. } => {
            let mut n = vec![[0.0_f64; 3]; live.len()];
            for (i, &f) in live.iter().enumerate() {
                n[i] = face_normal(mesh, f);
            }
            Some(n)
        }
        _ => None,
    };

    let mut sets = UnionFind::new(live.len());
    for (idx_f, &f) in live.iter().enumerate() {
        let first = mesh.f_half[f as usize];
        if first == NONE {
            continue;
        }
        let mut h = first;
        loop {
            let other = mesh.h_face[(h ^ 1) as usize];
            if other > f && (other as usize) < fhw {
                let neighbor = local[other as usize];
                if neighbor != NONE {
                    let edge_flags = mesh.e_flags[(h >> 1) as usize];
                    let joined = match mode {
                        EdgeJoinMode::AnyShared => true,
                        EdgeJoinMode::JoinedCornerChannel {
                            channel,
                            coordinates,
                        } => joined_corner_edge(mesh, channel, coordinates, h),
                        EdgeJoinMode::NoSeam => (edge_flags & EDGE_SEAM) == 0,
                        EdgeJoinMode::NoSharp => (edge_flags & EDGE_SHARP) == 0,
                        EdgeJoinMode::NormalAngle {
                            cos_limit,
                            respect_seam,
                            respect_sharp,
                        } => {
                            let mask = (if respect_seam { EDGE_SEAM } else { 0 })
                                | (if respect_sharp { EDGE_SHARP } else { 0 });
                            if (edge_flags & mask) != 0 {
                                false
                            } else {
                                let ns = normals.as_ref().expect("normals computed");
                                !(dot(ns[idx_f], ns[neighbor as usize]) < cos_limit)
                            }
                        }
                    };
                    if joined {
                        sets.union(idx_f as i32, neighbor);
                    }
                }
            }
            h = mesh.h_next[h as usize];
            if h == first || h == NONE {
                break;
            }
        }
    }

    let ordered: Vec<i32> = if ascending && !is_ascending {
        let mut sorted = live;
        sorted.sort_unstable();
        sorted
    } else {
        live
    };

    let mut root_to_group: BTreeMap<i32, usize> = BTreeMap::new();
    let mut groups: Vec<Vec<u32>> = Vec::new();
    for (i, &f) in ordered.iter().enumerate() {
        let idx = if ascending {
            local[f as usize]
        } else {
            i as i32
        };
        let root = sets.find(idx);
        if let Some(&gi) = root_to_group.get(&root) {
            groups[gi].push(f as u32);
        } else {
            let gi = groups.len();
            root_to_group.insert(root, gi);
            groups.push(vec![f as u32]);
        }
    }
    groups
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ops::primitives::{append_box, Attribution};

    fn make_unit_box(center: [f64; 3]) -> EditMesh {
        let mut mesh = EditMesh::new();
        append_box(
            &mut mesh,
            [1.0, 1.0, 1.0],
            [1, 1, 1],
            center,
            Attribution::default(),
        )
        .unwrap();
        mesh
    }

    #[test]
    fn winding_number_and_volume_on_unit_box() {
        let mesh = make_unit_box([0.0, 0.0, 0.0]);
        // Center inside unit box -> winding number = 1.0
        let wn_in = winding_number_point(&mesh, [0.0, 0.0, 0.0]);
        assert!((wn_in - 1.0).abs() < 1e-9, "inside wn={wn_in}");
        // Outside -> winding number = 0.0
        let wn_out = winding_number_point(&mesh, [2.0, 0.0, 0.0]);
        assert!(wn_out.abs() < 1e-9, "outside wn={wn_out}");
        // On face center (0.5, 0.0, 0.0) -> 0.5
        let wn_face = winding_number_point(&mesh, [0.5, 0.0, 0.0]);
        assert!((wn_face - 0.5).abs() < 1e-9, "on-face wn={wn_face}");
        // On edge midpoint (0.5, 0.5, 0.0) -> 0.25
        let wn_edge = winding_number_point(&mesh, [0.5, 0.5, 0.0]);
        assert!((wn_edge - 0.25).abs() < 1e-9, "on-edge wn={wn_edge}");
        // Signed volume = 1.0
        let vol = mesh_volume(&mesh);
        assert!((vol - 1.0).abs() < 1e-9, "volume={vol}");
    }

    #[test]
    fn shells_vertex_components_and_edge_connected_on_two_boxes() {
        let mut mesh = make_unit_box([-2.0, 0.0, 0.0]);
        append_box(
            &mut mesh,
            [1.0, 1.0, 1.0],
            [1, 1, 1],
            [2.0, 0.0, 0.0],
            Attribution::default(),
        )
        .unwrap();

        let sh = mesh_shells_with_closed(&mesh, None);
        assert_eq!(sh.shells.len(), 2);
        assert_eq!(sh.shells[0].len(), 6);
        assert_eq!(sh.shells[1].len(), 6);
        assert_eq!(sh.closed, vec![true, true]);

        // Subset of 1 face is an open shell
        let open = mesh_shells_with_closed(&mesh, Some(&[0]));
        assert_eq!(open.shells, vec![vec![0]]);
        assert_eq!(open.closed, vec![false]);

        let comps = vertex_components(&mesh);
        assert_eq!(comps.len(), 2);
        assert_eq!(comps[0], vec![0, 1, 2, 3, 4, 5]);
        assert_eq!(comps[1], vec![6, 7, 8, 9, 10, 11]);

        // Opposite faces on a box share no vertices (disjoint components)
        let opp_vc = vertex_components_for(&mesh, &[5, 4], false);
        assert_eq!(opp_vc, vec![vec![4], vec![5]]);

        // Adjacent faces in reversed input order retain input order inside groups when ascending=false
        let rev: Vec<i32> = vec![8, 6, 2, 0];
        let vc_in = vertex_components_for(&mesh, &rev, false);
        assert_eq!(vc_in, vec![vec![2, 0], vec![8, 6]]);

        let reached = edge_connected_faces(&mesh, &[0]);
        assert_eq!(reached, vec![0, 1, 2, 3, 4, 5]);

        // AnyShared groups the two boxes into 2 groups
        let all_faces: Vec<i32> = (0..12).collect();
        let any_groups =
            edge_connected_face_groups(&mesh, &all_faces, EdgeJoinMode::AnyShared, true);
        assert_eq!(any_groups.len(), 2);

        // Normal angle split at 45 degrees separates all 12 orthogonal box faces
        let cos45 = dmath::cos((45.0 * PI) / 180.0);
        let split = edge_connected_face_groups(
            &mesh,
            &all_faces,
            EdgeJoinMode::NormalAngle {
                cos_limit: cos45,
                respect_seam: true,
                respect_sharp: true,
            },
            true,
        );
        assert_eq!(split.len(), 12);
    }
}
