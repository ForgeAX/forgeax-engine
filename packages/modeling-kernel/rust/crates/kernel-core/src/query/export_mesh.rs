//! Canonical mesh compaction (`compact_edit_mesh`), welded topology inspection
//! (`welded_topology`), and full-parity render mesh export (`export_mesh`) matching
//! `@forgeax/engine-modeling`'s `mesh.ts`, `mesh-topology.ts`, and `finish.ts`.

use std::cmp::Ordering;
use std::collections::{BTreeMap, HashMap};
use std::f64::consts::PI;

use crate::dmath::{atan2, cos, hypot3};
use crate::geometry::layout::{AttributeFormat, AttributeKind, VertexLayoutSpec};
use crate::geometry::normals_tangent::compute_tangent_vec4;
use crate::mesh::bvh::TriSoupBvh;
use crate::mesh::geom::{add, cross, dot, length, normalize, scale, sub, Vec3};
use crate::mesh::rewrite::flag_sharpness;
use crate::mesh::triangulate::triangulate_loop;
use crate::mesh::{CornerChannelKind, EditMesh, FxBuildHasher, NONE};
use crate::uv::fxem::decode_fxem;

#[path = "export_surface_normals.rs"]
mod export_surface_normals;
pub use export_surface_normals::{
    edge_kinds_from_json, surface_contract_diagnostics, ExportDiagnostic, RecordedPatch,
    SurfaceChannel, SurfaceContract, SURFACE_TOLERANCE,
};

/// Magic header for `encode_export_packet`: `"FMEX"` little-endian.
pub const EXPORT_PACKET_MAGIC: u32 = 0x5845_4D46;
/// Version of the `FMEX` binary export packet layout.
pub const EXPORT_PACKET_VERSION: u32 = 1;
/// Header flag bit 0: index buffer is packed as `u16` (otherwise `u32`).
pub const EXPORT_FLAG_USE_U16: u32 = 1;
/// Header flag bit 1: interleaved vertex buffer section is present.
pub const EXPORT_FLAG_INTERLEAVED: u32 = 2;

/// Bits of `edge_kinds` matching `EDGE_KIND` in `finish.ts`.
pub const EDGE_KIND_BOUNDARY: u8 = 1;
pub const EDGE_KIND_SEAM: u8 = 2;
pub const EDGE_KIND_HARD: u8 = 4;
pub const EDGE_KIND_CREASE: u8 = 8;
pub const EDGE_KIND_SMOOTH: u8 = 16;

/// Section kinds in the `FMEX` binary export packet.
pub const SEC_REPORT_JSON: u32 = 1;
pub const SEC_POSITION: u32 = 2;
pub const SEC_NORMAL: u32 = 3;
pub const SEC_TANGENT: u32 = 4;
pub const SEC_INDICES: u32 = 5;
pub const SEC_INTERLEAVED: u32 = 6;
pub const SEC_AABB: u32 = 7;
pub const SEC_UV0: u32 = 10;
pub const SEC_COLOR: u32 = 18;
pub const SEC_VERTEX_CORNER: u32 = 20;
pub const SEC_TRIANGLE_FACE: u32 = 21;
pub const SEC_TRIANGLE_EDGE: u32 = 22;
pub const SEC_FACE_MATERIAL: u32 = 23;
pub const SEC_FACE_LABEL: u32 = 24;
pub const SEC_FACE_ROLE: u32 = 25;
pub const SEC_FACE_FLAGS: u32 = 26;
pub const SEC_FACE_TAGS: u32 = 27;
pub const SEC_EDGE_FLAGS: u32 = 28;
pub const SEC_VERTEX_DOMAIN: u32 = 29;
pub const SEC_CORNER_DOMAIN: u32 = 30;

/// A face smaller than this fraction of its normal group's largest face borrows (`bevelBorrow`).
const BEVEL_AREA_RATIO: f64 = 0.2;
/// A triangle within this many f32 steps of collapsing is a sliver, not a defect.
const F32_SLIVER_STEPS: f64 = 4.0;
/// Spacing of f32 values relative to their magnitude (`2^-23`).
const F32_EPSILON: f64 = f32::EPSILON as f64;
/// UV coordinates closer than this are one corner value for `uv_continuous`.
const UV_EPSILON: f32 = 1e-6;
/// Canonical quiet NaN bit pattern for deterministic float hashing/equality.
const CANONICAL_NAN_BITS: u32 = 0x7fc0_0000;

/// Canonical compacted mesh and inverse element maps back to the original session IDs.
#[derive(Clone)]
pub struct CompactedMesh {
    pub mesh: EditMesh,
    /// Compacted face index -> original session face ID.
    pub face_map: Vec<u32>,
    /// Compacted edge index -> original session edge ID (`u32::MAX` if unmapped).
    pub edge_map: Vec<u32>,
    /// Compacted half-edge index -> original session half-edge ID (`u32::MAX` if unmapped).
    pub corner_map: Vec<u32>,
}

/// Edge and shell counts of a mesh after welding f32 positions at distance 0.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ExportTopology {
    pub free_edges: usize,
    pub non_manifold_edges: usize,
    pub components: usize,
}

/// Optional split modifier on `NormalMode`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NormalSplit {
    Seams,
    Invalid(String),
}

/// Shading rule for exported vertex normals (all non-NURBS variants from `finish.ts`).
#[derive(Debug, Clone)]
pub enum NormalShading {
    Smooth,
    Flat,
    Weighted {
        bevel_borrow: Option<f64>,
        face_weight: BTreeMap<String, f64>,
    },
    AutoSmooth {
        angle: f64,
    },
    Transfer {
        from: Vec<u8>,
        source_normals: Option<Box<NormalMode>>,
    },
    /// Exact NURBS patch normals using recorded session patches and domain channel (`uv1` default).
    Surface,
}

impl NormalShading {
    fn mode_name(&self) -> &'static str {
        match self {
            Self::Smooth => "smooth",
            Self::Flat => "flat",
            Self::Weighted { .. } => "weighted",
            Self::AutoSmooth { .. } => "autoSmooth",
            Self::Transfer { .. } => "transfer",
            Self::Surface => "surface",
        }
    }
}

/// Export normal configuration.
#[derive(Debug, Clone)]
pub struct NormalMode {
    pub shading: NormalShading,
    pub split: Option<NormalSplit>,
}

impl Default for NormalMode {
    fn default() -> Self {
        Self {
            shading: NormalShading::Smooth,
            split: None,
        }
    }
}

/// Options controlling `export_mesh`.
#[derive(Debug, Clone, Default)]
pub struct ExportMeshOptions {
    pub normals: NormalMode,
    pub check_topology: bool,
    /// When true, runs `compact_edit_mesh` first and remaps error `face` IDs back through `face_map`.
    pub compact: bool,
    /// When true, also packs the canonical interleaved vertex buffer (`VertexLayoutSpec` order).
    pub interleaved: bool,
    /// Optional P2-S1 `SurfaceContract` checked into `diagnostics` (export buffers unchanged).
    pub surface: Option<SurfaceContract>,
    /// Recorded NURBS patches for `NormalShading::Surface`.
    pub surfaces: Vec<RecordedPatch>,
    /// Corner channel holding the patch domain for `NormalShading::Surface` (default `Uv1`).
    pub domain: Option<CornerChannelKind>,
}

/// One material-grouped triangle range in the exported index buffer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ExportSubmesh {
    pub index_offset: u32,
    pub index_count: u32,
    pub material_slot: u32,
}

/// Provenance sidecar tables accompanying the GPU render buffers (BK47).
#[derive(Debug, Clone)]
pub struct ExportSidecar {
    pub vertex_corner: Vec<i32>,
    pub triangle_face: Vec<i32>,
    pub triangle_edge: Vec<i32>,
    pub f_material: Vec<i32>,
    pub f_label: Vec<i32>,
    pub f_role: Vec<i32>,
    pub f_flags: Vec<u8>,
    pub f_tags: Vec<u32>,
    pub tag_words: u32,
    pub e_flags: Vec<u8>,
    pub tag_names: Vec<String>,
    pub label_names: Vec<String>,
    pub role_names: Vec<String>,
    pub material_names: Vec<String>,
    pub vertex_domain: Option<Vec<f32>>,
    pub corner_domain: Option<Vec<f32>>,
}

/// Full render mesh export output: GPU buffers, provenance sidecar, and JSON metadata.
#[derive(Debug, Clone)]
pub struct ExportMeshOutput {
    pub vertex_count: u32,
    pub positions: Vec<f32>,
    pub normals: Vec<f32>,
    pub tangents: Vec<f32>,
    pub uvs: [Option<Vec<f32>>; 8],
    pub color: Option<Vec<f32>>,
    pub indices_u32: Vec<u32>,
    pub use_u16: bool,
    pub interleaved: Vec<u8>,
    pub vertex_stride: u32,
    pub aabb: [f32; 6],
    pub submeshes: Vec<ExportSubmesh>,
    pub material_slots: Vec<String>,
    pub faces: usize,
    pub triangles: usize,
    pub slivers: usize,
    pub topology: Option<ExportTopology>,
    pub exact_normals: Option<[usize; 2]>,
    pub normal_domain: Option<&'static str>,
    pub diagnostics: Vec<ExportDiagnostic>,
    pub sidecar: ExportSidecar,
    pub report_json: String,
}

/// Structured error matching `ModelingError` codes and details from `finish.ts`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExportError {
    pub code: &'static str,
    pub message: String,
    pub detail_json: String,
    pub hint: Option<String>,
}

impl ExportError {
    fn new(
        code: &'static str,
        message: impl Into<String>,
        detail_json: impl Into<String>,
        hint: Option<String>,
    ) -> Self {
        Self {
            code,
            message: message.into(),
            detail_json: detail_json.into(),
            hint,
        }
    }
}

// ---------------------------------------------------------------------------
// Union-Find & canonical float helpers
// ---------------------------------------------------------------------------

struct UnionFind {
    parent: Vec<usize>,
}

impl UnionFind {
    fn new(size: usize) -> Self {
        Self {
            parent: (0..size).collect(),
        }
    }

    #[inline]
    fn find(&mut self, mut index: usize) -> usize {
        loop {
            let next = self.parent[index];
            if next == index {
                return index;
            }
            let above = self.parent[next];
            if above == next {
                return next;
            }
            self.parent[index] = above;
            index = above;
        }
    }

    #[inline]
    fn union(&mut self, a: usize, b: usize) {
        let ra = self.find(a);
        let rb = self.find(b);
        if ra < rb {
            self.parent[rb] = ra;
        } else if rb < ra {
            self.parent[ra] = rb;
        }
    }
}

#[inline]
fn canonical_f32_bits(value: f32) -> u32 {
    if value == 0.0 {
        0
    } else if value.is_nan() {
        CANONICAL_NAN_BITS
    } else {
        value.to_bits()
    }
}

// ---------------------------------------------------------------------------
// Canonical compaction (`EditMesh.compact()` parity)
// ---------------------------------------------------------------------------

#[inline]
fn compare_half_positions(mesh: &EditMesh, ha: i32, hb: i32) -> Ordering {
    let a = (mesh.h_vert[ha as usize] as usize) * 3;
    let b = (mesh.h_vert[hb as usize] as usize) * 3;
    for i in 0..3 {
        let pa = mesh.pos[a + i];
        let pb = mesh.pos[b + i];
        if pa < pb {
            return Ordering::Less;
        }
        if pa > pb {
            return Ordering::Greater;
        }
    }
    Ordering::Equal
}

fn canonical_loops(mesh: &EditMesh, alive: &[i32]) -> Vec<(i32, i32)> {
    let mut ordered: Vec<(i32, i32)> = alive
        .iter()
        .map(|&face| {
            let first = mesh.f_half[face as usize];
            let mut start = first;
            let mut h = mesh.h_next[first as usize];
            while h != first {
                if compare_half_positions(mesh, h, start) == Ordering::Less {
                    start = h;
                }
                h = mesh.h_next[h as usize];
            }
            (face, start)
        })
        .collect();
    ordered.sort_by(|&(fa, sa), &(fb, sb)| {
        let mut ah = sa;
        let mut bh = sb;
        loop {
            let ord = compare_half_positions(mesh, ah, bh);
            if ord != Ordering::Equal {
                return ord;
            }
            ah = mesh.h_next[ah as usize];
            bh = mesh.h_next[bh as usize];
            if ah == sa || bh == sb {
                break;
            }
        }
        mesh.f_len[fa as usize]
            .cmp(&mesh.f_len[fb as usize])
            .then_with(|| fa.cmp(&fb))
    });
    ordered
}

fn prune_names(names: &[String], used: &mut [i32], target: &mut Vec<String>) {
    target.clear();
    for (i, name) in names.iter().enumerate() {
        if i != 0 && used[i] == 0 {
            continue;
        }
        used[i] = target.len() as i32;
        target.push(name.clone());
    }
}

fn remap_used_tag_names(names: &[String], used: &[u32], target: &mut Vec<String>) -> Vec<i32> {
    target.clear();
    for (t, name) in names.iter().enumerate() {
        let word = used.get(t >> 5).copied().unwrap_or(0);
        if (word & (1u32 << (t & 31))) != 0 {
            target.push(name.clone());
        }
    }
    // Match JavaScript `Array.prototype.sort()` UTF-16 code unit ordering.
    target.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    let mut rank: HashMap<&str, i32> = HashMap::with_capacity(target.len());
    for (i, name) in target.iter().enumerate() {
        rank.insert(name.as_str(), i as i32);
    }
    names
        .iter()
        .map(|name| rank.get(name.as_str()).copied().unwrap_or(0))
        .collect()
}

/// Produce a canonical, history-independent compacted copy of `mesh`, matching
/// `EditMesh.compact()` in `packages/modeling/src/mesh.ts` and returning inverse
/// maps from compacted face/edge/half-edge IDs back to the original mesh IDs.
pub fn compact_edit_mesh(mesh: &EditMesh) -> CompactedMesh {
    compact_edit_mesh_with_names(
        mesh,
        &mesh.tag_names,
        &mesh.label_names,
        &mesh.role_names,
        &mesh.material_names,
    )
}

/// Produce a canonical, history-independent compacted copy of `mesh` using explicit
/// name tables (used when the host store owns the string tables separately from `mesh`).
pub fn compact_edit_mesh_with_names(
    mesh: &EditMesh,
    tag_names: &[String],
    label_names: &[String],
    role_names: &[String],
    material_names: &[String],
) -> CompactedMesh {
    let alive = mesh.faces();
    let mut out = EditMesh::new();

    let mut labels = vec![0i32; label_names.len()];
    let mut roles = vec![0i32; role_names.len()];
    let mut materials = vec![0i32; material_names.len()];
    let tag_count = tag_names.len();
    let mut used_tags = vec![0u32; tag_count.div_ceil(32)];

    for &f in &alive {
        let fu = f as usize;
        let lbl = mesh.f_label[fu] as usize;
        if lbl < labels.len() {
            labels[lbl] = 1;
        }
        let rol = mesh.f_role[fu] as usize;
        if rol < roles.len() {
            roles[rol] = 1;
        }
        let mat = mesh.f_material[fu] as usize;
        if mat < materials.len() {
            materials[mat] = 1;
        }
        let tag_base = fu * mesh.tag_words;
        for (w, dst) in used_tags.iter_mut().enumerate() {
            if w < mesh.tag_words {
                *dst |= mesh.f_tags.get(tag_base + w).copied().unwrap_or(0);
            }
        }
    }

    prune_names(label_names, &mut labels, &mut out.label_names);
    prune_names(role_names, &mut roles, &mut out.role_names);
    prune_names(material_names, &mut materials, &mut out.material_names);
    let tag_remap = remap_used_tag_names(tag_names, &used_tags, &mut out.tag_names);
    out.reserve_tag_words(1usize.max(out.tag_names.len().div_ceil(32)));
    out.patch_count = mesh.patch_count;

    let mut vertex_map = vec![NONE; mesh.vertex_high_water as usize];
    let mut face_map: Vec<u32> = Vec::with_capacity(alive.len());
    let mut corner_map: Vec<u32> = Vec::new();
    let present_channels: Vec<CornerChannelKind> = CornerChannelKind::ALL
        .iter()
        .copied()
        .filter(|&k| mesh.channels[k as usize].is_some())
        .collect();

    let ordered = canonical_loops(mesh, &alive);
    let mut loop_verts: Vec<i32> = Vec::new();
    for (f, start) in ordered {
        loop_verts.clear();
        let mut h = start;
        loop {
            let v = mesh.h_vert[h as usize];
            let mut mapped = vertex_map[v as usize];
            if mapped == NONE {
                let p = mesh.position(v);
                mapped = out
                    .add_vertex(p[0], p[1], p[2])
                    .expect("compacted mesh vertex capacity cannot exceed source");
                vertex_map[v as usize] = mapped;
            }
            loop_verts.push(mapped);
            h = mesh.h_next[h as usize];
            if h == start {
                break;
            }
        }
        let Ok(g) = out.add_face(&loop_verts, 0) else {
            continue;
        };
        let gu = g as usize;
        let fu = f as usize;
        if face_map.len() <= gu {
            face_map.resize(gu + 1, u32::MAX);
        }
        face_map[gu] = f as u32;

        let old_mat = mesh.f_material[fu] as usize;
        let old_lbl = mesh.f_label[fu] as usize;
        let old_rol = mesh.f_role[fu] as usize;
        out.f_material[gu] = materials.get(old_mat).copied().unwrap_or(0);
        out.f_label[gu] = labels.get(old_lbl).copied().unwrap_or(0);
        out.f_role[gu] = roles.get(old_rol).copied().unwrap_or(0);
        out.f_flags[gu] = mesh.f_flags[fu];

        let tag_base = fu * mesh.tag_words;
        for w in 0..used_tags.len().min(mesh.tag_words) {
            let mut bits = mesh.f_tags.get(tag_base + w).copied().unwrap_or(0);
            while bits != 0 {
                let bit = bits.trailing_zeros() as usize;
                let t = 32 * w + bit;
                if t < tag_count {
                    out.add_tag(g, tag_remap[t]);
                }
                bits &= bits - 1;
            }
        }

        if corner_map.len() < out.half_high_water as usize {
            corner_map.resize(out.half_high_water as usize, u32::MAX);
        }
        let mut from = start;
        let mut to = out.f_half[gu];
        loop {
            corner_map[to as usize] = from as u32;
            for &kind in &present_channels {
                if let Some(vals) = mesh.corner(kind, from) {
                    out.set_corner(kind, to, vals);
                }
            }
            from = mesh.h_next[from as usize];
            to = out.h_next[to as usize];
            if from == start {
                break;
            }
        }
    }

    let out_edges = (out.half_high_water / 2) as usize;
    let mut edge_map = vec![u32::MAX; out_edges];
    corner_map.resize(out.half_high_water as usize, u32::MAX);

    let src_edges = mesh.half_high_water / 2;
    for e in 0..src_edges {
        if !mesh.is_edge_alive(e) {
            continue;
        }
        let [a, b] = mesh.edge_vertices(e);
        if a < 0 || b < 0 {
            continue;
        }
        let ma = vertex_map.get(a as usize).copied().unwrap_or(NONE);
        let mb = vertex_map.get(b as usize).copied().unwrap_or(NONE);
        if ma == NONE || mb == NONE {
            continue;
        }
        let h = out.find_half(ma, mb);
        if h == NONE {
            continue;
        }
        let out_e = (h >> 1) as usize;
        edge_map[out_e] = e as u32;
        let flags = mesh.e_flags[e as usize];
        if flags != 0 {
            out.e_flags[out_e] = flags;
        }
        if corner_map[h as usize] == u32::MAX {
            corner_map[h as usize] = (e * 2) as u32;
        }
        let twin = (h ^ 1) as usize;
        if corner_map[twin] == u32::MAX {
            corner_map[twin] = (e * 2 + 1) as u32;
        }
    }

    CompactedMesh {
        mesh: out,
        face_map,
        edge_map,
        corner_map,
    }
}

// ---------------------------------------------------------------------------
// Welded topology (`weldedTopology` from `mesh-topology.ts`)
// ---------------------------------------------------------------------------

#[inline]
fn vec_index_root(parent: &mut [u32], mut index: u32) -> u32 {
    loop {
        let next = parent[index as usize];
        if next == index {
            return index;
        }
        let above = parent[next as usize];
        if above == next {
            return next;
        }
        parent[index as usize] = above;
        index = above;
    }
}

struct WeldState {
    ids: HashMap<[u32; 3], u32, FxBuildHasher>,
    welded_of: Vec<u32>,
    parent: Vec<u32>,
    components: usize,
}

impl WeldState {
    fn new(vertex_high_water: usize) -> Self {
        Self {
            ids: HashMap::with_hasher(FxBuildHasher),
            welded_of: vec![u32::MAX; vertex_high_water],
            parent: Vec::new(),
            components: 0,
        }
    }

    #[inline]
    fn weld(&mut self, mesh: &EditMesh, v: i32) -> u32 {
        let vu = v as usize;
        let existing = self.welded_of[vu];
        if existing != u32::MAX {
            return existing;
        }
        let off = vu * 3;
        let key = [
            canonical_f32_bits(mesh.pos[off] as f32),
            canonical_f32_bits(mesh.pos[off + 1] as f32),
            canonical_f32_bits(mesh.pos[off + 2] as f32),
        ];
        let id = *self.ids.entry(key).or_insert_with(|| {
            let next = self.parent.len() as u32;
            self.parent.push(next);
            self.components += 1;
            next
        });
        self.welded_of[vu] = id;
        id
    }

    #[inline]
    fn union(&mut self, a: u32, b: u32) {
        let ra = vec_index_root(&mut self.parent, a);
        let rb = vec_index_root(&mut self.parent, b);
        if ra != rb {
            self.parent[ra as usize] = rb;
            self.components -= 1;
        }
    }
}

/// Topology of `faces` with vertices merged whenever their f32 positions are bitwise equal
/// (`-0.0` equals `0.0`), matching `weldedTopology` in `packages/modeling/src/mesh-topology.ts`.
pub fn welded_topology(mesh: &EditMesh, faces: &[i32]) -> ExportTopology {
    let mut state = WeldState::new(mesh.vertex_high_water as usize);
    let mut uses: HashMap<u64, u32, FxBuildHasher> = HashMap::with_hasher(FxBuildHasher);
    for &f in faces {
        let first = mesh.f_half[f as usize];
        if first == NONE {
            continue;
        }
        let start = state.weld(mesh, mesh.h_vert[first as usize]);
        let mut a = start;
        let mut h = first;
        loop {
            h = mesh.h_next[h as usize];
            let b = if h == first {
                start
            } else {
                state.weld(mesh, mesh.h_vert[h as usize])
            };
            if a != b {
                state.union(a, b);
                let (lo, hi) = if a < b { (a, b) } else { (b, a) };
                let key = ((lo as u64) << 32) | (hi as u64);
                *uses.entry(key).or_insert(0) += 1;
            }
            a = b;
            if h == first {
                break;
            }
        }
    }

    let mut free_edges = 0usize;
    let mut non_manifold_edges = 0usize;
    for &count in uses.values() {
        if count == 1 {
            free_edges += 1;
        } else if count > 2 {
            non_manifold_edges += 1;
        }
    }

    ExportTopology {
        free_edges,
        non_manifold_edges,
        components: state.components,
    }
}

// ---------------------------------------------------------------------------
// Edge classification & normal shading queries
// ---------------------------------------------------------------------------

#[inline]
fn same_uv_eps(a: Option<&[f32]>, b: Option<&[f32]>) -> bool {
    let (Some(a), Some(b)) = (a, b) else {
        return false;
    };
    (a[0] - b[0]).abs() <= UV_EPSILON && (a[1] - b[1]).abs() <= UV_EPSILON
}

/// Whether `uv0` is continuous across interior edge `e` (within `UV_EPSILON`).
pub fn uv_continuous(mesh: &EditMesh, e: i32) -> bool {
    let h = e * 2;
    let t = h + 1;
    let hn = mesh.h_next[h as usize];
    let tn = mesh.h_next[t as usize];
    if hn == NONE || tn == NONE {
        return false;
    }
    same_uv_eps(
        mesh.corner(CornerChannelKind::Uv0, h),
        mesh.corner(CornerChannelKind::Uv0, tn),
    ) && same_uv_eps(
        mesh.corner(CornerChannelKind::Uv0, hn),
        mesh.corner(CornerChannelKind::Uv0, t),
    )
}

fn shaded_smooth_edge(mesh: &EditMesh, e: i32, a: i32, b: i32, normals: &NormalMode) -> bool {
    if matches!(normals.shading, NormalShading::Flat) {
        return false;
    }
    if flag_sharpness(mesh.e_flags[e as usize], true).is_infinite() {
        return false;
    }
    if let NormalShading::AutoSmooth { angle } = normals.shading {
        let na = crate::mesh::geom::face_normal(mesh, a);
        let nb = crate::mesh::geom::face_normal(mesh, b);
        let cosine = dot(na, nb);
        return cosine >= cos((angle * PI) / 180.0) - 1e-12;
    }
    true
}

/// Whether export normals are shared across edge `e` under `normals`.
pub fn smooth_across(mesh: &EditMesh, e: i32, normals: &NormalMode) -> bool {
    let a = mesh.h_face[(e * 2) as usize];
    let b = mesh.h_face[(e * 2 + 1) as usize];
    if a == NONE || b == NONE {
        return false;
    }
    if shaded_smooth_edge(mesh, e, a, b, normals) {
        return true;
    }
    matches!(normals.split, Some(NormalSplit::Seams)) && uv_continuous(mesh, e)
}

/// Derived per-edge classification (`EDGE_KIND_*` bits, indexed by edge ID).
pub fn edge_kinds(mesh: &EditMesh, normals: &NormalMode) -> Vec<u8> {
    let mut kinds = vec![0u8; (mesh.half_high_water >> 1) as usize];
    for e in mesh.edges() {
        let level = flag_sharpness(mesh.e_flags[e as usize], true);
        let mut kind = if level > 0.0 && level.is_finite() {
            EDGE_KIND_CREASE
        } else {
            0
        };
        if mesh.h_face[(e * 2) as usize] == NONE || mesh.h_face[(e * 2 + 1) as usize] == NONE {
            kind |= EDGE_KIND_BOUNDARY;
        } else {
            if !uv_continuous(mesh, e) {
                kind |= EDGE_KIND_SEAM;
            }
            kind |= if smooth_across(mesh, e, normals) {
                EDGE_KIND_SMOOTH
            } else {
                EDGE_KIND_HARD
            };
        }
        kinds[e as usize] = kind;
    }
    kinds
}

// ---------------------------------------------------------------------------
// Normal computation helpers
// ---------------------------------------------------------------------------

fn corner_angle(mesh: &EditMesh, h: i32) -> f64 {
    let hu = h as usize;
    let vp = (mesh.h_vert[hu] as usize) * 3;
    let vn = (mesh.h_vert[mesh.h_next[hu] as usize] as usize) * 3;
    let vr = (mesh.h_vert[mesh.h_prev[hu] as usize] as usize) * 3;
    let (px, py, pz) = (mesh.pos[vp], mesh.pos[vp + 1], mesh.pos[vp + 2]);

    let (mut ux, mut uy, mut uz) = (
        mesh.pos[vn] - px,
        mesh.pos[vn + 1] - py,
        mesh.pos[vn + 2] - pz,
    );
    let ul = hypot3(ux, uy, uz);
    if ul > 0.0 {
        ux /= ul;
        uy /= ul;
        uz /= ul;
    } else {
        ux = 0.0;
        uy = 0.0;
        uz = 0.0;
    }

    let (mut vx, mut vy, mut vz) = (
        mesh.pos[vr] - px,
        mesh.pos[vr + 1] - py,
        mesh.pos[vr + 2] - pz,
    );
    let vl = hypot3(vx, vy, vz);
    if vl > 0.0 {
        vx /= vl;
        vy /= vl;
        vz /= vl;
    } else {
        vx = 0.0;
        vy = 0.0;
        vz = 0.0;
    }

    let cx = uy * vz - uz * vy;
    let cy = uz * vx - ux * vz;
    let cz = ux * vy - uy * vx;
    atan2(hypot3(cx, cy, cz), ux * vx + uy * vy + uz * vz)
}

struct TransferField {
    bvh: TriSoupBvh,
    indices: Vec<u32>,
    normals: Vec<f32>,
    face_n: Vec<Vec3>,
}

impl TransferField {
    fn sample(&self, p: Vec3, reference: Vec3) -> Vec3 {
        let mut visits = 0u64;
        let near = self
            .bvh
            .nearest_bake(p, &mut visits, |t| dot(self.face_n[t], reference) > 0.0)
            .or_else(|| self.bvh.nearest_bake(p, &mut visits, |_| true));
        let Some(near) = near else {
            return [0.0, 0.0, 0.0];
        };
        let w = [1.0 - near.u - near.v, near.u, near.v];
        let mut out = [0.0f64; 3];
        for (k, &wk) in w.iter().enumerate() {
            let idx = (self.indices[near.triangle * 3 + k] as usize) * 3;
            out[0] += wk * (self.normals[idx] as f64);
            out[1] += wk * (self.normals[idx + 1] as f64);
            out[2] += wk * (self.normals[idx + 2] as f64);
        }
        normalize(out)
    }
}

fn build_transfer_field_from_mesh(
    decoded: &EditMesh,
    source_normals: Option<&NormalMode>,
) -> Result<TransferField, ExportError> {
    let src_mode = source_normals.cloned().unwrap_or_default();
    if matches!(src_mode.shading, NormalShading::Transfer { .. }) {
        return Err(ExportError::new(
            "model-invalid-argument",
            "transfer.sourceNormals is not a transfer",
            "{}",
            None,
        ));
    }
    let source = export_mesh(
        decoded,
        &ExportMeshOptions {
            normals: src_mode,
            ..Default::default()
        },
    )?;
    if source.positions.is_empty() || source.normals.is_empty() || source.indices_u32.is_empty() {
        return Err(ExportError::new(
            "model-degenerate",
            "the transfer source exports positions and normals",
            "{}",
            None,
        ));
    }
    let pos_f64: Vec<f64> = source.positions.iter().map(|&v| v as f64).collect();
    let bvh = TriSoupBvh::build(&pos_f64, &source.indices_u32, None);
    let triangles = source.indices_u32.len() / 3;
    let mut face_n = Vec::with_capacity(triangles);
    for t in 0..triangles {
        let i0 = (source.indices_u32[t * 3] as usize) * 3;
        let i1 = (source.indices_u32[t * 3 + 1] as usize) * 3;
        let i2 = (source.indices_u32[t * 3 + 2] as usize) * 3;
        let a = [pos_f64[i0], pos_f64[i0 + 1], pos_f64[i0 + 2]];
        let b = [pos_f64[i1], pos_f64[i1 + 1], pos_f64[i1 + 2]];
        let c = [pos_f64[i2], pos_f64[i2 + 1], pos_f64[i2 + 2]];
        face_n.push(normalize(cross(sub(b, a), sub(c, a))));
    }
    Ok(TransferField {
        bvh,
        indices: source.indices_u32,
        normals: source.normals,
        face_n,
    })
}

fn build_transfer_field(
    from: &[u8],
    source_normals: Option<&NormalMode>,
) -> Result<TransferField, ExportError> {
    let decoded = decode_fxem(from).map_err(|be| ExportError {
        code: be.code,
        message: be.message,
        detail_json: be.detail_json,
        hint: be.hint,
    })?;
    build_transfer_field_from_mesh(&decoded, source_normals)
}

fn validate_normal_mode(normals: &NormalMode) -> Result<(), ExportError> {
    if let Some(split) = &normals.split {
        let split_bad = matches!(split, NormalSplit::Invalid(_))
            || matches!(normals.shading, NormalShading::Flat);
        if split_bad {
            let split_str = match split {
                NormalSplit::Seams => "seams",
                NormalSplit::Invalid(s) => s.as_str(),
            };
            return Err(ExportError::new(
                "model-invalid-argument",
                "normals.split is 'seams' (not with flat) or absent",
                format!(
                    "{{\"split\":{},\"mode\":{}}}",
                    json_escape(split_str),
                    json_escape(normals.shading.mode_name())
                ),
                Some(
                    "flat shading hardens every edge, so there is nothing for a seam-bounded split to soften: drop split, or use mode 'autoSmooth'".to_string(),
                ),
            ));
        }
    }
    match &normals.shading {
        NormalShading::AutoSmooth { angle } => {
            if !(*angle >= 0.0 && *angle <= 180.0) {
                return Err(ExportError::new(
                    "model-invalid-argument",
                    "autoSmooth angle is within [0, 180]",
                    format!("{{\"angle\":{}}}", json_f64(*angle)),
                    None,
                ));
            }
        }
        NormalShading::Weighted {
            bevel_borrow,
            face_weight,
        } => {
            if let Some(borrow) = *bevel_borrow {
                if !(borrow >= 0.0 && borrow <= 180.0) {
                    return Err(ExportError::new(
                        "model-invalid-argument",
                        "weighted bevelBorrow is within [0, 180] degrees",
                        format!("{{\"bevelBorrow\":{}}}", json_f64(borrow)),
                        None,
                    ));
                }
            }
            for (tag, &weight) in face_weight {
                if !(weight >= 0.0 && weight.is_finite()) {
                    return Err(ExportError::new(
                        "model-invalid-argument",
                        "faceWeight values are finite and non-negative",
                        format!(
                            "{{\"tag\":{},\"weight\":{}}}",
                            json_escape(tag),
                            json_f64(weight)
                        ),
                        None,
                    ));
                }
            }
        }
        _ => {}
    }
    Ok(())
}

fn validate_mesh_channels(
    mesh: &EditMesh,
    faces: &[i32],
) -> Result<Vec<CornerChannelKind>, ExportError> {
    if faces.is_empty() {
        return Err(ExportError::new(
            "model-precondition",
            "the mesh has at least one face to export",
            "{}",
            None,
        ));
    }
    let exported: Vec<CornerChannelKind> = CornerChannelKind::RENDER
        .iter()
        .copied()
        .filter(|&k| {
            mesh.channels[k as usize].as_ref().is_some_and(|ch| {
                faces.iter().any(|&f| {
                    let start = mesh.f_half[f as usize];
                    let mut h = start;
                    loop {
                        if (h as usize) < ch.set.len() && ch.set[h as usize] != 0 {
                            return true;
                        }
                        h = mesh.h_next[h as usize];
                        if h == start {
                            return false;
                        }
                    }
                })
            })
        })
        .collect();

    if exported.contains(&CornerChannelKind::Uv0) {
        let mut missing_count = 0usize;
        let mut first_face = NONE;
        for &f in faces {
            let start = mesh.f_half[f as usize];
            let mut h = start;
            let mut has_missing = false;
            loop {
                if mesh.corner(CornerChannelKind::Uv0, h).is_none() {
                    has_missing = true;
                    break;
                }
                h = mesh.h_next[h as usize];
                if h == start {
                    break;
                }
            }
            if has_missing {
                if first_face == NONE {
                    first_face = f;
                }
                missing_count += 1;
            }
        }
        if missing_count > 0 {
            return Err(ExportError::new(
                "model-precondition",
                "every face has uv0 values before export",
                format!(
                    "{{\"channel\":\"uv0\",\"missingFaces\":{missing_count},\"firstFace\":{first_face}}}"
                ),
                Some("topology edits leave new faces without UVs; call m.uv.project({ mode: 'box', scale }) after the last topology edit".to_string()),
            ));
        }
    }

    if !exported.contains(&CornerChannelKind::Uv0) {
        return Err(ExportError::new(
            "model-precondition",
            "the mesh has uv0 values (tangents and the standard pipeline need UVs)",
            "{}",
            Some("call m.uv.project({ mode: 'box', scale }) before finish".to_string()),
        ));
    }

    Ok(exported)
}

fn compute_face_normals_and_areas(mesh: &EditMesh, faces: &[i32]) -> (Vec<f64>, Vec<f64>) {
    let mut face_normal_f64 = vec![0.0f64; (mesh.face_high_water as usize) * 3];
    let mut face_area_f64 = vec![0.0f64; mesh.face_high_water as usize];

    for &f in faces {
        let fu = f as usize;
        let h0 = mesh.f_half[fu];
        let (mut nx, mut ny, mut nz) = (0.0f64, 0.0f64, 0.0f64);
        let mut h = h0;
        loop {
            let hn = mesh.h_next[h as usize];
            let a3 = (mesh.h_vert[h as usize] as usize) * 3;
            let b3 = (mesh.h_vert[hn as usize] as usize) * 3;
            let (ax, ay, az) = (mesh.pos[a3], mesh.pos[a3 + 1], mesh.pos[a3 + 2]);
            let (bx, by, bz) = (mesh.pos[b3], mesh.pos[b3 + 1], mesh.pos[b3 + 2]);
            nx += (ay - by) * (az + bz);
            ny += (az - bz) * (ax + bx);
            nz += (ax - bx) * (ay + by);
            h = hn;
            if h == h0 {
                break;
            }
        }
        let len = hypot3(nx, ny, nz);
        face_area_f64[fu] = 0.5 * len;
        if len > 0.0 {
            let inv = 1.0 / len;
            face_normal_f64[fu * 3] = nx * inv;
            face_normal_f64[fu * 3 + 1] = ny * inv;
            face_normal_f64[fu * 3 + 2] = nz * inv;
        }
    }

    (face_normal_f64, face_area_f64)
}

fn build_normal_groups(
    mesh: &EditMesh,
    face_normal_f64: &[f64],
    normals: &NormalMode,
) -> UnionFind {
    let mut groups = UnionFind::new(mesh.half_high_water as usize);
    if matches!(normals.shading, NormalShading::Flat) {
        return groups;
    }
    let seam_split = matches!(normals.split, Some(NormalSplit::Seams));
    let seam_uv = &mesh.channels[CornerChannelKind::Uv0 as usize]
        .as_ref()
        .expect("uv0 validated")
        .values;
    let auto_smooth_cos = match normals.shading {
        NormalShading::AutoSmooth { angle } => Some(cos((angle * PI) / 180.0) - 1e-12),
        _ => None,
    };

    for e in mesh.edges() {
        let h = (e * 2) as usize;
        let t = h + 1;
        let a = mesh.h_face[h];
        let b = mesh.h_face[t];
        if a == NONE || b == NONE {
            continue;
        }
        let mut smooth = !flag_sharpness(mesh.e_flags[e as usize], true).is_infinite();
        if smooth {
            if let Some(thresh) = auto_smooth_cos {
                let a3 = (a as usize) * 3;
                let b3 = (b as usize) * 3;
                let dot_ab = face_normal_f64[a3] * face_normal_f64[b3]
                    + face_normal_f64[a3 + 1] * face_normal_f64[b3 + 1]
                    + face_normal_f64[a3 + 2] * face_normal_f64[b3 + 2];
                smooth = dot_ab >= thresh;
            }
        }
        let hn = mesh.h_next[h] as usize;
        let tn = mesh.h_next[t] as usize;
        if !smooth {
            if !seam_split {
                continue;
            }
            // Match `finish.ts` lines 534-540 exact float equality on uv0.
            if seam_uv[h * 2] != seam_uv[tn * 2]
                || seam_uv[h * 2 + 1] != seam_uv[tn * 2 + 1]
                || seam_uv[t * 2] != seam_uv[hn * 2]
                || seam_uv[t * 2 + 1] != seam_uv[hn * 2 + 1]
            {
                continue;
            }
        }
        groups.union(h, tn);
        groups.union(hn, t);
    }

    groups
}

struct GroupMember {
    n: Vec3,
    w: f64,
    area: f64,
}

fn accumulate_group_normals(
    mesh: &EditMesh,
    faces: &[i32],
    face_normal_f64: &[f64],
    face_area_f64: &[f64],
    groups: &mut UnionFind,
    normals: &NormalMode,
) -> (Vec<f64>, Vec<u8>) {
    let half_hw = mesh.half_high_water as usize;
    let mut group_normal_f64 = vec![0.0f64; half_hw * 3];
    let mut group_has_normal = vec![0u8; half_hw];

    let tag_weight: Vec<(i32, f64)> = match &normals.shading {
        NormalShading::Weighted { face_weight, .. } => face_weight
            .iter()
            .map(|(tag, &w)| (mesh.find_tag_index(tag), w))
            .collect(),
        _ => Vec::new(),
    };
    let borrow_cos = match &normals.shading {
        NormalShading::Weighted {
            bevel_borrow: Some(deg),
            ..
        } => Some(cos((deg * PI) / 180.0)),
        _ => None,
    };
    let need_area_weight = matches!(
        normals.shading,
        NormalShading::Weighted { .. } | NormalShading::Surface
    );
    let is_flat = matches!(normals.shading, NormalShading::Flat);

    let mut members: HashMap<usize, Vec<GroupMember>, FxBuildHasher> =
        HashMap::with_hasher(FxBuildHasher);

    for &f in faces {
        let fu = f as usize;
        let f3 = fu * 3;
        let fn_v = [
            face_normal_f64[f3],
            face_normal_f64[f3 + 1],
            face_normal_f64[f3 + 2],
        ];
        let area = face_area_f64[fu];
        let fw = if need_area_weight {
            let mut w = 1.0;
            for &(tag, weight) in &tag_weight {
                if tag >= 0 && mesh.has_tag(f, tag) {
                    w *= weight;
                }
            }
            area * w
        } else {
            1.0
        };
        let h0 = mesh.f_half[fu];
        let mut h = h0;
        loop {
            let root = groups.find(h as usize);
            let weight = if is_flat {
                1.0
            } else {
                corner_angle(mesh, h) * fw
            };
            if borrow_cos.is_some() {
                members.entry(root).or_default().push(GroupMember {
                    n: fn_v,
                    w: weight,
                    area,
                });
            } else {
                let r3 = root * 3;
                group_normal_f64[r3] += fn_v[0] * weight;
                group_normal_f64[r3 + 1] += fn_v[1] * weight;
                group_normal_f64[r3 + 2] += fn_v[2] * weight;
                group_has_normal[root] = 1;
            }
            h = mesh.h_next[h as usize];
            if h == h0 {
                break;
            }
        }
    }

    if let Some(borrow) = borrow_cos {
        for (root, list) in members {
            let largest = list
                .iter()
                .map(|m| m.area)
                .fold(f64::NEG_INFINITY, f64::max);
            let threshold = BEVEL_AREA_RATIO * largest;
            let large: Vec<Vec3> = list
                .iter()
                .filter(|m| m.area >= threshold)
                .map(|m| m.n)
                .collect();
            let (mut sx, mut sy, mut sz) = (0.0f64, 0.0f64, 0.0f64);
            for m in &list {
                if m.area < threshold && large.iter().any(|&ln| dot(ln, m.n) >= borrow) {
                    continue;
                }
                sx += m.n[0] * m.w;
                sy += m.n[1] * m.w;
                sz += m.n[2] * m.w;
            }
            let r3 = root * 3;
            group_normal_f64[r3] = sx;
            group_normal_f64[r3 + 1] = sy;
            group_normal_f64[r3 + 2] = sz;
            group_has_normal[root] = 1;
        }
    }

    (group_normal_f64, group_has_normal)
}

// ---------------------------------------------------------------------------
// Vertex splitting & triangulation
// ---------------------------------------------------------------------------

struct SplitVertexTable<'a> {
    mesh: &'a EditMesh,
    channels: Vec<(usize, &'a [f32], &'a [u8])>,
    vertex_corner: Vec<i32>,
    render_group: Vec<usize>,
    render_sign: Vec<i8>,
    same_vertex_next: Vec<i32>,
    first_render: Vec<i32>,
}

impl<'a> SplitVertexTable<'a> {
    fn new(mesh: &'a EditMesh, exported: &[CornerChannelKind]) -> Self {
        let channels = exported
            .iter()
            .map(|&kind| {
                let ch = mesh.channels[kind as usize]
                    .as_ref()
                    .expect("exported channel validated");
                (ch.dim, ch.values.as_slice(), ch.set.as_slice())
            })
            .collect();
        Self {
            mesh,
            channels,
            vertex_corner: Vec::new(),
            render_group: Vec::new(),
            render_sign: Vec::new(),
            same_vertex_next: Vec::new(),
            first_render: vec![NONE; mesh.vertex_high_water as usize],
        }
    }

    #[inline]
    fn same_values(&self, a: i32, b: i32) -> bool {
        let au = a as usize;
        let bu = b as usize;
        for &(dim, values, set) in &self.channels {
            let sa = set.get(au).copied().unwrap_or(0) != 0;
            let sb = set.get(bu).copied().unwrap_or(0) != 0;
            if sa != sb {
                return false;
            }
            if !sa {
                continue;
            }
            let ao = au * dim;
            let bo = bu * dim;
            if (0..dim)
                .any(|i| canonical_f32_bits(values[ao + i]) != canonical_f32_bits(values[bo + i]))
            {
                return false;
            }
        }
        true
    }

    fn render_of(&mut self, h: i32, sign: i8, groups: &mut UnionFind) -> u32 {
        let v = self.mesh.h_vert[h as usize] as usize;
        let group = groups.find(h as usize);
        let mut r = self.first_render[v];
        while r != NONE {
            let ru = r as usize;
            let other = self.render_sign[ru];
            if (sign == 0 || other == 0 || other == sign)
                && self.render_group[ru] == group
                && self.same_values(self.vertex_corner[ru], h)
            {
                if other == 0 {
                    self.render_sign[ru] = sign;
                }
                return r as u32;
            }
            r = self.same_vertex_next[ru];
        }
        let index = self.vertex_corner.len() as i32;
        self.vertex_corner.push(h);
        self.render_group.push(group);
        self.render_sign.push(sign);
        self.same_vertex_next.push(self.first_render[v]);
        self.first_render[v] = index;
        index as u32
    }
}

#[inline]
fn uv_handedness(uv_values: &[f32], halves: &[i32]) -> i8 {
    let mut area = 0.0f64;
    let n = halves.len();
    for k in 0..n {
        let h = halves[k] as usize;
        let g = halves[(k + 1) % n] as usize;
        area += (uv_values[h * 2] as f64) * (uv_values[g * 2 + 1] as f64)
            - (uv_values[g * 2] as f64) * (uv_values[h * 2 + 1] as f64);
    }
    if area > 0.0 {
        1
    } else if area < 0.0 {
        -1
    } else {
        0
    }
}

struct TriangulatedTopology {
    vertex_corner: Vec<i32>,
    triangle_corner: Vec<i32>,
    indices: Vec<u32>,
    triangle_face: Vec<i32>,
    triangle_edge: Vec<i32>,
    submeshes: Vec<ExportSubmesh>,
    slot_order: Vec<i32>,
}

fn triangulate_and_split(
    mesh: &EditMesh,
    faces: &[i32],
    exported: &[CornerChannelKind],
    groups: &mut UnionFind,
    face_map: Option<&[u32]>,
) -> Result<TriangulatedTopology, ExportError> {
    let mut faces_by_material: BTreeMap<i32, Vec<i32>> = BTreeMap::new();
    for &f in faces {
        faces_by_material
            .entry(mesh.f_material[f as usize])
            .or_default()
            .push(f);
    }
    let uv_values = &mesh.channels[CornerChannelKind::Uv0 as usize]
        .as_ref()
        .expect("uv0 validated")
        .values;

    let mut splitter = SplitVertexTable::new(mesh, exported);
    let mut triangle_corner: Vec<i32> = Vec::new();
    let mut indices: Vec<u32> = Vec::new();
    let mut triangle_face: Vec<i32> = Vec::new();
    let mut triangle_edge: Vec<i32> = Vec::new();
    let mut submeshes: Vec<ExportSubmesh> = Vec::with_capacity(faces_by_material.len());
    let mut slot_order: Vec<i32> = Vec::with_capacity(faces_by_material.len());
    let mut halves_scratch: Vec<i32> = Vec::new();
    let mut loop_pts: Vec<Vec3> = Vec::new();

    for (slot_index, (&material, slot_faces)) in faces_by_material.iter().enumerate() {
        slot_order.push(material);
        let start = indices.len() as u32;
        for &f in slot_faces {
            halves_scratch.clear();
            let h0 = mesh.f_half[f as usize];
            let mut h = h0;
            loop {
                halves_scratch.push(h);
                h = mesh.h_next[h as usize];
                if h == h0 {
                    break;
                }
            }
            let n_halves = halves_scratch.len();
            let sign = uv_handedness(uv_values, &halves_scratch);
            if n_halves == 3 {
                let (h_a, h_b, h_c) = (halves_scratch[0], halves_scratch[1], halves_scratch[2]);
                indices.push(splitter.render_of(h_a, sign, groups));
                indices.push(splitter.render_of(h_b, sign, groups));
                indices.push(splitter.render_of(h_c, sign, groups));
                triangle_corner.push(h_a);
                triangle_corner.push(h_b);
                triangle_corner.push(h_c);
                triangle_edge.push(h_a >> 1);
                triangle_edge.push(h_b >> 1);
                triangle_edge.push(h_c >> 1);
                triangle_face.push(f);
                continue;
            }
            loop_pts.clear();
            loop_pts.reserve(n_halves);
            for &hh in &halves_scratch {
                loop_pts.push(mesh.position(mesh.h_vert[hh as usize]));
            }
            let Some(local) = triangulate_loop(&loop_pts) else {
                let reported_face = remap_face_id(f, face_map);
                return Err(ExportError::new(
                    "model-degenerate",
                    "every face can be triangulated by ear clipping in its best-fit plane",
                    format!("{{\"face\":{reported_face}}}"),
                    Some(
                        "the face overlaps itself in its best-fit plane; split or rebuild it"
                            .to_string(),
                    ),
                ));
            };
            for tri in local.chunks_exact(3) {
                for (j, &a) in tri.iter().enumerate() {
                    let ha = halves_scratch[a];
                    indices.push(splitter.render_of(ha, sign, groups));
                    triangle_corner.push(ha);
                    let b = tri[(j + 1) % 3];
                    triangle_edge.push(if (a + 1) % n_halves == b {
                        ha >> 1
                    } else {
                        NONE
                    });
                }
                triangle_face.push(f);
            }
        }
        submeshes.push(ExportSubmesh {
            index_offset: start,
            index_count: (indices.len() as u32) - start,
            material_slot: slot_index as u32,
        });
    }

    Ok(TriangulatedTopology {
        vertex_corner: splitter.vertex_corner,
        triangle_corner,
        indices,
        triangle_face,
        triangle_edge,
        submeshes,
        slot_order,
    })
}

#[inline]
fn remap_face_id(compacted_face: i32, face_map: Option<&[u32]>) -> i64 {
    match face_map {
        Some(map) => map
            .get(compacted_face as usize)
            .copied()
            .map_or(compacted_face as i64, |orig| orig as i64),
        None => compacted_face as i64,
    }
}

// ---------------------------------------------------------------------------
// Vertex attribute assembly & post-f32 sliver gate
// ---------------------------------------------------------------------------

struct AssembledAttributes {
    positions: Vec<f32>,
    normals: Vec<f32>,
    uvs: [Option<Vec<f32>>; 8],
    color: Option<Vec<f32>>,
    exact_count: usize,
}

struct NormalSources<'a> {
    face_normal_f64: &'a [f64],
    group_normal_f64: &'a [f64],
    group_has_normal: &'a [u8],
    exact_normal: Option<&'a BTreeMap<usize, Vec3>>,
    transfer: Option<&'a TransferField>,
}

fn assemble_vertex_attributes(
    mesh: &EditMesh,
    vertex_corner: &[i32],
    exported: &[CornerChannelKind],
    groups: &mut UnionFind,
    sources: &NormalSources<'_>,
) -> AssembledAttributes {
    let count = vertex_corner.len();
    let mut positions = vec![0.0f32; count * 3];
    let mut normals = vec![0.0f32; count * 3];
    let mut uvs: [Option<Vec<f32>>; 8] = Default::default();
    let mut color: Option<Vec<f32>> = None;
    let mut exact_count = 0usize;

    for &kind in exported {
        match kind {
            CornerChannelKind::Color => color = Some(vec![0.0f32; count * 4]),
            _ => uvs[kind as usize] = Some(vec![0.0f32; count * 2]),
        }
    }

    for (i, &h) in vertex_corner.iter().enumerate() {
        let hu = h as usize;
        let v3 = (mesh.h_vert[hu] as usize) * 3;
        let (px, py, pz) = (mesh.pos[v3], mesh.pos[v3 + 1], mesh.pos[v3 + 2]);
        let i3 = i * 3;
        positions[i3] = px as f32;
        positions[i3 + 1] = py as f32;
        positions[i3 + 2] = pz as f32;

        let root = groups.find(hu);
        let (mut nx, mut ny, mut nz) =
            if let Some(&exact) = sources.exact_normal.and_then(|map| map.get(&root)) {
                exact_count += 1;
                (exact[0], exact[1], exact[2])
            } else if sources.group_has_normal[root] != 0 {
                let r3 = root * 3;
                (
                    sources.group_normal_f64[r3],
                    sources.group_normal_f64[r3 + 1],
                    sources.group_normal_f64[r3 + 2],
                )
            } else {
                let f = mesh.h_face[hu];
                if f != NONE {
                    let f3 = (f as usize) * 3;
                    (
                        sources.face_normal_f64[f3],
                        sources.face_normal_f64[f3 + 1],
                        sources.face_normal_f64[f3 + 2],
                    )
                } else {
                    (0.0, 1.0, 0.0)
                }
            };
        let nl = hypot3(nx, ny, nz);
        if nl > 0.0 {
            nx /= nl;
            ny /= nl;
            nz /= nl;
        } else {
            nx = 0.0;
            ny = 0.0;
            nz = 0.0;
        }
        if let Some(tf) = sources.transfer {
            let tn = tf.sample([px, py, pz], [nx, ny, nz]);
            normals[i3] = tn[0] as f32;
            normals[i3 + 1] = tn[1] as f32;
            normals[i3 + 2] = tn[2] as f32;
        } else {
            normals[i3] = nx as f32;
            normals[i3 + 1] = ny as f32;
            normals[i3 + 2] = nz as f32;
        }

        for &kind in exported {
            let ch = mesh.channels[kind as usize]
                .as_ref()
                .expect("exported channel validated");
            if hu >= ch.set.len() || ch.set[hu] == 0 {
                continue;
            }
            let src = &ch.values;
            match kind {
                CornerChannelKind::Color => {
                    let dst = color.as_mut().expect("color allocated");
                    dst[i * 4..i * 4 + 4].copy_from_slice(&src[hu * 4..hu * 4 + 4]);
                }
                _ => {
                    let dst = uvs[kind as usize].as_mut().expect("uv allocated");
                    dst[i * 2] = src[hu * 2];
                    dst[i * 2 + 1] = src[hu * 2 + 1];
                }
            }
        }
    }

    AssembledAttributes {
        positions,
        normals,
        uvs,
        color,
        exact_count,
    }
}

fn drop_slivers_and_check_inversions(
    mesh: &EditMesh,
    positions: &[f32],
    face_normal_f64: &[f64],
    topo: &mut TriangulatedTopology,
    face_map: Option<&[u32]>,
) -> Result<usize, ExportError> {
    let tri_total = topo.indices.len() / 3;
    let mut is_sliver = vec![false; tri_total];
    let mut sliver_count = 0usize;

    for t in 0..tri_total {
        let idx0 = topo.indices[t * 3] as usize;
        let idx1 = topo.indices[t * 3 + 1] as usize;
        let idx2 = topo.indices[t * 3 + 2] as usize;
        let i0 = idx0 * 3;
        let i1 = idx1 * 3;
        let i2 = idx2 * 3;
        let (ax, ay, az) = (
            positions[i0] as f64,
            positions[i0 + 1] as f64,
            positions[i0 + 2] as f64,
        );
        let (e1x, e1y, e1z) = (
            positions[i1] as f64 - ax,
            positions[i1 + 1] as f64 - ay,
            positions[i1 + 2] as f64 - az,
        );
        let (e2x, e2y, e2z) = (
            positions[i2] as f64 - ax,
            positions[i2 + 1] as f64 - ay,
            positions[i2 + 2] as f64 - az,
        );
        let nx = e1y * e2z - e1z * e2y;
        let ny = e1z * e2x - e1x * e2z;
        let nz = e1x * e2y - e1y * e2x;
        let face = topo.triangle_face[t];
        let f3 = (face as usize) * 3;
        if nx * face_normal_f64[f3] + ny * face_normal_f64[f3 + 1] + nz * face_normal_f64[f3 + 2]
            > 0.0
        {
            continue;
        }
        let exact = [
            mesh.position(mesh.h_vert[topo.vertex_corner[idx0] as usize]),
            mesh.position(mesh.h_vert[topo.vertex_corner[idx1] as usize]),
            mesh.position(mesh.h_vert[topo.vertex_corner[idx2] as usize]),
        ];
        let longest = length(sub(exact[1], exact[0]))
            .max(length(sub(exact[2], exact[1])))
            .max(length(sub(exact[0], exact[2])));
        let altitude = if longest > 0.0 {
            length(cross(sub(exact[1], exact[0]), sub(exact[2], exact[0]))) / longest
        } else {
            0.0
        };
        let mut reach = 0.0f64;
        for pt in &exact {
            for &coord in pt {
                let a = coord.abs();
                if a > reach {
                    reach = a;
                }
            }
        }
        if altitude <= F32_SLIVER_STEPS * reach * F32_EPSILON {
            is_sliver[t] = true;
            sliver_count += 1;
            continue;
        }
        let reported_face = remap_face_id(face, face_map);
        let at = scale(add(add(exact[0], exact[1]), exact[2]), 1.0 / 3.0);
        return Err(ExportError::new(
            "model-degenerate",
            "no triangle collapses or inverts after f32 conversion",
            format!(
                "{{\"face\":{reported_face},\"triangle\":{t},\"at\":{},\"vertices\":[{},{},{}],\"altitude\":{}}}",
                fmt_vec3_json(at),
                fmt_vec3_json(exact[0]),
                fmt_vec3_json(exact[1]),
                fmt_vec3_json(exact[2]),
                json_f64(altitude)
            ),
            None,
        ));
    }

    if sliver_count > 0 {
        let mut kept_indices = Vec::with_capacity((tri_total - sliver_count) * 3);
        let mut kept_corners = Vec::with_capacity((tri_total - sliver_count) * 3);
        let mut kept_faces = Vec::with_capacity(tri_total - sliver_count);
        let mut kept_edges = Vec::with_capacity((tri_total - sliver_count) * 3);
        for submesh in &mut topo.submeshes {
            let offset = kept_indices.len() as u32;
            let t_start = (submesh.index_offset / 3) as usize;
            let t_end = ((submesh.index_offset + submesh.index_count) / 3) as usize;
            for t in t_start..t_end {
                if is_sliver[t] {
                    continue;
                }
                kept_indices.push(topo.indices[t * 3]);
                kept_indices.push(topo.indices[t * 3 + 1]);
                kept_indices.push(topo.indices[t * 3 + 2]);
                kept_corners.push(topo.triangle_corner[t * 3]);
                kept_corners.push(topo.triangle_corner[t * 3 + 1]);
                kept_corners.push(topo.triangle_corner[t * 3 + 2]);
                kept_faces.push(topo.triangle_face[t]);
                kept_edges.push(topo.triangle_edge[t * 3]);
                kept_edges.push(topo.triangle_edge[t * 3 + 1]);
                kept_edges.push(topo.triangle_edge[t * 3 + 2]);
            }
            submesh.index_offset = offset;
            submesh.index_count = (kept_indices.len() as u32) - offset;
        }
        topo.indices = kept_indices;
        topo.triangle_corner = kept_corners;
        topo.triangle_face = kept_faces;
        topo.triangle_edge = kept_edges;
    }

    Ok(sliver_count)
}

fn validate_finite_buffer(name: &str, values: &[f32]) -> Result<(), ExportError> {
    for (idx, &v) in values.iter().enumerate() {
        if !v.is_finite() {
            return Err(ExportError::new(
                "model-degenerate",
                "the exported buffers form a valid MeshAsset",
                format!(
                    "{{\"cause\":\"invalid-value\",\"detail\":{{\"field\":{},\"reason\":{}}}}}",
                    json_escape(name),
                    json_escape(&format!("{name}[{idx}] must be finite"))
                ),
                None,
            ));
        }
    }
    Ok(())
}

fn compute_aabb(positions: &[f32]) -> [f32; 6] {
    if positions.is_empty() {
        return [0.0; 6];
    }
    let mut min_x = f32::INFINITY;
    let mut min_y = f32::INFINITY;
    let mut min_z = f32::INFINITY;
    let mut max_x = f32::NEG_INFINITY;
    let mut max_y = f32::NEG_INFINITY;
    let mut max_z = f32::NEG_INFINITY;
    for chunk in positions.chunks_exact(3) {
        let (x, y, z) = (chunk[0], chunk[1], chunk[2]);
        if x < min_x {
            min_x = x;
        }
        if y < min_y {
            min_y = y;
        }
        if z < min_z {
            min_z = z;
        }
        if x > max_x {
            max_x = x;
        }
        if y > max_y {
            max_y = y;
        }
        if z > max_z {
            max_z = z;
        }
    }
    [min_x, min_y, min_z, max_x, max_y, max_z]
}

fn channel_to_attr_kind(kind: CornerChannelKind) -> AttributeKind {
    match kind {
        CornerChannelKind::Uv0 => AttributeKind::Uv,
        CornerChannelKind::Uv1 => AttributeKind::Uv1,
        CornerChannelKind::Uv2 => AttributeKind::Uv2,
        CornerChannelKind::Uv3 => AttributeKind::Uv3,
        CornerChannelKind::Uv4 => AttributeKind::Uv4,
        CornerChannelKind::Uv5 => AttributeKind::Uv5,
        CornerChannelKind::Uv6 => AttributeKind::Uv6,
        CornerChannelKind::Uv7 => AttributeKind::Uv7,
        CornerChannelKind::Color => AttributeKind::Color,
        CornerChannelKind::Domain => {
            unreachable!("internal domain channel is never exported as a render attribute")
        }
    }
}

fn pack_interleaved_vertices(
    vertex_count: usize,
    attrs: &AssembledAttributes,
    tangents: &[f32],
    exported: &[CornerChannelKind],
) -> Result<(Vec<u8>, u32), ExportError> {
    let mut raw_spec = vec![
        (AttributeKind::Position, AttributeFormat::Float32x3),
        (AttributeKind::Normal, AttributeFormat::Float32x3),
        (AttributeKind::Tangent, AttributeFormat::Float32x4),
    ];
    for &kind in exported {
        let ak = channel_to_attr_kind(kind);
        raw_spec.push((ak, ak.default_format()));
    }
    let layout = VertexLayoutSpec::from_entries(&raw_spec, true).map_err(|e| {
        ExportError::new(
            "model-degenerate",
            "the exported buffers form a valid MeshAsset",
            format!("{{\"cause\":{}}}", json_escape(&e.reason)),
            None,
        )
    })?;
    let stride = layout.array_stride;
    let mut packed = vec![0u8; vertex_count * stride];
    for entry in &layout.entries {
        let slice: &[f32] = match entry.kind {
            AttributeKind::Position => &attrs.positions,
            AttributeKind::Normal => &attrs.normals,
            AttributeKind::Tangent => tangents,
            AttributeKind::Uv => attrs.uvs[0].as_deref().expect("uv0"),
            AttributeKind::Uv1 => attrs.uvs[1].as_deref().expect("uv1"),
            AttributeKind::Uv2 => attrs.uvs[2].as_deref().expect("uv2"),
            AttributeKind::Uv3 => attrs.uvs[3].as_deref().expect("uv3"),
            AttributeKind::Uv4 => attrs.uvs[4].as_deref().expect("uv4"),
            AttributeKind::Uv5 => attrs.uvs[5].as_deref().expect("uv5"),
            AttributeKind::Uv6 => attrs.uvs[6].as_deref().expect("uv6"),
            AttributeKind::Uv7 => attrs.uvs[7].as_deref().expect("uv7"),
            AttributeKind::Color => attrs.color.as_deref().expect("color"),
            _ => continue,
        };
        let comps = entry.format.component_count();
        let off = entry.offset;
        for v in 0..vertex_count {
            let dst_base = v * stride + off;
            let src_base = v * comps;
            for (c, &val) in slice[src_base..src_base + comps].iter().enumerate() {
                packed[dst_base + c * 4..dst_base + c * 4 + 4].copy_from_slice(&val.to_le_bytes());
            }
        }
    }
    Ok((packed, stride as u32))
}

fn pack_domain_for_corners(mesh: &EditMesh, corners: &[i32]) -> Vec<f32> {
    let mut dom = Vec::with_capacity(corners.len() * 3);
    for &h in corners {
        if let Some(d) = mesh.corner(CornerChannelKind::Domain, h) {
            dom.push(d[0]);
            dom.push(d[1]);
            dom.push(d[2]);
        } else {
            dom.extend_from_slice(&[-1.0, 0.0, 0.0]);
        }
    }
    dom
}

fn build_sidecar(
    mesh: &EditMesh,
    vertex_corner: Vec<i32>,
    triangle_corner: &[i32],
    triangle_face: Vec<i32>,
    triangle_edge: Vec<i32>,
) -> ExportSidecar {
    let faces = mesh.face_high_water as usize;
    let edges = (mesh.half_high_water >> 1) as usize;
    let tag_words = mesh.tag_words;
    let has_domain = mesh.channels[CornerChannelKind::Domain as usize]
        .as_ref()
        .is_some_and(|ch| ch.set.iter().any(|&s| s != 0));
    let (vertex_domain, corner_domain) = if has_domain {
        (
            Some(pack_domain_for_corners(mesh, &vertex_corner)),
            Some(pack_domain_for_corners(mesh, triangle_corner)),
        )
    } else {
        (None, None)
    };
    ExportSidecar {
        vertex_corner,
        triangle_face,
        triangle_edge,
        f_material: mesh.f_material[..faces].to_vec(),
        f_label: mesh.f_label[..faces].to_vec(),
        f_role: mesh.f_role[..faces].to_vec(),
        f_flags: mesh.f_flags[..faces].to_vec(),
        f_tags: mesh.f_tags[..faces * tag_words].to_vec(),
        tag_words: tag_words as u32,
        e_flags: mesh.e_flags[..edges].to_vec(),
        tag_names: mesh.tag_names.clone(),
        label_names: mesh.label_names.clone(),
        role_names: mesh.role_names.clone(),
        material_names: mesh.material_names.clone(),
        vertex_domain,
        corner_domain,
    }
}

// ---------------------------------------------------------------------------
// Public export entrypoints
// ---------------------------------------------------------------------------

/// Export an `EditMesh` to GPU-ready render buffers, sidecar provenance tables,
/// and JSON metadata, matching `exportMesh` in `packages/modeling/src/finish.ts`.
pub fn export_mesh(
    mesh: &EditMesh,
    options: &ExportMeshOptions,
) -> Result<ExportMeshOutput, ExportError> {
    export_mesh_with_transfer_mesh(mesh, options, None)
}

fn export_mesh_with_transfer_mesh(
    mesh: &EditMesh,
    options: &ExportMeshOptions,
    transfer_mesh: Option<&EditMesh>,
) -> Result<ExportMeshOutput, ExportError> {
    if options.compact {
        let compacted = compact_edit_mesh(mesh);
        export_mesh_inner(
            &compacted.mesh,
            options,
            Some(&compacted.face_map),
            transfer_mesh,
        )
    } else {
        export_mesh_inner(mesh, options, None, transfer_mesh)
    }
}

/// Parse JSON options and run `export_mesh` in one call (WASM-friendly entrypoint).
pub fn export_mesh_from_json(
    mesh: &EditMesh,
    options_json: &str,
    transfer_from: Option<&[u8]>,
) -> Result<ExportMeshOutput, ExportError> {
    let options = parse_export_options_json(options_json, transfer_from)?;
    export_mesh(mesh, &options)
}

/// Extended JSON export supporting an optional live transfer source `EditMesh` handle
/// (bypassing FXEM decode) and an optional separate recorded-patches JSON payload.
pub fn export_mesh_with_surface_from_json(
    mesh: &EditMesh,
    options_json: &str,
    transfer_from: Option<&[u8]>,
    transfer_mesh: Option<&EditMesh>,
    surfaces_json: Option<&str>,
) -> Result<ExportMeshOutput, ExportError> {
    let mut options = parse_export_options_json(options_json, transfer_from)?;
    if let Some(raw_surfaces) = surfaces_json {
        if !raw_surfaces.trim().is_empty() {
            options.surfaces = export_surface_normals::parse_recorded_patches_str(raw_surfaces)?;
        }
    }
    export_mesh_with_transfer_mesh(mesh, &options, transfer_mesh)
}

fn export_mesh_inner(
    mesh: &EditMesh,
    options: &ExportMeshOptions,
    face_map: Option<&[u32]>,
    transfer_mesh: Option<&EditMesh>,
) -> Result<ExportMeshOutput, ExportError> {
    let normals = &options.normals;
    validate_normal_mode(normals)?;

    let transfer = match &normals.shading {
        NormalShading::Transfer {
            from,
            source_normals,
        } => {
            let field = if let Some(src_mesh) = transfer_mesh {
                build_transfer_field_from_mesh(src_mesh, source_normals.as_deref())?
            } else {
                build_transfer_field(from, source_normals.as_deref())?
            };
            Some(field)
        }
        _ => None,
    };

    let faces = mesh.faces();
    let exported = validate_mesh_channels(mesh, &faces)?;
    let (face_normal_f64, face_area_f64) = compute_face_normals_and_areas(mesh, &faces);
    let mut groups = build_normal_groups(mesh, &face_normal_f64, normals);
    let (group_normal_f64, group_has_normal) = accumulate_group_normals(
        mesh,
        &faces,
        &face_normal_f64,
        &face_area_f64,
        &mut groups,
        normals,
    );

    let domain = options.domain.unwrap_or(CornerChannelKind::Domain);
    let exact_normal = if matches!(normals.shading, NormalShading::Surface) {
        export_surface_normals::validate_surface_domain_attributes(
            mesh,
            &faces,
            &options.surfaces,
            domain,
        )?;
        Some(export_surface_normals::surface_normals(
            mesh,
            &faces,
            &face_normal_f64,
            &mut groups,
            &options.surfaces,
            domain,
        ))
    } else {
        None
    };

    let mut topo = triangulate_and_split(mesh, &faces, &exported, &mut groups, face_map)?;
    let count = topo.vertex_corner.len();
    let sources = NormalSources {
        face_normal_f64: &face_normal_f64,
        group_normal_f64: &group_normal_f64,
        group_has_normal: &group_has_normal,
        exact_normal: exact_normal.as_ref(),
        transfer: transfer.as_ref(),
    };
    let attrs =
        assemble_vertex_attributes(mesh, &topo.vertex_corner, &exported, &mut groups, &sources);
    let slivers = drop_slivers_and_check_inversions(
        mesh,
        &attrs.positions,
        &face_normal_f64,
        &mut topo,
        face_map,
    )?;

    let triangles = topo.indices.len() / 3;
    let use_u16 = count <= 0xffff;
    let uv0 = attrs.uvs[0].as_deref().expect("uv0 validated");

    let tangents = compute_tangent_vec4(&attrs.positions, &attrs.normals, uv0, Some(&topo.indices))
        .map_err(|e| {
            let cause = if e.reason.starts_with("material-tangent-required") {
                "material-tangent-required"
            } else {
                "invalid-value"
            };
            ExportError::new(
                "model-degenerate",
                "tangents can be derived from positions, normals and UVs",
                format!("{{\"cause\":{}}}", json_escape(cause)),
                None,
            )
        })?;

    validate_finite_buffer("position", &attrs.positions)?;
    validate_finite_buffer("normal", &attrs.normals)?;
    validate_finite_buffer("tangent", &tangents)?;
    for &kind in &exported {
        let name = channel_to_attr_kind(kind).name();
        match kind {
            CornerChannelKind::Color => {
                validate_finite_buffer(name, attrs.color.as_deref().expect("color"))?;
            }
            _ => {
                validate_finite_buffer(name, attrs.uvs[kind as usize].as_deref().expect("uv"))?;
            }
        }
    }

    let aabb = compute_aabb(&attrs.positions);
    let (interleaved, vertex_stride) = if options.interleaved {
        pack_interleaved_vertices(count, &attrs, &tangents, &exported)?
    } else {
        (Vec::new(), 0)
    };

    let material_slots: Vec<String> = topo
        .slot_order
        .iter()
        .map(|&m| {
            mesh.material_names
                .get(m as usize)
                .cloned()
                .unwrap_or_else(|| "Default".to_string())
        })
        .collect();

    let topology = if options.check_topology {
        Some(welded_topology(mesh, &faces))
    } else {
        None
    };

    let exact_normals = exact_normal.as_ref().map(|_| [attrs.exact_count, count]);
    let normal_domain = if exact_normal.is_some() && domain.is_render() {
        Some(domain.name())
    } else {
        None
    };
    let mut diagnostics = Vec::new();
    if exact_normal.is_some() && attrs.exact_count == 0 && !options.surfaces.is_empty() {
        diagnostics.push(export_surface_normals::off_patch_diagnostic(
            options.surfaces.len(),
            count,
        ));
    }
    if let Some(contract) = &options.surface {
        diagnostics.extend(surface_contract_diagnostics(mesh, contract));
    }

    let sidecar = build_sidecar(
        mesh,
        topo.vertex_corner,
        &topo.triangle_corner,
        topo.triangle_face,
        topo.triangle_edge,
    );
    let channel_names: Vec<&'static str> = exported.iter().map(|k| k.name()).collect();
    let report_json = format_report_json(&ReportJsonInput {
        faces: faces.len(),
        triangles,
        gpu_vertices: count,
        slivers,
        material_slots: &material_slots,
        aabb,
        use_u16,
        vertex_stride,
        channels: &channel_names,
        submeshes: &topo.submeshes,
        topology,
        exact_normals,
        normal_domain,
        diagnostics: &diagnostics,
        sidecar: &sidecar,
    });

    Ok(ExportMeshOutput {
        vertex_count: count as u32,
        positions: attrs.positions,
        normals: attrs.normals,
        tangents,
        uvs: attrs.uvs,
        color: attrs.color,
        indices_u32: topo.indices,
        use_u16,
        interleaved,
        vertex_stride,
        aabb,
        submeshes: topo.submeshes,
        material_slots,
        faces: faces.len(),
        triangles,
        slivers,
        topology,
        exact_normals,
        normal_domain,
        diagnostics,
        sidecar,
        report_json,
    })
}

// ---------------------------------------------------------------------------
// Binary packet serialization (`FMEX` v1)
// ---------------------------------------------------------------------------

struct PacketSection<'a> {
    kind: u32,
    elem_count: u32,
    bytes: Vec<u8>,
    borrowed: Option<&'a [u8]>,
}

impl<'a> PacketSection<'a> {
    fn from_bytes(kind: u32, elem_count: u32, slice: &'a [u8]) -> Self {
        Self {
            kind,
            elem_count,
            bytes: Vec::new(),
            borrowed: Some(slice),
        }
    }

    fn from_f32s(kind: u32, vals: &[f32]) -> Self {
        let mut bytes = Vec::with_capacity(vals.len() * 4);
        for &v in vals {
            bytes.extend_from_slice(&v.to_le_bytes());
        }
        Self {
            kind,
            elem_count: vals.len() as u32,
            bytes,
            borrowed: None,
        }
    }

    fn from_i32s(kind: u32, vals: &[i32]) -> Self {
        let mut bytes = Vec::with_capacity(vals.len() * 4);
        for &v in vals {
            bytes.extend_from_slice(&v.to_le_bytes());
        }
        Self {
            kind,
            elem_count: vals.len() as u32,
            bytes,
            borrowed: None,
        }
    }

    fn from_u32s(kind: u32, vals: &[u32]) -> Self {
        let mut bytes = Vec::with_capacity(vals.len() * 4);
        for &v in vals {
            bytes.extend_from_slice(&v.to_le_bytes());
        }
        Self {
            kind,
            elem_count: vals.len() as u32,
            bytes,
            borrowed: None,
        }
    }

    fn from_u16s_from_u32(kind: u32, vals: &[u32]) -> Self {
        let mut bytes = Vec::with_capacity(vals.len() * 2);
        for &v in vals {
            bytes.extend_from_slice(&(v as u16).to_le_bytes());
        }
        Self {
            kind,
            elem_count: vals.len() as u32,
            bytes,
            borrowed: None,
        }
    }

    #[inline]
    fn payload(&self) -> &[u8] {
        self.borrowed.unwrap_or(&self.bytes)
    }
}

#[inline]
fn align4(len: usize) -> usize {
    (len + 3) & !3
}

/// Encode `ExportMeshOutput` into a single self-describing, 4-byte-aligned `FMEX` v1
/// byte buffer suitable for returning across a single WASM C-ABI boundary (`mk_mesh_export`).
pub fn encode_export_packet(out: &ExportMeshOutput) -> Vec<u8> {
    let mut sections: Vec<PacketSection<'_>> = Vec::with_capacity(24);
    let report_bytes = out.report_json.as_bytes();
    sections.push(PacketSection::from_bytes(
        SEC_REPORT_JSON,
        report_bytes.len() as u32,
        report_bytes,
    ));
    sections.push(PacketSection::from_f32s(SEC_POSITION, &out.positions));
    sections.push(PacketSection::from_f32s(SEC_NORMAL, &out.normals));
    sections.push(PacketSection::from_f32s(SEC_TANGENT, &out.tangents));
    if out.use_u16 {
        sections.push(PacketSection::from_u16s_from_u32(
            SEC_INDICES,
            &out.indices_u32,
        ));
    } else {
        sections.push(PacketSection::from_u32s(SEC_INDICES, &out.indices_u32));
    }
    if !out.interleaved.is_empty() {
        sections.push(PacketSection::from_bytes(
            SEC_INTERLEAVED,
            out.interleaved.len() as u32,
            &out.interleaved,
        ));
    }
    sections.push(PacketSection::from_f32s(SEC_AABB, &out.aabb));
    for (idx, uv_opt) in out.uvs.iter().enumerate() {
        if let Some(uv) = uv_opt {
            sections.push(PacketSection::from_f32s(SEC_UV0 + idx as u32, uv));
        }
    }
    if let Some(col) = &out.color {
        sections.push(PacketSection::from_f32s(SEC_COLOR, col));
    }
    sections.push(PacketSection::from_i32s(
        SEC_VERTEX_CORNER,
        &out.sidecar.vertex_corner,
    ));
    sections.push(PacketSection::from_i32s(
        SEC_TRIANGLE_FACE,
        &out.sidecar.triangle_face,
    ));
    sections.push(PacketSection::from_i32s(
        SEC_TRIANGLE_EDGE,
        &out.sidecar.triangle_edge,
    ));
    sections.push(PacketSection::from_i32s(
        SEC_FACE_MATERIAL,
        &out.sidecar.f_material,
    ));
    sections.push(PacketSection::from_i32s(
        SEC_FACE_LABEL,
        &out.sidecar.f_label,
    ));
    sections.push(PacketSection::from_i32s(SEC_FACE_ROLE, &out.sidecar.f_role));
    sections.push(PacketSection::from_bytes(
        SEC_FACE_FLAGS,
        out.sidecar.f_flags.len() as u32,
        &out.sidecar.f_flags,
    ));
    sections.push(PacketSection::from_u32s(SEC_FACE_TAGS, &out.sidecar.f_tags));
    sections.push(PacketSection::from_bytes(
        SEC_EDGE_FLAGS,
        out.sidecar.e_flags.len() as u32,
        &out.sidecar.e_flags,
    ));
    if let Some(dom) = &out.sidecar.vertex_domain {
        sections.push(PacketSection::from_f32s(SEC_VERTEX_DOMAIN, dom));
    }
    if let Some(cdom) = &out.sidecar.corner_domain {
        sections.push(PacketSection::from_f32s(SEC_CORNER_DOMAIN, cdom));
    }

    let header_bytes = 32usize;
    let dir_bytes = sections.len() * 16;
    let mut cursor = align4(header_bytes + dir_bytes);
    let mut offsets: Vec<u32> = Vec::with_capacity(sections.len());
    for sec in &sections {
        offsets.push(cursor as u32);
        cursor = align4(cursor + sec.payload().len());
    }

    let mut flags = 0u32;
    if out.use_u16 {
        flags |= EXPORT_FLAG_USE_U16;
    }
    if !out.interleaved.is_empty() {
        flags |= EXPORT_FLAG_INTERLEAVED;
    }

    let mut packet = Vec::with_capacity(cursor);
    packet.extend_from_slice(&EXPORT_PACKET_MAGIC.to_le_bytes());
    packet.extend_from_slice(&EXPORT_PACKET_VERSION.to_le_bytes());
    packet.extend_from_slice(&out.vertex_count.to_le_bytes());
    packet.extend_from_slice(&(out.indices_u32.len() as u32).to_le_bytes());
    packet.extend_from_slice(&flags.to_le_bytes());
    packet.extend_from_slice(&(sections.len() as u32).to_le_bytes());
    packet.extend_from_slice(&out.vertex_stride.to_le_bytes());
    packet.extend_from_slice(&0u32.to_le_bytes());

    for (sec, &off) in sections.iter().zip(offsets.iter()) {
        packet.extend_from_slice(&sec.kind.to_le_bytes());
        packet.extend_from_slice(&off.to_le_bytes());
        packet.extend_from_slice(&(sec.payload().len() as u32).to_le_bytes());
        packet.extend_from_slice(&sec.elem_count.to_le_bytes());
    }
    debug_assert_eq!(packet.len(), header_bytes + dir_bytes);

    for (sec, &off) in sections.iter().zip(offsets.iter()) {
        debug_assert_eq!(packet.len(), off as usize);
        packet.extend_from_slice(sec.payload());
        let padded = align4(packet.len());
        packet.resize(padded, 0);
    }
    packet
}

/// Serialize an `ExportError` to JSON (`{"code":...,"message":...,"detail":...,"hint":...}`).
pub fn encode_export_error_json(err: &ExportError) -> String {
    let hint = match &err.hint {
        Some(h) => json_escape(h),
        None => "null".to_string(),
    };
    format!(
        "{{\"code\":{},\"message\":{},\"detail\":{},\"hint\":{}}}",
        json_escape(err.code),
        json_escape(&err.message),
        err.detail_json,
        hint
    )
}

// ---------------------------------------------------------------------------
// JSON formatting & zero-dependency options JSON parser + base64 decoder
// ---------------------------------------------------------------------------

fn json_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\u{08}' => out.push_str("\\b"),
            '\u{0C}' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                use std::fmt::Write as _;
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

fn json_f64(v: f64) -> String {
    if v.is_finite() {
        if v == 0.0 {
            "0".to_string()
        } else {
            format!("{v}")
        }
    } else {
        "null".to_string()
    }
}

fn json_f32(v: f32) -> String {
    if v.is_finite() {
        if v == 0.0 {
            "0".to_string()
        } else {
            format!("{v}")
        }
    } else {
        "null".to_string()
    }
}

fn fmt_vec3_json(v: Vec3) -> String {
    format!("[{},{},{}]", json_f64(v[0]), json_f64(v[1]), json_f64(v[2]))
}

fn fmt_string_array(items: &[String]) -> String {
    let mut out = String::from("[");
    for (i, item) in items.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        out.push_str(&json_escape(item));
    }
    out.push(']');
    out
}

fn fmt_str_array(items: &[&str]) -> String {
    let mut out = String::from("[");
    for (i, &item) in items.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        out.push_str(&json_escape(item));
    }
    out.push(']');
    out
}

struct ReportJsonInput<'a> {
    faces: usize,
    triangles: usize,
    gpu_vertices: usize,
    slivers: usize,
    material_slots: &'a [String],
    aabb: [f32; 6],
    use_u16: bool,
    vertex_stride: u32,
    channels: &'a [&'static str],
    submeshes: &'a [ExportSubmesh],
    topology: Option<ExportTopology>,
    exact_normals: Option<[usize; 2]>,
    normal_domain: Option<&'static str>,
    diagnostics: &'a [ExportDiagnostic],
    sidecar: &'a ExportSidecar,
}

fn format_report_json(inp: &ReportJsonInput<'_>) -> String {
    let mut submeshes_json = String::from("[");
    for (i, sm) in inp.submeshes.iter().enumerate() {
        if i > 0 {
            submeshes_json.push(',');
        }
        use std::fmt::Write as _;
        let _ = write!(
            submeshes_json,
            "{{\"indexOffset\":{},\"indexCount\":{},\"materialSlot\":{}}}",
            sm.index_offset, sm.index_count, sm.material_slot
        );
    }
    submeshes_json.push(']');

    let topology_part = match inp.topology {
        Some(t) => format!(
            ",\"topology\":{{\"freeEdges\":{},\"nonManifoldEdges\":{},\"components\":{}}}",
            t.free_edges, t.non_manifold_edges, t.components
        ),
        None => String::new(),
    };
    let exact_normals_part = match inp.exact_normals {
        Some([hit, total]) => format!(",\"exactNormals\":[{hit},{total}]"),
        None => String::new(),
    };
    let normal_domain_part = match inp.normal_domain {
        Some(dom) => format!(",\"normalDomain\":{}", json_escape(dom)),
        None => String::new(),
    };
    let diagnostics_json = export_surface_normals::format_diagnostics_json(inp.diagnostics);

    format!(
        "{{\"faces\":{},\"triangles\":{},\"gpuVertices\":{},\"slivers\":{},\"materialSlots\":{},\"aabb\":[{},{},{},{},{},{}],\"useU16\":{},\"vertexStride\":{},\"channels\":{},\"submeshes\":{}{}{}{},\"sidecar\":{{\"tagWords\":{},\"tagNames\":{},\"labelNames\":{},\"roleNames\":{},\"materialNames\":{}}},\"diagnostics\":{}}}",
        inp.faces,
        inp.triangles,
        inp.gpu_vertices,
        inp.slivers,
        fmt_string_array(inp.material_slots),
        json_f32(inp.aabb[0]),
        json_f32(inp.aabb[1]),
        json_f32(inp.aabb[2]),
        json_f32(inp.aabb[3]),
        json_f32(inp.aabb[4]),
        json_f32(inp.aabb[5]),
        inp.use_u16,
        inp.vertex_stride,
        fmt_str_array(inp.channels),
        submeshes_json,
        topology_part,
        exact_normals_part,
        normal_domain_part,
        inp.sidecar.tag_words,
        fmt_string_array(&inp.sidecar.tag_names),
        fmt_string_array(&inp.sidecar.label_names),
        fmt_string_array(&inp.sidecar.role_names),
        fmt_string_array(&inp.sidecar.material_names),
        diagnostics_json,
    )
}

// ---------------------------------------------------------------------------
// Minimal zero-dependency JSON parser for ExportMeshOptions
// ---------------------------------------------------------------------------

struct JsonCursor<'a> {
    s: &'a [u8],
    i: usize,
}

impl<'a> JsonCursor<'a> {
    fn new(text: &'a str) -> Self {
        Self {
            s: text.as_bytes(),
            i: 0,
        }
    }

    fn skip_ws(&mut self) {
        while self.i < self.s.len() && matches!(self.s[self.i], b' ' | b'\t' | b'\r' | b'\n') {
            self.i += 1;
        }
    }

    fn peek(&mut self) -> Option<u8> {
        self.skip_ws();
        self.s.get(self.i).copied()
    }

    fn eat(&mut self, expected: u8) -> bool {
        self.skip_ws();
        if self.s.get(self.i) == Some(&expected) {
            self.i += 1;
            true
        } else {
            false
        }
    }

    fn parse_string(&mut self) -> Option<String> {
        if !self.eat(b'"') {
            return None;
        }
        let mut out = String::new();
        while self.i < self.s.len() {
            let b = self.s[self.i];
            self.i += 1;
            if b == b'"' {
                return Some(out);
            }
            if b == b'\\' {
                let esc = *self.s.get(self.i)?;
                self.i += 1;
                match esc {
                    b'"' => out.push('"'),
                    b'\\' => out.push('\\'),
                    b'/' => out.push('/'),
                    b'b' => out.push('\u{0008}'),
                    b'f' => out.push('\u{000C}'),
                    b'n' => out.push('\n'),
                    b'r' => out.push('\r'),
                    b't' => out.push('\t'),
                    b'u' => {
                        let hex = std::str::from_utf8(self.s.get(self.i..self.i + 4)?).ok()?;
                        let code = u16::from_str_radix(hex, 16).ok()?;
                        self.i += 4;
                        out.push(char::from_u32(u32::from(code))?);
                    }
                    _ => return None,
                }
            } else {
                let start = self.i - 1;
                let rest = std::str::from_utf8(&self.s[start..]).ok()?;
                let ch = rest.chars().next()?;
                out.push(ch);
                self.i = start + ch.len_utf8();
            }
        }
        None
    }

    fn parse_bool(&mut self) -> Option<bool> {
        self.skip_ws();
        if self.s[self.i..].starts_with(b"true") {
            self.i += 4;
            Some(true)
        } else if self.s[self.i..].starts_with(b"false") {
            self.i += 5;
            Some(false)
        } else {
            None
        }
    }

    fn eat_null(&mut self) -> bool {
        self.skip_ws();
        if self.s[self.i..].starts_with(b"null") {
            self.i += 4;
            true
        } else {
            false
        }
    }

    fn parse_f64(&mut self) -> Option<f64> {
        self.skip_ws();
        let start = self.i;
        if self.s.get(self.i) == Some(&b'-') {
            self.i += 1;
        }
        while self.i < self.s.len()
            && matches!(
                self.s[self.i],
                b'0'..=b'9' | b'.' | b'e' | b'E' | b'+' | b'-'
            )
        {
            self.i += 1;
        }
        if self.i == start {
            return None;
        }
        std::str::from_utf8(&self.s[start..self.i])
            .ok()?
            .parse()
            .ok()
    }

    fn parse_number_or_null_as_nan(&mut self) -> Option<f64> {
        if self.eat_null() {
            return Some(f64::NAN);
        }
        self.parse_f64()
    }

    fn skip_value(&mut self) -> Option<()> {
        match self.peek()? {
            b'"' => {
                self.parse_string()?;
                Some(())
            }
            b'{' => {
                self.i += 1;
                if self.eat(b'}') {
                    return Some(());
                }
                loop {
                    self.parse_string()?;
                    if !self.eat(b':') {
                        return None;
                    }
                    self.skip_value()?;
                    if self.eat(b',') {
                        continue;
                    }
                    if self.eat(b'}') {
                        return Some(());
                    }
                    return None;
                }
            }
            b'[' => {
                self.i += 1;
                if self.eat(b']') {
                    return Some(());
                }
                loop {
                    self.skip_value()?;
                    if self.eat(b',') {
                        continue;
                    }
                    if self.eat(b']') {
                        return Some(());
                    }
                    return None;
                }
            }
            b't' | b'f' => {
                self.parse_bool()?;
                Some(())
            }
            b'n' => {
                if self.eat_null() {
                    Some(())
                } else {
                    None
                }
            }
            _ => {
                self.parse_f64()?;
                Some(())
            }
        }
    }
}

fn decode_base64(input: &str) -> Option<Vec<u8>> {
    let mut vals = Vec::with_capacity(input.len());
    for b in input.bytes() {
        match b {
            b'A'..=b'Z' => vals.push(b - b'A'),
            b'a'..=b'z' => vals.push(b - b'a' + 26),
            b'0'..=b'9' => vals.push(b - b'0' + 52),
            b'+' => vals.push(62),
            b'/' => vals.push(63),
            b'=' | b' ' | b'\n' | b'\r' | b'\t' => {}
            _ => return None,
        }
    }
    let mut out = Vec::with_capacity((vals.len() * 3) / 4);
    let mut i = 0usize;
    while i + 4 <= vals.len() {
        let n = ((vals[i] as u32) << 18)
            | ((vals[i + 1] as u32) << 12)
            | ((vals[i + 2] as u32) << 6)
            | (vals[i + 3] as u32);
        out.push((n >> 16) as u8);
        out.push((n >> 8) as u8);
        out.push(n as u8);
        i += 4;
    }
    let rem = vals.len() - i;
    if rem == 2 {
        let n = ((vals[i] as u32) << 18) | ((vals[i + 1] as u32) << 12);
        out.push((n >> 16) as u8);
    } else if rem == 3 {
        let n =
            ((vals[i] as u32) << 18) | ((vals[i + 1] as u32) << 12) | ((vals[i + 2] as u32) << 6);
        out.push((n >> 16) as u8);
        out.push((n >> 8) as u8);
    } else if rem == 1 {
        return None;
    }
    Some(out)
}

fn parse_face_weight_map(cur: &mut JsonCursor<'_>) -> Result<BTreeMap<String, f64>, ExportError> {
    let bad = || {
        ExportError::new(
            "model-invalid-argument",
            "faceWeight must be a JSON object mapping tags to numbers",
            "{}",
            None,
        )
    };
    if !cur.eat(b'{') {
        return Err(bad());
    }
    let mut map = BTreeMap::new();
    if cur.eat(b'}') {
        return Ok(map);
    }
    loop {
        let key = cur.parse_string().ok_or_else(bad)?;
        if !cur.eat(b':') {
            return Err(bad());
        }
        let val = cur.parse_number_or_null_as_nan().ok_or_else(bad)?;
        map.insert(key, val);
        if cur.eat(b',') {
            continue;
        }
        if cur.eat(b'}') {
            return Ok(map);
        }
        return Err(bad());
    }
}

fn parse_normal_mode_json(
    cur: &mut JsonCursor<'_>,
    transfer_from: Option<&[u8]>,
) -> Result<NormalMode, ExportError> {
    let bad = || {
        ExportError::new(
            "model-invalid-argument",
            "normals must be a valid NormalMode JSON object",
            "{}",
            None,
        )
    };
    if !cur.eat(b'{') {
        return Err(bad());
    }
    let mut mode_str: Option<String> = None;
    let mut split: Option<NormalSplit> = None;
    let mut angle: Option<f64> = None;
    let mut bevel_borrow: Option<f64> = None;
    let mut face_weight: BTreeMap<String, f64> = BTreeMap::new();
    let mut from_b64: Option<String> = None;
    let mut source_normals: Option<Box<NormalMode>> = None;

    if !cur.eat(b'}') {
        loop {
            let key = cur.parse_string().ok_or_else(bad)?;
            if !cur.eat(b':') {
                return Err(bad());
            }
            match key.as_str() {
                "mode" => mode_str = Some(cur.parse_string().ok_or_else(bad)?),
                "split" => {
                    if !cur.eat_null() {
                        let s = cur.parse_string().ok_or_else(bad)?;
                        split = Some(if s == "seams" {
                            NormalSplit::Seams
                        } else {
                            NormalSplit::Invalid(s)
                        });
                    }
                }
                "angle" => angle = Some(cur.parse_number_or_null_as_nan().ok_or_else(bad)?),
                "bevelBorrow" => {
                    bevel_borrow = Some(cur.parse_number_or_null_as_nan().ok_or_else(bad)?)
                }
                "faceWeight" => {
                    if !cur.eat_null() {
                        face_weight = parse_face_weight_map(cur)?;
                    }
                }
                "from" => {
                    if !cur.eat_null() {
                        from_b64 = Some(cur.parse_string().ok_or_else(bad)?);
                    }
                }
                "sourceNormals" => {
                    if !cur.eat_null() {
                        source_normals = Some(Box::new(parse_normal_mode_json(cur, None)?));
                    }
                }
                _ => {
                    cur.skip_value().ok_or_else(bad)?;
                }
            }
            if cur.eat(b',') {
                continue;
            }
            if cur.eat(b'}') {
                break;
            }
            return Err(bad());
        }
    }

    let mode = mode_str.as_deref().unwrap_or("smooth");
    let shading = match mode {
        "smooth" => NormalShading::Smooth,
        "flat" => NormalShading::Flat,
        "weighted" => NormalShading::Weighted {
            bevel_borrow,
            face_weight,
        },
        "autoSmooth" => NormalShading::AutoSmooth {
            angle: angle.unwrap_or(f64::NAN),
        },
        "surface" => NormalShading::Surface,
        "transfer" => {
            let from = if let Some(raw) = transfer_from {
                raw.to_vec()
            } else if let Some(b64) = from_b64 {
                decode_base64(&b64).ok_or_else(|| {
                    ExportError::new(
                        "model-precondition",
                        "a valid FXEM v1 snapshot (invalid base64)",
                        "{}",
                        None,
                    )
                })?
            } else {
                Vec::new()
            };
            NormalShading::Transfer {
                from,
                source_normals,
            }
        }
        other => {
            return Err(ExportError::new(
                "model-invalid-argument",
                "normals.mode is a supported NormalMode",
                format!("{{\"mode\":{}}}", json_escape(other)),
                None,
            ));
        }
    };

    Ok(NormalMode { shading, split })
}

/// Parse an `ExportMeshOptions` JSON payload matching TypeScript `ExportOptions`.
///
/// When `transfer_from` is `Some(bytes)`, those raw FXEM bytes override any JSON `"from"`
/// base64 string for `normals.mode == "transfer"`.
pub fn parse_export_options_json(
    json: &str,
    transfer_from: Option<&[u8]>,
) -> Result<ExportMeshOptions, ExportError> {
    let trimmed = json.trim();
    if trimmed.is_empty() {
        return Ok(ExportMeshOptions::default());
    }
    let bad = || {
        ExportError::new(
            "model-invalid-argument",
            "export options must be a valid JSON object",
            "{}",
            None,
        )
    };
    let mut cur = JsonCursor::new(trimmed);
    if !cur.eat(b'{') {
        return Err(bad());
    }
    let mut opts = ExportMeshOptions::default();
    if cur.eat(b'}') {
        return Ok(opts);
    }
    loop {
        let key = cur.parse_string().ok_or_else(bad)?;
        if !cur.eat(b':') {
            return Err(bad());
        }
        match key.as_str() {
            "normals" => {
                if !cur.eat_null() {
                    opts.normals = parse_normal_mode_json(&mut cur, transfer_from)?;
                }
            }
            "checkTopology" => opts.check_topology = cur.parse_bool().ok_or_else(bad)?,
            "compact" => opts.compact = cur.parse_bool().ok_or_else(bad)?,
            "interleaved" => opts.interleaved = cur.parse_bool().ok_or_else(bad)?,
            "surface" => {
                if !cur.eat_null() {
                    opts.surface = Some(export_surface_normals::parse_surface_contract_json(
                        &mut cur,
                    )?);
                }
            }
            "surfaces" => {
                if !cur.eat_null() {
                    opts.surfaces = export_surface_normals::parse_recorded_patches_json(&mut cur)?;
                }
            }
            "domain" => {
                if !cur.eat_null() {
                    let dom = cur.parse_string().ok_or_else(bad)?;
                    opts.domain = Some(
                        export_surface_normals::parse_corner_channel_name(&dom).ok_or_else(
                            || {
                                ExportError::new(
                                    "model-invalid-argument",
                                    "domain is a supported corner channel",
                                    format!("{{\"domain\":{}}}", json_escape(&dom)),
                                    None,
                                )
                            },
                        )?,
                    );
                }
            }
            _ => {
                cur.skip_value().ok_or_else(bad)?;
            }
        }
        if cur.eat(b',') {
            continue;
        }
        if cur.eat(b'}') {
            break;
        }
        return Err(bad());
    }
    Ok(opts)
}

// ---------------------------------------------------------------------------
// Unit tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mesh::{EDGE_SEAM, EDGE_SHARP, FACE_ROLE_SHIFT};
    use crate::ops::bevel::{bevel_edges, BevelParams};
    use crate::ops::primitives::{
        append_box, append_plane, append_sphere, mark_edge_flags, set_material_faces, tag_faces,
        translate_faces, Attribution,
    };
    use crate::ops::wave2::delete_faces;
    use crate::selector::{eval_node, SelectorNode};
    use crate::uv::{project_uv, ProjectionMode};

    fn make_box_with_uv(size: [f64; 3], center: [f64; 3]) -> EditMesh {
        let mut m = EditMesh::new();
        append_box(&mut m, size, [1, 1, 1], center, Attribution::default()).unwrap();
        let faces = m.faces();
        project_uv(
            &mut m,
            &faces,
            ProjectionMode::Box,
            1,
            1.0,
            CornerChannelKind::Uv0,
        )
        .unwrap();
        m
    }

    fn deg_between(a: [f32; 3], b: [f64; 3]) -> f64 {
        let d = (a[0] as f64) * b[0] + (a[1] as f64) * b[1] + (a[2] as f64) * b[2];
        let la = ((a[0] as f64).powi(2) + (a[1] as f64).powi(2) + (a[2] as f64).powi(2)).sqrt();
        let lb = (b[0].powi(2) + b[1].powi(2) + b[2].powi(2)).sqrt();
        (d / (la * lb)).clamp(-1.0, 1.0).acos().to_degrees()
    }

    /// Minimal FXEM v1 encoder over a compacted `EditMesh` for testing `mode: "transfer"`.
    fn encode_fxem_for_test(mesh: &EditMesh) -> Vec<u8> {
        let c = compact_edit_mesh(mesh).mesh;
        let v = c.vertex_high_water as usize;
        let h = c.half_high_water as usize;
        let f = c.face_high_water as usize;
        let strings = format!(
            "{{\"tags\":{},\"labels\":{},\"roles\":{},\"materials\":{},\"tagWords\":{}}}",
            fmt_string_array(&c.tag_names),
            fmt_string_array(&c.label_names),
            fmt_string_array(&c.role_names),
            fmt_string_array(&c.material_names),
            c.tag_words
        );

        let mut secs: Vec<(u32, u32, u32, Vec<u8>)> = Vec::new();
        let push_f64 = |secs: &mut Vec<_>, kind: u32, data: &[f64]| {
            let mut b = Vec::with_capacity(data.len() * 8);
            for &x in data {
                b.extend_from_slice(&x.to_le_bytes());
            }
            secs.push((kind, 8, data.len() as u32, b));
        };
        let push_i32 = |secs: &mut Vec<_>, kind: u32, data: &[i32]| {
            let mut b = Vec::with_capacity(data.len() * 4);
            for &x in data {
                b.extend_from_slice(&x.to_le_bytes());
            }
            secs.push((kind, 4, data.len() as u32, b));
        };
        let push_u32 = |secs: &mut Vec<_>, kind: u32, data: &[u32]| {
            let mut b = Vec::with_capacity(data.len() * 4);
            for &x in data {
                b.extend_from_slice(&x.to_le_bytes());
            }
            secs.push((kind, 4, data.len() as u32, b));
        };
        let push_u8 = |secs: &mut Vec<_>, kind: u32, data: &[u8]| {
            secs.push((kind, 1, data.len() as u32, data.to_vec()));
        };

        push_f64(&mut secs, 1, &c.pos[..v * 3]);
        push_i32(&mut secs, 2, &c.h_vert[..h]);
        push_i32(&mut secs, 3, &c.h_next[..h]);
        push_i32(&mut secs, 4, &c.h_face[..h]);
        push_u8(&mut secs, 5, &c.e_flags[..h / 2]);
        push_i32(&mut secs, 6, &c.f_half[..f]);
        push_i32(&mut secs, 7, &c.f_len[..f]);
        push_i32(&mut secs, 8, &c.f_material[..f]);
        push_i32(&mut secs, 9, &c.f_label[..f]);
        push_i32(&mut secs, 10, &c.f_role[..f]);
        push_u8(&mut secs, 11, &c.f_flags[..f]);
        push_u32(&mut secs, 12, &c.f_tags[..f * c.tag_words]);
        push_u8(&mut secs, 13, strings.as_bytes());
        for (idx, kind) in CornerChannelKind::ALL.iter().copied().enumerate() {
            if let Some(ch) = &c.channels[kind as usize] {
                let mut vb = Vec::with_capacity(h * ch.dim * 4);
                for &val in &ch.values[..h * ch.dim] {
                    vb.extend_from_slice(&val.to_le_bytes());
                }
                secs.push((100 + idx as u32, 4, (h * ch.dim) as u32, vb));
                push_u8(&mut secs, 200 + idx as u32, &ch.set[..h]);
            }
        }

        let header_len = 64usize;
        let table_len = secs.len() * 24;
        let mut cursor = (header_len + table_len + 7) & !7;
        let mut starts = Vec::with_capacity(secs.len());
        for s in &secs {
            starts.push(cursor as u32);
            cursor = (cursor + s.3.len() + 7) & !7;
        }
        let mut buf = vec![0u8; header_len];
        buf[0..4].copy_from_slice(&0x4d45_5846u32.to_le_bytes());
        buf[4..6].copy_from_slice(&1u16.to_le_bytes());
        buf[8..12].copy_from_slice(&(v as u32).to_le_bytes());
        buf[12..16].copy_from_slice(&(h as u32).to_le_bytes());
        buf[16..20].copy_from_slice(&(f as u32).to_le_bytes());
        buf[20..24].copy_from_slice(&(secs.len() as u32).to_le_bytes());
        for (s, &st) in secs.iter().zip(starts.iter()) {
            buf.extend_from_slice(&s.0.to_le_bytes());
            buf.extend_from_slice(&s.1.to_le_bytes());
            buf.extend_from_slice(&s.2.to_le_bytes());
            buf.extend_from_slice(&st.to_le_bytes());
            buf.extend_from_slice(&(s.3.len() as u32).to_le_bytes());
            buf.extend_from_slice(&0u32.to_le_bytes());
        }
        for (s, &st) in secs.iter().zip(starts.iter()) {
            buf.resize(st as usize, 0);
            buf.extend_from_slice(&s.3);
        }
        buf
    }

    #[test]
    fn compact_is_history_independent_and_preserves_attributes_and_maps() {
        let mut m = make_box_with_uv([1.0, 1.0, 1.0], [0.0, 0.0, 0.0]);
        let top = eval_node(
            &m,
            &SelectorNode::Facing {
                axis: 2,
                degrees: 5.0,
            },
        )
        .unwrap();
        let bottom = eval_node(
            &m,
            &SelectorNode::Facing {
                axis: 3,
                degrees: 5.0,
            },
        )
        .unwrap();
        tag_faces(&mut m, &top, "zeta").unwrap();
        tag_faces(&mut m, &bottom, "alpha").unwrap();
        set_material_faces(&mut m, &top, "lid").unwrap();
        m.f_flags[top[0] as usize] |= 1 << FACE_ROLE_SHIFT;
        let top_edges: Vec<i32> = m.face_halves(top[0]).into_iter().map(|h| h >> 1).collect();
        mark_edge_flags(&mut m, &top_edges, EDGE_SHARP | EDGE_SEAM, true);

        // Add and remove an extra box to introduce free slots and unused names/tags.
        let extra = append_box(
            &mut m,
            [0.5, 0.5, 0.5],
            [1, 1, 1],
            [5.0, 0.0, 0.0],
            Attribution::default(),
        )
        .unwrap();
        tag_faces(&mut m, &extra, "unused_tag").unwrap();
        set_material_faces(&mut m, &extra, "unused_mat").unwrap();
        delete_faces(&mut m, &extra).unwrap();

        let compacted = compact_edit_mesh(&m);
        assert_eq!(compacted.mesh.face_count(), 6);
        assert_eq!(compacted.mesh.vertex_count(), 8);
        assert_eq!(compacted.mesh.tag_names, vec!["alpha", "zeta"]);
        assert_eq!(compacted.mesh.material_names, vec!["Default", "lid"]);
        assert_eq!(compacted.face_map.len(), 6);

        // Every compacted face maps back to its original live face and preserves tags/flags/UVs.
        for g in 0..6 {
            let orig = compacted.face_map[g] as i32;
            assert!(m.is_face_alive(orig));
            assert_eq!(compacted.mesh.f_flags[g], m.f_flags[orig as usize]);
            for h in compacted.mesh.face_halves(g as i32) {
                let orig_h = compacted.corner_map[h as usize] as i32;
                assert_eq!(
                    compacted.mesh.corner(CornerChannelKind::Uv0, h),
                    m.corner(CornerChannelKind::Uv0, orig_h)
                );
            }
        }
        // Sharp/seam flags survived compaction.
        let sharp_count = compacted
            .mesh
            .edges()
            .into_iter()
            .filter(|&e| (compacted.mesh.e_flags[e as usize] & EDGE_SHARP) != 0)
            .count();
        assert_eq!(sharp_count, 4);
    }

    #[test]
    fn export_modes_smooth_flat_autosmooth_weighted_bevel_borrow_and_seams() {
        let mut m = EditMesh::new();
        append_box(
            &mut m,
            [1.0, 1.0, 1.0],
            [1, 1, 1],
            [0.0, 0.0, 0.0],
            Attribution::default(),
        )
        .unwrap();
        let all_edges = m.edges();
        bevel_edges(
            &mut m,
            &all_edges,
            &BevelParams {
                width: 0.01,
                segments: 1,
                material: None,
                attribution: Attribution::default(),
                tolerance: 1e-6,
            },
        )
        .unwrap();
        let faces = m.faces();
        project_uv(
            &mut m,
            &faces,
            ProjectionMode::Box,
            1,
            1.0,
            CornerChannelKind::Uv0,
        )
        .unwrap();
        let top = eval_node(
            &m,
            &SelectorNode::Facing {
                axis: 2,
                degrees: 1.0,
            },
        )
        .unwrap();
        tag_faces(&mut m, &top, "top").unwrap();

        let large_face_error = |normals: NormalMode| -> f64 {
            let out = export_mesh(
                &m,
                &ExportMeshOptions {
                    normals,
                    compact: true,
                    interleaved: true,
                    check_topology: true,
                    ..Default::default()
                },
            )
            .unwrap();
            let mut worst = 0.0f64;
            for i in 0..(out.vertex_count as usize) {
                let p = [
                    out.positions[i * 3],
                    out.positions[i * 3 + 1],
                    out.positions[i * 3 + 2],
                ];
                let n = [
                    out.normals[i * 3],
                    out.normals[i * 3 + 1],
                    out.normals[i * 3 + 2],
                ];
                for c in 0..3 {
                    if (p[c].abs() - 0.5).abs() > 1e-6 {
                        continue;
                    }
                    let mut face = [0.0f64; 3];
                    face[c] = if p[c] >= 0.0 { 1.0 } else { -1.0 };
                    let err = deg_between(n, face);
                    if err < 30.0 {
                        worst = worst.max(err);
                    }
                }
            }
            worst
        };

        let borrowed = large_face_error(NormalMode {
            shading: NormalShading::Weighted {
                bevel_borrow: Some(60.0),
                face_weight: BTreeMap::new(),
            },
            split: None,
        });
        let plain_weighted = large_face_error(NormalMode {
            shading: NormalShading::Weighted {
                bevel_borrow: None,
                face_weight: BTreeMap::new(),
            },
            split: None,
        });
        let smooth = large_face_error(NormalMode::default());
        assert!(borrowed <= 0.5, "bevelBorrow error {borrowed}");
        assert!(
            plain_weighted > 0.5,
            "plain weighted error {plain_weighted}"
        );
        assert!(smooth > 10.0, "smooth error {smooth}");

        // `faceWeight` scales tagged faces and changes exported normals.
        let mut fw = BTreeMap::new();
        fw.insert("top".to_string(), 1000.0);
        let heavy_out = export_mesh(
            &m,
            &ExportMeshOptions {
                normals: NormalMode {
                    shading: NormalShading::Weighted {
                        bevel_borrow: None,
                        face_weight: fw,
                    },
                    split: None,
                },
                ..Default::default()
            },
        )
        .unwrap();
        let plain_out = export_mesh(
            &m,
            &ExportMeshOptions {
                normals: NormalMode {
                    shading: NormalShading::Weighted {
                        bevel_borrow: None,
                        face_weight: BTreeMap::new(),
                    },
                    split: None,
                },
                ..Default::default()
            },
        )
        .unwrap();
        assert_ne!(heavy_out.normals, plain_out.normals);

        // Flat vs autoSmooth vs split: 'seams' on a cube.
        let cube = make_box_with_uv([1.0, 1.0, 1.0], [0.0, 0.0, 0.0]);
        let flat_out = export_mesh(
            &cube,
            &ExportMeshOptions {
                normals: NormalMode {
                    shading: NormalShading::Flat,
                    split: None,
                },
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(flat_out.vertex_count, 24);
        assert_eq!(flat_out.triangles, 12);

        let auto_hard = export_mesh(
            &cube,
            &ExportMeshOptions {
                normals: NormalMode {
                    shading: NormalShading::AutoSmooth { angle: 60.0 },
                    split: None,
                },
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(auto_hard.vertex_count, 24);

        // With continuous UV across a 90-degree bent pair of quads, `split: 'seams'` keeps it smooth.
        let mut hinge = EditMesh::new();
        let v0 = hinge.add_vertex(0.0, 0.0, 0.0).unwrap();
        let v1 = hinge.add_vertex(1.0, 0.0, 0.0).unwrap();
        let v2 = hinge.add_vertex(1.0, 1.0, 0.0).unwrap();
        let v3 = hinge.add_vertex(0.0, 1.0, 0.0).unwrap();
        let v4 = hinge.add_vertex(2.0, 0.0, 1.0).unwrap();
        let v5 = hinge.add_vertex(2.0, 1.0, 1.0).unwrap();
        let f0 = hinge.add_face(&[v0, v1, v2, v3], 0).unwrap();
        let f1 = hinge.add_face(&[v1, v4, v5, v2], 0).unwrap();
        let uv_map = [
            (v0, [0.0f32, 0.0]),
            (v1, [0.5, 0.0]),
            (v2, [0.5, 1.0]),
            (v3, [0.0, 1.0]),
            (v4, [1.0, 0.0]),
            (v5, [1.0, 1.0]),
        ];
        for f in [f0, f1] {
            for h in hinge.face_halves(f) {
                let v = hinge.h_vert[h as usize];
                let uv = uv_map.iter().find(|&&(id, _)| id == v).unwrap().1;
                hinge.set_corner(CornerChannelKind::Uv0, h, &uv);
            }
        }
        let hard_hinge = export_mesh(
            &hinge,
            &ExportMeshOptions {
                normals: NormalMode {
                    shading: NormalShading::AutoSmooth { angle: 30.0 },
                    split: None,
                },
                ..Default::default()
            },
        )
        .unwrap();
        let seam_hinge = export_mesh(
            &hinge,
            &ExportMeshOptions {
                normals: NormalMode {
                    shading: NormalShading::AutoSmooth { angle: 30.0 },
                    split: Some(NormalSplit::Seams),
                },
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(hard_hinge.vertex_count, 8);
        assert_eq!(seam_hinge.vertex_count, 6);
    }

    #[test]
    fn normal_transfer_reproduces_dome_normals_within_one_degree() {
        let r = 2.0;
        let mut dome = EditMesh::new();
        append_sphere(
            &mut dome,
            r,
            64,
            32,
            [0.0, 0.0, -r + 0.1],
            Attribution::default(),
        )
        .unwrap();
        let df = dome.faces();
        project_uv(
            &mut dome,
            &df,
            ProjectionMode::Box,
            1,
            1.0,
            CornerChannelKind::Uv0,
        )
        .unwrap();
        let fxem = encode_fxem_for_test(&dome);

        let mut grid = EditMesh::new();
        append_plane(
            &mut grid,
            1.0,
            1.0,
            8,
            8,
            [0.0, 0.0, 0.0],
            Attribution::default(),
        )
        .unwrap();
        let gf = grid.faces();
        // Plane lies in XZ by default; rotate/check or use dome above +Y. Wait: let's check plane orientation.
        let fn0 = crate::mesh::geom::face_normal(&grid, gf[0]);
        let mut dome2 = EditMesh::new();
        let center = [
            fn0[0] * (-r + 0.1),
            fn0[1] * (-r + 0.1),
            fn0[2] * (-r + 0.1),
        ];
        append_sphere(&mut dome2, r, 64, 32, center, Attribution::default()).unwrap();
        let df2 = dome2.faces();
        project_uv(
            &mut dome2,
            &df2,
            ProjectionMode::Box,
            1,
            1.0,
            CornerChannelKind::Uv0,
        )
        .unwrap();
        let fxem2 = encode_fxem_for_test(&dome2);
        let _ = fxem;

        translate_faces(
            &mut grid,
            &gf,
            [fn0[0] * 0.05, fn0[1] * 0.05, fn0[2] * 0.05],
        )
        .unwrap();
        project_uv(
            &mut grid,
            &gf,
            ProjectionMode::Box,
            1,
            1.0,
            CornerChannelKind::Uv0,
        )
        .unwrap();

        let transferred = export_mesh(
            &grid,
            &ExportMeshOptions {
                normals: NormalMode {
                    shading: NormalShading::Transfer {
                        from: fxem2,
                        source_normals: None,
                    },
                    split: None,
                },
                ..Default::default()
            },
        )
        .unwrap();

        let mut max_err = 0.0f64;
        for i in 0..(transferred.vertex_count as usize) {
            let p = [
                transferred.positions[i * 3] as f64 - center[0],
                transferred.positions[i * 3 + 1] as f64 - center[1],
                transferred.positions[i * 3 + 2] as f64 - center[2],
            ];
            let n = [
                transferred.normals[i * 3],
                transferred.normals[i * 3 + 1],
                transferred.normals[i * 3 + 2],
            ];
            max_err = max_err.max(deg_between(n, p));
        }
        assert!(
            max_err < 1.0,
            "expected transfer error < 1 deg, got {max_err}"
        );
    }

    #[test]
    fn mirrored_uv_handedness_splits_welded_seam_vertices() {
        let mut m = EditMesh::new();
        let v0 = m.add_vertex(0.0, 0.0, 0.0).unwrap();
        let v1 = m.add_vertex(1.0, 0.0, 0.0).unwrap();
        let v2 = m.add_vertex(1.0, 1.0, 0.0).unwrap();
        let v3 = m.add_vertex(0.0, 1.0, 0.0).unwrap();
        let v4 = m.add_vertex(-1.0, 0.0, 0.0).unwrap();
        let v5 = m.add_vertex(-1.0, 1.0, 0.0).unwrap();
        let f_pos = m.add_face(&[v0, v1, v2, v3], 0).unwrap();
        let f_neg = m.add_face(&[v4, v0, v3, v5], 0).unwrap();

        // Both faces share UV coords on the central seam (v0, v3), but f_neg has mirrored UV handedness.
        let pos_uvs = [
            (v0, [0.0f32, 0.0]),
            (v1, [1.0, 0.0]),
            (v2, [1.0, 1.0]),
            (v3, [0.0, 1.0]),
        ];
        let neg_uvs = [
            (v4, [1.0f32, 0.0]),
            (v0, [0.0, 0.0]),
            (v3, [0.0, 1.0]),
            (v5, [1.0, 1.0]),
        ];
        for h in m.face_halves(f_pos) {
            let v = m.h_vert[h as usize];
            m.set_corner(
                CornerChannelKind::Uv0,
                h,
                &pos_uvs.iter().find(|&&(id, _)| id == v).unwrap().1,
            );
        }
        for h in m.face_halves(f_neg) {
            let v = m.h_vert[h as usize];
            m.set_corner(
                CornerChannelKind::Uv0,
                h,
                &neg_uvs.iter().find(|&&(id, _)| id == v).unwrap().1,
            );
        }

        let out = export_mesh(&m, &ExportMeshOptions::default()).unwrap();
        // v0 and v3 must split by UV handedness => 6 + 2 = 8 render vertices.
        assert_eq!(out.vertex_count, 8);
        // No triangle mixes +1 and -1 tangent handedness.
        for tri in out.indices_u32.chunks_exact(3) {
            let w0 = out.tangents[tri[0] as usize * 4 + 3];
            let w1 = out.tangents[tri[1] as usize * 4 + 3];
            let w2 = out.tangents[tri[2] as usize * 4 + 3];
            assert_eq!(w0, w1);
            assert_eq!(w1, w2);
        }
    }

    #[test]
    fn welded_topology_matches_closed_open_nonmanifold_and_disjoint_cases() {
        let closed = make_box_with_uv([1.0, 1.0, 1.0], [0.0, 0.0, 0.0]);
        let out_closed = export_mesh(
            &closed,
            &ExportMeshOptions {
                check_topology: true,
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(
            out_closed.topology,
            Some(ExportTopology {
                free_edges: 0,
                non_manifold_edges: 0,
                components: 1,
            })
        );

        let mut open = make_box_with_uv([1.0, 1.0, 1.0], [0.0, 0.0, 0.0]);
        let top = eval_node(
            &open,
            &SelectorNode::Facing {
                axis: 2,
                degrees: 5.0,
            },
        )
        .unwrap();
        delete_faces(&mut open, &top).unwrap();
        let out_open = export_mesh(
            &open,
            &ExportMeshOptions {
                check_topology: true,
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(
            out_open.topology,
            Some(ExportTopology {
                free_edges: 4,
                non_manifold_edges: 0,
                components: 1,
            })
        );

        // Three triangles sharing one geometric edge via duplicate vertices -> 1 non-manifold edge.
        let mut nm = EditMesh::new();
        let tris = [
            [[0.0, 0.0, 0.0], [1.0, 0.0, 0.0], [0.5, 1.0, 0.0]],
            [[0.0, 0.0, 0.0], [1.0, 0.0, 0.0], [0.5, 0.5, 1.0]],
            [[0.0, 0.0, 0.0], [1.0, 0.0, 0.0], [0.5, 0.5, -1.0]],
        ];
        for pts in tris {
            let ids: Vec<i32> = pts
                .iter()
                .map(|p| nm.add_vertex(p[0], p[1], p[2]).unwrap())
                .collect();
            let f = nm.add_face(&ids, 0).unwrap();
            for (k, h) in nm.face_halves(f).into_iter().enumerate() {
                let uv = [[0.0f32, 0.0], [1.0, 0.0], [0.5, 1.0]][k];
                nm.set_corner(CornerChannelKind::Uv0, h, &uv);
            }
        }
        let out_nm = export_mesh(
            &nm,
            &ExportMeshOptions {
                check_topology: true,
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(
            out_nm.topology,
            Some(ExportTopology {
                free_edges: 6,
                non_manifold_edges: 1,
                components: 1,
            })
        );
    }

    #[test]
    fn f32_slivers_drop_cleanly_while_real_errors_and_packet_roundtrip_work() {
        // Build a prism with a sliver cap at x = 1000 so f32 rounding collapses the cap.
        let mut m = EditMesh::new();
        let pts = [
            [1000.0, 1000.0, 0.0],
            [1002.0, 1000.0, 0.0],
            [1001.0, 1000.0 + 1e-5, 0.0],
            [1000.0, 1000.0, 0.5],
            [1002.0, 1000.0, 0.5],
            [1001.0, 1000.0 + 1e-5, 0.5],
        ];
        let v: Vec<i32> = pts
            .iter()
            .map(|p| m.add_vertex(p[0], p[1], p[2]).unwrap())
            .collect();
        m.add_face(&[v[0], v[2], v[1]], 0).unwrap();
        m.add_face(&[v[3], v[4], v[5]], 0).unwrap();
        m.add_face(&[v[0], v[1], v[4], v[3]], 0).unwrap();
        m.add_face(&[v[1], v[2], v[5], v[4]], 0).unwrap();
        m.add_face(&[v[2], v[0], v[3], v[5]], 0).unwrap();
        let faces = m.faces();
        project_uv(
            &mut m,
            &faces,
            ProjectionMode::Box,
            1,
            1.0,
            CornerChannelKind::Uv0,
        )
        .unwrap();

        let out = export_mesh(
            &m,
            &ExportMeshOptions {
                normals: NormalMode {
                    shading: NormalShading::Flat,
                    split: None,
                },
                compact: true,
                interleaved: true,
                check_topology: true,
                ..Default::default()
            },
        )
        .unwrap();
        assert!(
            out.slivers >= 2,
            "expected dropped slivers, got {}",
            out.slivers
        );
        assert_eq!(out.sidecar.triangle_face.len(), out.triangles);
        assert_eq!(out.sidecar.triangle_edge.len(), out.triangles * 3);

        // Verify FMEX packet encoding & alignment.
        let pkt = encode_export_packet(&out);
        assert_eq!(
            u32::from_le_bytes(pkt[0..4].try_into().unwrap()),
            EXPORT_PACKET_MAGIC
        );
        assert_eq!(
            u32::from_le_bytes(pkt[4..8].try_into().unwrap()),
            EXPORT_PACKET_VERSION
        );
        assert_eq!(
            u32::from_le_bytes(pkt[8..12].try_into().unwrap()),
            out.vertex_count
        );
        assert_eq!(
            u32::from_le_bytes(pkt[12..16].try_into().unwrap()),
            out.indices_u32.len() as u32
        );
        let flags = u32::from_le_bytes(pkt[16..20].try_into().unwrap());
        assert_ne!(flags & EXPORT_FLAG_USE_U16, 0);
        assert_ne!(flags & EXPORT_FLAG_INTERLEAVED, 0);
        let sec_count = u32::from_le_bytes(pkt[20..24].try_into().unwrap()) as usize;
        for i in 0..sec_count {
            let entry = 32 + i * 16;
            let off = u32::from_le_bytes(pkt[entry + 4..entry + 8].try_into().unwrap()) as usize;
            let len = u32::from_le_bytes(pkt[entry + 8..entry + 12].try_into().unwrap()) as usize;
            assert_eq!(off % 4, 0);
            assert!(off + len <= pkt.len());
        }
    }

    #[test]
    fn json_options_parsing_and_error_codes_match_finish_ts() {
        let m = make_box_with_uv([1.0, 1.0, 1.0], [0.0, 0.0, 0.0]);
        let err = export_mesh_from_json(&m, r#"{"normals":{"mode":"flat","split":"seams"}}"#, None)
            .unwrap_err();
        assert_eq!(err.code, "model-invalid-argument");

        let err2 = export_mesh_from_json(
            &m,
            r#"{"normals":{"mode":"weighted","bevelBorrow":200}}"#,
            None,
        )
        .unwrap_err();
        assert_eq!(err2.code, "model-invalid-argument");

        let err3 = export_mesh_from_json(
            &m,
            r#"{"normals":{"mode":"weighted","faceWeight":{"top":-1}}}"#,
            None,
        )
        .unwrap_err();
        assert_eq!(err3.code, "model-invalid-argument");

        let err4 =
            export_mesh_from_json(&m, r#"{"normals":{"mode":"transfer"}}"#, Some(&[1, 2, 3]))
                .unwrap_err();
        assert_eq!(err4.code, "model-precondition");

        let empty = EditMesh::new();
        let err5 = export_mesh_from_json(&empty, "{}", None).unwrap_err();
        assert_eq!(err5.code, "model-precondition");

        let mut no_uv = EditMesh::new();
        append_box(
            &mut no_uv,
            [1.0, 1.0, 1.0],
            [1, 1, 1],
            [0.0; 3],
            Attribution::default(),
        )
        .unwrap();
        let err6 = export_mesh_from_json(&no_uv, "{}", None).unwrap_err();
        assert_eq!(err6.code, "model-precondition");
        assert!(err6.message.contains("uv0"));

        let ok = export_mesh_from_json(
            &m,
            r#"{"normals":{"mode":"autoSmooth","angle":45},"checkTopology":true,"compact":true}"#,
            None,
        )
        .unwrap();
        assert_eq!(ok.vertex_count, 24);
        assert!(ok.report_json.contains("\"topology\""));
    }

    #[test]
    fn compact_remaps_error_face_id_to_original_session_id() {
        let mut m = EditMesh::new();
        // Add a throwaway box (faces 0..6) and delete it except face 5 so the bad face gets a high session ID.
        let box_faces = append_box(
            &mut m,
            [1.0, 1.0, 1.0],
            [1, 1, 1],
            [10.0, 0.0, 0.0],
            Attribution::default(),
        )
        .unwrap();
        // Keep only face 5 alive; delete 0..5.
        delete_faces(&mut m, &box_faces[0..5]).unwrap();
        // Build a bow-tie (self-overlapping) quad at origin so it sorts BEFORE face 5 at x=10 during compact!
        let v0 = m.add_vertex(0.0, 0.0, 0.0).unwrap();
        let v1 = m.add_vertex(1.0, 1.0, 0.0).unwrap();
        let v2 = m.add_vertex(1.0, 0.0, 0.0).unwrap();
        let v3 = m.add_vertex(0.0, 1.0, 0.0).unwrap();
        // Fill free list first by adding & deleting dummy faces or just check session face ID != compacted ID.
        let bad_face = m.add_face(&[v0, v1, v2, v3], 0).unwrap();
        for f in m.faces() {
            for (k, h) in m.face_halves(f).into_iter().enumerate() {
                let uv = [[0.0f32, 0.0], [1.0, 0.0], [1.0, 1.0], [0.0, 1.0]][k % 4];
                m.set_corner(CornerChannelKind::Uv0, h, &uv);
            }
        }
        let compacted = compact_edit_mesh(&m);
        // The bow-tie at x=0 sorts to compacted face 0 while its session ID is `bad_face`.
        assert_eq!(compacted.face_map[0], bad_face as u32);
        assert_ne!(bad_face, 0);

        let err = export_mesh(
            &m,
            &ExportMeshOptions {
                compact: true,
                ..Default::default()
            },
        )
        .unwrap_err();
        assert_eq!(err.code, "model-degenerate");
        assert_eq!(err.detail_json, format!("{{\"face\":{bad_face}}}"));
    }

    #[test]
    fn multimaterial_submeshes_uv1_color_and_interleaved_stride() {
        let mut m = make_box_with_uv([1.0, 1.0, 1.0], [0.0, 0.0, 0.0]);
        let top = eval_node(
            &m,
            &SelectorNode::Facing {
                axis: 2,
                degrees: 5.0,
            },
        )
        .unwrap();
        set_material_faces(&mut m, &top, "gold").unwrap();
        for f in m.faces() {
            for h in m.face_halves(f) {
                m.set_corner(CornerChannelKind::Uv1, h, &[0.25, 0.75]);
                m.set_corner(CornerChannelKind::Color, h, &[1.0, 0.5, 0.25, 1.0]);
            }
        }
        let out = export_mesh(
            &m,
            &ExportMeshOptions {
                normals: NormalMode {
                    shading: NormalShading::Flat,
                    split: None,
                },
                compact: true,
                interleaved: true,
                check_topology: false,
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(out.material_slots, vec!["Default", "gold"]);
        assert_eq!(out.submeshes.len(), 2);
        assert_eq!(out.submeshes[0].index_offset, 0);
        assert_eq!(out.submeshes[0].index_count, 30);
        assert_eq!(out.submeshes[1].index_offset, 30);
        assert_eq!(out.submeshes[1].index_count, 6);
        assert!(out.uvs[0].is_some());
        assert!(out.uvs[1].is_some());
        assert!(out.color.is_some());
        // Position(12) + Normal(12) + Uv(8) + Tangent(16) + Uv1(8) + Color(16) = 72 bytes stride.
        assert_eq!(out.vertex_stride, 72);
        assert_eq!(out.interleaved.len(), (out.vertex_count as usize) * 72);
        assert!(!out.report_json.contains("\"topology\""));
    }
}
