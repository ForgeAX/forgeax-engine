//! Full-contract bake group partitioning, cage resolution, direction fields,
//! steep-wall estimation, hovering stray detection, and additive finding clustering,
//! matching `bake-cage.ts`, `bake-findings.ts`, and `bake-ts.ts` bit-for-bit.

use std::collections::{BTreeMap, BTreeSet, HashMap};

use crate::dmath::{atan2, hypot3};
use crate::mesh::bvh::TriSoupBvh;
use crate::mesh::geom::{cross, dot, length, newell, normalize, sub, Vec3};
use crate::mesh::{EditMesh, FACE_FLOAT, NONE};

pub const FACING_MIN: f64 = 0.1;
pub const CAGE_SAMPLES: usize = 64;
pub const CAGE_MARGIN: f64 = 1.05;
pub const CAGE_FLOOR: f64 = 1e-3;
pub const CAGE_LIMIT: f64 = 0.2;
pub const STEEP_COS: f64 = 0.2588190451025207;
pub const BAKE_TILE: usize = 32;
pub const BAKE_CLUSTER_FACES: usize = 32;
pub const CELLS_PER_DIAGONAL: f64 = 32.0;
pub const FINDING_WIDTH: usize = 15;

pub const FINDING_ABOVE: i32 = 0;
pub const FINDING_BELOW: i32 = 1;
pub const FINDING_STRAY: i32 = 2;
pub const FINDING_MISS: i32 = 3;

#[derive(Debug, Clone)]
pub struct BakeError {
    pub code: &'static str,
    pub message: String,
    pub detail_json: String,
    pub hint: Option<String>,
}

impl BakeError {
    pub fn precondition(message: impl Into<String>, detail_json: String, hint: Option<String>) -> Self {
        Self {
            code: "model-precondition",
            message: message.into(),
            detail_json,
            hint,
        }
    }

    pub fn invalid_arg(message: impl Into<String>, detail_json: String, hint: Option<String>) -> Self {
        Self {
            code: "model-invalid-argument",
            message: message.into(),
            detail_json,
            hint,
        }
    }

    pub fn work_budget(work: u64, budget: u64) -> Self {
        Self {
            code: "model-work-budget",
            message: format!("work budget of {budget} units exceeded at {work}"),
            detail_json: format!("{{\"work\":{work},\"budget\":{budget}}}"),
            hint: None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BakeMapKindFull {
    Normal = 0,
    NormalObject = 1,
    Ao = 2,
    Curvature = 3,
    Cavity = 4,
    EdgeWear = 5,
    Height = 6,
    Position = 7,
    Thickness = 8,
    Opacity = 9,
    Ormh = 10,
    MaterialId = 11,
    BaseColor = 12,
    Emissive = 13,
    Resample = 14,
}

impl BakeMapKindFull {
    pub fn from_u8(v: u8) -> Option<Self> {
        match v {
            0 => Some(Self::Normal),
            1 => Some(Self::NormalObject),
            2 => Some(Self::Ao),
            3 => Some(Self::Curvature),
            4 => Some(Self::Cavity),
            5 => Some(Self::EdgeWear),
            6 => Some(Self::Height),
            7 => Some(Self::Position),
            8 => Some(Self::Thickness),
            9 => Some(Self::Opacity),
            10 => Some(Self::Ormh),
            11 => Some(Self::MaterialId),
            12 => Some(Self::BaseColor),
            13 => Some(Self::Emissive),
            14 => Some(Self::Resample),
            _ => None,
        }
    }

    #[inline]
    pub fn is_curvature_family(self) -> bool {
        matches!(self, Self::Curvature | Self::Cavity | Self::EdgeWear)
    }

    pub fn name(self) -> &'static str {
        match self {
            Self::Normal => "normal",
            Self::NormalObject => "normalObject",
            Self::Ao => "ao",
            Self::Curvature => "curvature",
            Self::Cavity => "cavity",
            Self::EdgeWear => "edgeWear",
            Self::Height => "height",
            Self::Position => "position",
            Self::Thickness => "thickness",
            Self::Opacity => "opacity",
            Self::Ormh => "ormh",
            Self::MaterialId => "materialId",
            Self::BaseColor => "baseColor",
            Self::Emissive => "emissive",
            Self::Resample => "resample",
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum BakeDirectionFull {
    Averaged,
    Shading,
    Face,
    FaceTag(String),
    Blend(f64),
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct BakeCageSpecFull {
    pub offset: Option<f64>,
    pub max_ray: Option<f64>,
}

#[derive(Debug, Clone)]
pub struct BakeGroupOverrideFull {
    pub id: String,
    pub cage: Option<BakeCageSpecFull>,
    pub direction: Option<BakeDirectionFull>,
}

#[derive(Debug, Clone, Copy)]
pub struct ResolvedSlotFull {
    pub base_color: [f64; 4],
    pub roughness: f64,
    pub metallic: f64,
    pub emissive: [f64; 3],
    pub material_id: [f64; 3],
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum WrapAxisFull {
    None,
    Cyclic,
    Period(Vec3),
}

impl WrapAxisFull {
    #[inline]
    pub fn wraps(self) -> bool {
        !matches!(self, Self::None)
    }

    #[inline]
    pub fn period(self) -> Option<Vec3> {
        match self {
            Self::Period(v) => Some(v),
            _ => None,
        }
    }
}

#[derive(Debug, Clone)]
pub struct BakeParamsFull {
    pub maps: Vec<BakeMapKindFull>,
    pub target_vertex: bool,
    pub width: usize,
    pub height: usize,
    pub wrap_u: WrapAxisFull,
    pub wrap_v: WrapAxisFull,
    pub cage: BakeCageSpecFull,
    pub direction: BakeDirectionFull,
    pub group_prefix: Option<String>,
    pub floater_tag: Option<String>,
    pub group_overrides: Vec<BakeGroupOverrideFull>,
    /// None = 'fill'
    pub gutter: Option<u32>,
    pub protect_mip: u32,
    pub samples: usize,
    pub filter_bspline: bool,
    pub raw_cage: bool,
    pub ao_rays: usize,
    pub ao_bias_deg: f64,
    pub ao_distance: Option<f64>,
    pub ao_scope_all: bool,
    pub ao_exclude: Vec<String>,
    pub ao_linear: bool,
    pub ao_floor: Option<f64>,
    pub ao_denoise: i32,
    pub height_range: Option<[f64; 2]>,
    pub position_sphere: bool,
    pub thickness_rays: usize,
    pub thickness_distance: Option<f64>,
    pub edge_wear_range: [f64; 2],
    pub edge_wear_noise_scale: f64,
    pub edge_wear_noise_amount: f64,
    pub edge_wear_noise_seed: i32,
    pub cavity_range: [f64; 2],
    /// Resolved slots aligned with `detail.slots`
    pub resolved_slots: Vec<ResolvedSlotFull>,
    /// Resolved `'*'` fallback slot
    pub fallback_slot: ResolvedSlotFull,
}

impl BakeParamsFull {
    pub fn cage_of(&self, id: &str) -> BakeCageSpecFull {
        if let Some(ov) = self.group_overrides.iter().find(|g| g.id == id) {
            if let Some(c) = ov.cage {
                return BakeCageSpecFull {
                    offset: c.offset.or(self.cage.offset),
                    max_ray: c.max_ray.or(self.cage.max_ray),
                };
            }
        }
        self.cage
    }

    pub fn direction_of(&self, id: &str) -> BakeDirectionFull {
        if let Some(ov) = self.group_overrides.iter().find(|g| g.id == id) {
            if let Some(ref d) = ov.direction {
                return d.clone();
            }
        }
        self.direction.clone()
    }

    pub fn guided(&self) -> bool {
        if self.filter_bspline {
            return true;
        }
        self.maps.iter().any(|&k| {
            k.is_curvature_family()
                || (self.ao_denoise > 0 && matches!(k, BakeMapKindFull::Ao | BakeMapKindFull::Ormh))
        })
    }
}

#[derive(Debug, Clone)]
pub struct BakeSurfaceFull {
    pub position: Vec<f64>,
    pub normal: Vec<f64>,
    pub tangent: Vec<f64>,
    pub uv: Vec<f64>,
    pub indices: Vec<u32>,
    pub vertex_corner: Vec<i32>,
    pub triangle_slot: Vec<i32>,
    pub triangle_face: Vec<i32>,
}

#[derive(Debug, Clone)]
pub struct FaceGroupsFull {
    pub ids: Vec<String>,
    pub face: Vec<i32>,
}

pub fn json_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                out.push_str(&format!("\\u{:04x}", c as u32));
            }
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

pub fn face_groups(
    mesh: &EditMesh,
    prefix: Option<&str>,
    input: &str,
) -> Result<FaceGroupsFull, BakeError> {
    let mut face = vec![NONE; mesh.face_high_water as usize];
    let mut tags: Vec<(i32, String)> = Vec::new();
    if let Some(pref) = prefix {
        for (tag, name) in mesh.tag_names.iter().enumerate() {
            if let Some(id) = name.strip_prefix(pref) {
                tags.push((tag as i32, id.to_string()));
            }
        }
    }
    let mut names: Vec<String> = Vec::new();
    let mut index: HashMap<String, i32> = HashMap::new();
    for f in mesh.faces() {
        let mut id = String::new();
        let mut found: Option<String> = None;
        for (tag, tid) in &tags {
            if !mesh.has_tag(f, *tag) {
                continue;
            }
            if let Some(prev) = found {
                let pref = prefix.unwrap_or("");
                return Err(BakeError::precondition(
                    "a face belongs to at most one bake group",
                    format!(
                        "{{\"input\":{},\"face\":{f},\"groups\":[{},{}]}}",
                        json_escape(input),
                        json_escape(&prev),
                        json_escape(tid)
                    ),
                    Some(format!("tag each face with one {pref}<id> tag")),
                ));
            }
            found = Some(tid.clone());
            id = tid.clone();
        }
        let g = if let Some(&existing) = index.get(&id) {
            existing
        } else {
            let next = names.len() as i32;
            names.push(id.clone());
            index.insert(id, next);
            next
        };
        face[f as usize] = g;
    }
    Ok(FaceGroupsFull { ids: names, face })
}

pub fn floater_faces(mesh: &EditMesh, tag: Option<&str>) -> Vec<u8> {
    let mut out = vec![0u8; mesh.face_high_water as usize];
    let tag_idx: i32 = match tag {
        None => -1,
        Some(name) => mesh
            .tag_names
            .iter()
            .position(|t| t == name)
            .map_or(-1, |i| i as i32),
    };
    for f in mesh.faces() {
        let floating = (mesh.f_flags[f as usize] & FACE_FLOAT) != 0;
        if floating || (tag_idx >= 0 && mesh.has_tag(f, tag_idx)) {
            out[f as usize] = 1;
        }
    }
    out
}

#[inline]
fn f64_key(x: f64) -> u64 {
    if x == 0.0 {
        0.0f64.to_bits()
    } else {
        x.to_bits()
    }
}

#[inline]
fn pos_group_key(p: Vec3, g: i32) -> (u64, u64, u64, i32) {
    (f64_key(p[0]), f64_key(p[1]), f64_key(p[2]), g)
}

pub struct AveragedNormalsMap {
    sums: HashMap<(u64, u64, u64, i32), Vec3>,
}

impl AveragedNormalsMap {
    pub fn build(mesh: &EditMesh, group: &[i32]) -> Self {
        let mut sums: HashMap<(u64, u64, u64, i32), Vec3> = HashMap::new();
        for f in mesh.faces() {
            let vs = mesh.face_vertices(f);
            let ps: Vec<Vec3> = vs.iter().map(|&v| mesh.position(v)).collect();
            let n = normalize(newell(&ps));
            let g = group[f as usize];
            let m = ps.len();
            for i in 0..m {
                let p = ps[i];
                let a = sub(ps[(i + m - 1) % m], p);
                let b = sub(ps[(i + 1) % m], p);
                let angle = atan2(length(cross(a, b)), dot(a, b));
                let key = pos_group_key(p, g);
                let entry = sums.entry(key).or_insert([0.0, 0.0, 0.0]);
                entry[0] += n[0] * angle;
                entry[1] += n[1] * angle;
                entry[2] += n[2] * angle;
            }
        }
        Self { sums }
    }

    pub fn get(&self, mesh: &EditMesh, v: i32, g: i32) -> Vec3 {
        let p = mesh.position(v);
        match self.sums.get(&pos_group_key(p, g)) {
            Some(&s) => normalize(s),
            None => [0.0, 0.0, 0.0],
        }
    }
}

pub fn vertex_normals_full(mesh: &EditMesh) -> Vec<Vec3> {
    let mut normals = vec![[0.0, 0.0, 0.0]; mesh.vertex_high_water as usize];
    for f in mesh.faces() {
        let vs = mesh.face_vertices(f);
        let ps: Vec<Vec3> = vs.iter().map(|&v| mesh.position(v)).collect();
        let n = newell(&ps);
        for &v in &vs {
            let m = &mut normals[v as usize];
            m[0] += n[0];
            m[1] += n[1];
            m[2] += n[2];
        }
    }
    for n in &mut normals {
        *n = normalize(*n);
    }
    normals
}

pub fn vertex_curvature_full(mesh: &EditMesh) -> Vec<f64> {
    let mut normals = vec![[0.0, 0.0, 0.0]; mesh.vertex_high_water as usize];
    for f in mesh.faces() {
        let vs = mesh.face_vertices(f);
        let ps: Vec<Vec3> = vs.iter().map(|&v| mesh.position(v)).collect();
        let n = newell(&ps);
        for &v in &vs {
            let m = &mut normals[v as usize];
            m[0] += n[0];
            m[1] += n[1];
            m[2] += n[2];
        }
    }
    let mut sum = vec![0.0f64; mesh.vertex_high_water as usize];
    let mut count = vec![0.0f64; mesh.vertex_high_water as usize];
    for e in mesh.edges() {
        let a = mesh.h_vert[(e * 2) as usize];
        let b = mesh.h_vert[(e * 2 + 1) as usize];
        let d = sub(mesh.position(a), mesh.position(b));
        let l2 = dot(d, d);
        if !(l2 > 0.0) {
            continue;
        }
        for (v, s) in [(a, 1.0), (b, -1.0)] {
            let n = normalize(normals[v as usize]);
            sum[v as usize] += (s * 2.0 * dot(n, d)) / l2;
            count[v as usize] += 1.0;
        }
    }
    sum.into_iter()
        .zip(count)
        .map(|(s, c)| if c > 0.0 { s / c } else { 0.0 })
        .collect()
}

pub struct CornerSourceFull {
    pub indices: Vec<u32>,
    pub position: Vec<f64>,
    pub triangle_face: Vec<i32>,
    pub render_vertex_to_fxem: Vec<i32>,
    pub render_shading: Vec<Vec3>,
}

pub fn fan_source_full(mesh: &EditMesh, normals: &[Vec3]) -> CornerSourceFull {
    let mut indices = Vec::new();
    let mut triangle_face = Vec::new();
    for f in mesh.faces() {
        let vs = mesh.face_vertices(f);
        if vs.len() < 3 {
            continue;
        }
        for i in 1..(vs.len() - 1) {
            indices.push(vs[0] as u32);
            indices.push(vs[i] as u32);
            indices.push(vs[i + 1] as u32);
            triangle_face.push(f);
        }
    }
    let v_count = mesh.vertex_high_water as usize;
    CornerSourceFull {
        indices,
        position: mesh.pos.clone(),
        triangle_face,
        render_vertex_to_fxem: (0..v_count as i32).collect(),
        render_shading: normals.to_vec(),
    }
}

pub fn render_source_full(mesh: &EditMesh, surface: &BakeSurfaceFull) -> CornerSourceFull {
    let v_count = surface.position.len() / 3;
    let mut render_vertex_to_fxem = Vec::with_capacity(v_count);
    let mut render_shading = Vec::with_capacity(v_count);
    for r in 0..v_count {
        let h = surface.vertex_corner[r];
        render_vertex_to_fxem.push(mesh.h_vert[h as usize]);
        render_shading.push([
            surface.normal[r * 3],
            surface.normal[r * 3 + 1],
            surface.normal[r * 3 + 2],
        ]);
    }
    CornerSourceFull {
        indices: surface.indices.clone(),
        position: surface.position.clone(),
        triangle_face: surface.triangle_face.clone(),
        render_vertex_to_fxem,
        render_shading,
    }
}

#[derive(Debug, Clone)]
pub struct BaseTrianglesFull {
    pub position: Vec<f64>,
    pub indices: Vec<u32>,
    pub group: Vec<i32>,
    pub averaged: Vec<f64>,
    pub shading: Vec<f64>,
    pub face: Vec<f64>,
    pub tagged: Vec<u8>,
}

pub fn build_base_triangles(
    mesh: &EditMesh,
    source: &CornerSourceFull,
    groups: &FaceGroupsFull,
    directions: &[BakeDirectionFull],
) -> BaseTrianglesFull {
    let triangles = source.indices.len() / 3;
    let averaged_map = AveragedNormalsMap::build(mesh, &groups.face);
    let mut group = vec![0i32; triangles];
    let mut averaged = vec![0.0f64; triangles * 9];
    let mut shading = vec![0.0f64; triangles * 9];
    let mut face = vec![0.0f64; triangles * 3];
    let mut tagged = vec![0u8; triangles];
    let mut face_normal: HashMap<i32, Vec3> = HashMap::new();
    let tag_index: Vec<i32> = directions
        .iter()
        .map(|d| match d {
            BakeDirectionFull::FaceTag(tag) => mesh
                .tag_names
                .iter()
                .position(|n| n == tag)
                .map_or(-1, |i| i as i32),
            _ => -1,
        })
        .collect();
    for t in 0..triangles {
        let f = source.triangle_face[t];
        let g = groups.face[f as usize];
        group[t] = g;
        let n = *face_normal.entry(f).or_insert_with(|| {
            let ps: Vec<Vec3> = mesh
                .face_vertices(f)
                .into_iter()
                .map(|v| mesh.position(v))
                .collect();
            normalize(newell(&ps))
        });
        face[t * 3] = n[0];
        face[t * 3 + 1] = n[1];
        face[t * 3 + 2] = n[2];
        let tag = tag_index[g as usize];
        tagged[t] = if tag >= 0 && mesh.has_tag(f, tag) {
            1
        } else {
            0
        };
        for k in 0..3 {
            let r = source.indices[t * 3 + k] as usize;
            let avg = averaged_map.get(mesh, source.render_vertex_to_fxem[r], g);
            let sh = source.render_shading[r];
            let base_idx = t * 9 + k * 3;
            averaged[base_idx] = avg[0];
            averaged[base_idx + 1] = avg[1];
            averaged[base_idx + 2] = avg[2];
            shading[base_idx] = sh[0];
            shading[base_idx + 1] = sh[1];
            shading[base_idx + 2] = sh[2];
        }
    }
    BaseTrianglesFull {
        position: source.position.clone(),
        indices: source.indices.clone(),
        group,
        averaged,
        shading,
        face,
        tagged,
    }
}

#[derive(Debug, Clone)]
pub struct HardEdgesGrid {
    pub radius: f64,
    pub segments: Vec<f64>,
    cells: HashMap<(i32, i32, i32), Vec<usize>>,
}

impl HardEdgesGrid {
    pub fn build(
        mesh: &EditMesh,
        source: &CornerSourceFull,
        groups: &FaceGroupsFull,
        radius: f64,
    ) -> Self {
        let mut grid = Self {
            radius,
            segments: Vec::new(),
            cells: HashMap::new(),
        };
        let mut render: HashMap<(i32, i32), usize> = HashMap::new();
        let triangles = source.indices.len() / 3;
        for t in 0..triangles {
            let f = source.triangle_face[t];
            for k in 0..3 {
                let r = source.indices[t * 3 + k] as usize;
                render.insert((f, source.render_vertex_to_fxem[r]), r);
            }
        }
        for e in mesh.edges() {
            let f1 = mesh.h_face[(e * 2) as usize];
            let f2 = mesh.h_face[(e * 2 + 1) as usize];
            if f1 == NONE || f2 == NONE {
                continue;
            }
            let [a, b] = mesh.edge_vertices(e);
            let mut hard = groups.face[f1 as usize] != groups.face[f2 as usize];
            for v in [a, b] {
                if let (Some(&r1), Some(&r2)) = (render.get(&(f1, v)), render.get(&(f2, v))) {
                    if dot(source.render_shading[r1], source.render_shading[r2]) < 1.0 - 1e-6 {
                        hard = true;
                    }
                }
            }
            if hard {
                grid.add(mesh.position(a), mesh.position(b));
            }
        }
        grid
    }

    #[inline]
    fn cell(&self, p: Vec3) -> (i32, i32, i32) {
        (
            (p[0] / self.radius).floor() as i32,
            (p[1] / self.radius).floor() as i32,
            (p[2] / self.radius).floor() as i32,
        )
    }

    fn add(&mut self, a: Vec3, b: Vec3) {
        let s = self.segments.len() / 6;
        self.segments.extend_from_slice(&a);
        self.segments.extend_from_slice(&b);
        let lo = self.cell([a[0].min(b[0]), a[1].min(b[1]), a[2].min(b[2])]);
        let hi = self.cell([a[0].max(b[0]), a[1].max(b[1]), a[2].max(b[2])]);
        for x in lo.0..=hi.0 {
            for y in lo.1..=hi.1 {
                for z in lo.2..=hi.2 {
                    self.cells.entry((x, y, z)).or_default().push(s);
                }
            }
        }
    }

    pub fn count(&self) -> usize {
        self.segments.len() / 6
    }

    pub fn distance(&self, p: Vec3) -> f64 {
        let (cx, cy, cz) = self.cell(p);
        let mut best = self.radius;
        for x in (cx - 1)..=(cx + 1) {
            for y in (cy - 1)..=(cy + 1) {
                for z in (cz - 1)..=(cz + 1) {
                    if let Some(list) = self.cells.get(&(x, y, z)) {
                        for &s in list {
                            let o = s * 6;
                            let a = [self.segments[o], self.segments[o + 1], self.segments[o + 2]];
                            let b = [
                                self.segments[o + 3],
                                self.segments[o + 4],
                                self.segments[o + 5],
                            ];
                            let d = sub(b, a);
                            let ap = sub(p, a);
                            let dd = dot(d, d);
                            let u = if dd > 0.0 {
                                (dot(ap, d) / dd).clamp(0.0, 1.0)
                            } else {
                                0.0
                            };
                            let q = [ap[0] - d[0] * u, ap[1] - d[1] * u, ap[2] - d[2] * u];
                            let dist = length(q);
                            if dist < best {
                                best = dist;
                            }
                        }
                    }
                }
            }
        }
        best
    }
}

pub fn ray_direction(
    base: &BaseTrianglesFull,
    t: usize,
    w: [f64; 3],
    direction: &BakeDirectionFull,
    p: Vec3,
    hard: Option<&HardEdgesGrid>,
) -> Vec3 {
    let lerp = |a: &[f64]| -> Vec3 {
        let mut out = [0.0, 0.0, 0.0];
        for k in 0..3 {
            let off = t * 9 + k * 3;
            out[0] += w[k] * a[off];
            out[1] += w[k] * a[off + 1];
            out[2] += w[k] * a[off + 2];
        }
        normalize(out)
    };
    let face = [base.face[t * 3], base.face[t * 3 + 1], base.face[t * 3 + 2]];
    match direction {
        BakeDirectionFull::Averaged => lerp(&base.averaged),
        BakeDirectionFull::Shading => lerp(&base.shading),
        BakeDirectionFull::Face => face,
        BakeDirectionFull::FaceTag(_) => {
            if base.tagged[t] == 1 {
                face
            } else {
                lerp(&base.averaged)
            }
        }
        BakeDirectionFull::Blend(blend) => {
            let avg = lerp(&base.averaged);
            let dist = hard.map_or(*blend, |h| h.distance(p));
            let s = (dist / *blend).min(1.0);
            let k = s * s * (3.0 - 2.0 * s);
            normalize([
                avg[0] * (1.0 - k) + face[0] * k,
                avg[1] * (1.0 - k) + face[1] * k,
                avg[2] * (1.0 - k) + face[2] * k,
            ])
        }
    }
}

pub fn averaged_part(
    base: &BaseTrianglesFull,
    t: usize,
    direction: &BakeDirectionFull,
    p: Vec3,
    hard: Option<&HardEdgesGrid>,
) -> bool {
    match direction {
        BakeDirectionFull::Averaged => true,
        BakeDirectionFull::Shading | BakeDirectionFull::Face => false,
        BakeDirectionFull::FaceTag(_) => base.tagged[t] != 1,
        BakeDirectionFull::Blend(blend) => hard.map_or(false, |h| h.distance(p) < *blend),
    }
}

#[inline]
fn corner_of(positions: &[f64], indices: &[u32], t: usize, k: usize) -> Vec3 {
    let i = (indices[t * 3 + k] as usize) * 3;
    [positions[i], positions[i + 1], positions[i + 2]]
}

fn triangle_points(
    a: Vec3,
    b: Vec3,
    c: Vec3,
    spacing: f64,
    mut visit: impl FnMut(Vec3, [f64; 3]),
) {
    let ab = sub(b, a);
    let ac = sub(c, a);
    let longest = length(ab).max(length(ac)).max(length(sub(ab, ac)));
    let m = if spacing > 0.0 {
        ((longest / spacing).ceil() as usize).clamp(1, CAGE_SAMPLES)
    } else {
        1
    };
    let mf = m as f64;
    for i in 0..=m {
        let fi = i as f64;
        for j in 0..=(m - i) {
            let fj = j as f64;
            let q = [
                a[0] + (ab[0] * fi + ac[0] * fj) / mf,
                a[1] + (ab[1] * fi + ac[1] * fj) / mf,
                a[2] + (ab[2] * fi + ac[2] * fj) / mf,
            ];
            let w = [1.0 - (fi + fj) / mf, fi / mf, fj / mf];
            visit(q, w);
        }
    }
}

#[derive(Debug, Clone, Copy)]
pub struct ResolvedCageFull {
    pub offset: f64,
    pub max_ray: f64,
    pub diagonal: f64,
}

pub fn resolve_cage_full(
    cage: BakeCageSpecFull,
    id: &str,
    base: &BaseTrianglesFull,
    base_tris: &[usize],
    detail_pos: &[f64],
    detail_idx: &[u32],
    detail_tris: &[usize],
    direction: &BakeDirectionFull,
    hard: Option<&HardEdgesGrid>,
) -> Result<ResolvedCageFull, BakeError> {
    let mut lo = [f64::INFINITY; 3];
    let mut hi = [f64::NEG_INFINITY; 3];
    for &t in base_tris {
        for k in 0..3 {
            let p = corner_of(&base.position, &base.indices, t, k);
            for c in 0..3 {
                if p[c] < lo[c] {
                    lo[c] = p[c];
                }
                if p[c] > hi[c] {
                    hi[c] = p[c];
                }
            }
        }
    }
    for &t in detail_tris {
        for k in 0..3 {
            let p = corner_of(detail_pos, detail_idx, t, k);
            for c in 0..3 {
                if p[c] < lo[c] {
                    lo[c] = p[c];
                }
                if p[c] > hi[c] {
                    hi[c] = p[c];
                }
            }
        }
    }
    let diagonal = length([hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]]);
    if let (Some(off), Some(mr)) = (cage.offset, cage.max_ray) {
        return Ok(ResolvedCageFull {
            offset: off,
            max_ray: mr,
            diagonal,
        });
    }
    let base_bvh = TriSoupBvh::build(&base.position, &base.indices, Some(base_tris));
    let detail_bvh = TriSoupBvh::build(detail_pos, detail_idx, Some(detail_tris));
    let mut detail_normal_by_id: HashMap<usize, Vec3> = HashMap::with_capacity(detail_tris.len());
    let mut detail_normals: Vec<Vec3> = Vec::with_capacity(detail_tris.len());
    for &t in detail_tris {
        let p0 = corner_of(detail_pos, detail_idx, t, 0);
        let p1 = corner_of(detail_pos, detail_idx, t, 1);
        let p2 = corner_of(detail_pos, detail_idx, t, 2);
        let n = normalize(cross(sub(p1, p0), sub(p2, p0)));
        detail_normal_by_id.insert(t, n);
        detail_normals.push(n);
    }

    let spacing = diagonal / (CAGE_SAMPLES as f64);
    let mut outward = 0.0f64;
    let mut inward = 0.0f64;
    let mut measure = |p: Vec3, c: Vec3, q: Vec3, n: Vec3| {
        let facing = dot(c, n);
        if !(facing > -STEEP_COS) {
            return;
        }
        let s = if facing >= STEEP_COS {
            dot(sub(q, p), n) / facing
        } else {
            dot(sub(q, p), c)
        };
        if s > outward {
            outward = s;
        }
        if -s > inward {
            inward = -s;
        }
    };
    let base_at = |bt: usize, w: [f64; 3]| -> (Vec3, Vec3) {
        let v0 = corner_of(&base.position, &base.indices, bt, 0);
        let v1 = corner_of(&base.position, &base.indices, bt, 1);
        let v2 = corner_of(&base.position, &base.indices, bt, 2);
        let p = [
            w[0] * v0[0] + w[1] * v1[0] + w[2] * v2[0],
            w[0] * v0[1] + w[1] * v1[1] + w[2] * v2[1],
            w[0] * v0[2] + w[1] * v1[2] + w[2] * v2[2],
        ];
        let c = ray_direction(base, bt, w, direction, p, hard);
        (p, c)
    };

    let mut dummy_visits = 0u64;
    for (i, &t) in detail_tris.iter().enumerate() {
        let n = detail_normals[i];
        if !(length(n) > 0.0) {
            continue;
        }
        triangle_points(
            corner_of(detail_pos, detail_idx, t, 0),
            corner_of(detail_pos, detail_idx, t, 1),
            corner_of(detail_pos, detail_idx, t, 2),
            spacing,
            |q, _| {
                if let Some(near) = base_bvh.nearest_bake(q, &mut dummy_visits, |_| true) {
                    let (p, c) = base_at(near.triangle, [1.0 - near.u - near.v, near.u, near.v]);
                    measure(p, c, q, n);
                }
            },
        );
    }

    for &bt in base_tris {
        triangle_points(
            corner_of(&base.position, &base.indices, bt, 0),
            corner_of(&base.position, &base.indices, bt, 1),
            corner_of(&base.position, &base.indices, bt, 2),
            spacing,
            |_, w| {
                let (p, c) = base_at(bt, w);
                let near = detail_bvh.nearest_bake(p, &mut dummy_visits, |dt| {
                    dot(detail_normal_by_id[&dt], c) > FACING_MIN
                });
                if let Some(near) = near {
                    let dt = near.triangle;
                    let a = corner_of(detail_pos, detail_idx, dt, 0);
                    let b = corner_of(detail_pos, detail_idx, dt, 1);
                    let d = corner_of(detail_pos, detail_idx, dt, 2);
                    let q = [
                        a[0] + near.u * (b[0] - a[0]) + near.v * (d[0] - a[0]),
                        a[1] + near.u * (b[1] - a[1]) + near.v * (d[1] - a[1]),
                        a[2] + near.u * (b[2] - a[2]) + near.v * (d[2] - a[2]),
                    ];
                    measure(p, c, q, detail_normal_by_id[&dt]);
                }
            },
        );
    }

    let floor = CAGE_FLOOR * diagonal;
    let offset = match cage.offset {
        None => floor.max(outward * CAGE_MARGIN),
        Some(v) => v,
    };
    let depth = floor.max(inward * CAGE_MARGIN);
    let max_ray = match cage.max_ray {
        None => offset + depth,
        Some(v) => v,
    };
    let limit = CAGE_LIMIT * diagonal;
    if (cage.offset.is_none() && offset > limit) || (cage.max_ray.is_none() && depth > limit) {
        return Err(BakeError::precondition(
            format!(
                "the automatic cage of a bake group stays within {}% of its diagonal",
                (CAGE_LIMIT * 100.0) as i32
            ),
            format!(
                "{{\"group\":{},\"offset\":{offset:?},\"depth\":{depth:?},\"diagonal\":{diagonal:?},\"limit\":{limit:?}}}",
                json_escape(id)
            ),
            Some(
                "split the parts into bake groups (tags.groupPrefix) so each base faces its own detail, or set cage.offset / cage.maxRay explicitly".to_string(),
            ),
        ));
    }
    Ok(ResolvedCageFull {
        offset,
        max_ray,
        diagonal,
    })
}

pub fn steep_fraction_full(
    base: &BaseTrianglesFull,
    base_tris: &[usize],
    detail_pos: &[f64],
    detail_idx: &[u32],
    solid_tris: &[usize],
    direction: &BakeDirectionFull,
    hard: Option<&HardEdgesGrid>,
    shared_base_bvh: Option<&TriSoupBvh>,
) -> f64 {
    if base_tris.is_empty() || solid_tris.is_empty() {
        return 0.0;
    }
    let owned_bvh;
    let bvh = match shared_base_bvh {
        Some(b) => b,
        None => {
            owned_bvh = TriSoupBvh::build(&base.position, &base.indices, Some(base_tris));
            &owned_bvh
        }
    };
    let mut steep = 0.0f64;
    let mut total = 0.0f64;
    let mut dummy_visits = 0u64;
    for &t in solid_tris {
        let a = corner_of(detail_pos, detail_idx, t, 0);
        let b = corner_of(detail_pos, detail_idx, t, 1);
        let c = corner_of(detail_pos, detail_idx, t, 2);
        let e1 = sub(b, a);
        let e2 = sub(c, a);
        let n = cross(e1, e2);
        let n_len = hypot3(n[0], n[1], n[2]);
        let area = n_len * 0.5;
        if !(area > 0.0) {
            continue;
        }
        total += area;
        let centroid = [
            (a[0] + b[0] + c[0]) / 3.0,
            (a[1] + b[1] + c[1]) / 3.0,
            (a[2] + b[2] + c[2]) / 3.0,
        ];
        if let Some(near) = bvh.nearest_bake(centroid, &mut dummy_visits, |_| true) {
            let bt = near.triangle;
            let w0 = 1.0 - near.u - near.v;
            let w1 = near.u;
            let w2 = near.v;
            let bv0 = corner_of(&base.position, &base.indices, bt, 0);
            let bv1 = corner_of(&base.position, &base.indices, bt, 1);
            let bv2 = corner_of(&base.position, &base.indices, bt, 2);
            let p = [
                w0 * bv0[0] + w1 * bv1[0] + w2 * bv2[0],
                w0 * bv0[1] + w1 * bv1[1] + w2 * bv2[1],
                w0 * bv0[2] + w1 * bv1[2] + w2 * bv2[2],
            ];
            let ray = ray_direction(base, bt, [w0, w1, w2], direction, p, hard);
            let cos_angle = ((n[0] * ray[0] + n[1] * ray[1] + n[2] * ray[2]) / n_len).abs();
            if cos_angle < STEEP_COS {
                steep += area;
            }
        }
    }
    if total > 0.0 {
        steep / total
    } else {
        0.0
    }
}

#[derive(Debug, Clone)]
pub struct StrayPartFull {
    pub gap: f64,
    pub faces: Vec<i32>,
    pub bounds_min: Vec3,
    pub bounds_max: Vec3,
}

#[derive(Debug, Clone)]
pub struct HoveringResult {
    pub stray: Vec<u8>,
    pub stray_parts: usize,
    pub stray_gap: f64,
    pub stray_info: Vec<StrayPartFull>,
    pub stray_index: Vec<i32>,
}

pub fn hovering_full(
    base: &BaseTrianglesFull,
    base_tris: &[usize],
    detail: &BakeSurfaceFull,
    detail_tris: &[usize],
    floater: &[u8],
    vertex_of: &[i32],
    shared_base_bvh: Option<&TriSoupBvh>,
) -> HoveringResult {
    let none = || HoveringResult {
        stray: Vec::new(),
        stray_parts: 0,
        stray_gap: 0.0,
        stray_info: Vec::new(),
        stray_index: Vec::new(),
    };
    let solid: Vec<usize> = detail_tris
        .iter()
        .copied()
        .filter(|&t| floater[t] == 0)
        .collect();
    if base_tris.is_empty() || solid.is_empty() {
        return none();
    }
    let mut parent: HashMap<i32, i32> = HashMap::new();
    let find = |parent: &mut HashMap<i32, i32>, x: i32| -> i32 {
        let mut r = x;
        while *parent.get(&r).unwrap_or(&r) != r {
            r = parent[&r];
        }
        let mut y = x;
        while y != r {
            let next = parent[&y];
            parent.insert(y, r);
            y = next;
        }
        r
    };
    for &t in &solid {
        let a = find(&mut parent, vertex_of[detail.indices[t * 3] as usize]);
        for k in 1..3 {
            let b = find(&mut parent, vertex_of[detail.indices[t * 3 + k] as usize]);
            if a != b {
                parent.insert(b, a);
            }
        }
    }
    let first_part = find(&mut parent, vertex_of[detail.indices[solid[0] * 3] as usize]);
    let mut has_multiple = false;
    for &t in &solid[1..] {
        if find(&mut parent, vertex_of[detail.indices[t * 3] as usize]) != first_part {
            has_multiple = true;
            break;
        }
    }
    if !has_multiple {
        return none();
    }
    let owned_bvh;
    let bvh = match shared_base_bvh {
        Some(b) => b,
        None => {
            owned_bvh = TriSoupBvh::build(&base.position, &base.indices, Some(base_tris));
            &owned_bvh
        }
    };
    let mut near_cache: HashMap<usize, f64> = HashMap::new();
    let mut dummy_visits = 0u64;
    let mut distance = |r: usize| -> f64 {
        if let Some(&d) = near_cache.get(&r) {
            return d;
        }
        let pt = [
            detail.position[r * 3],
            detail.position[r * 3 + 1],
            detail.position[r * 3 + 2],
        ];
        let d = match bvh.nearest_bake(pt, &mut dummy_visits, |_| true) {
            Some(q) => q.distance_squared.sqrt(),
            None => 0.0,
        };
        near_cache.insert(r, d);
        d
    };

    let mut gap: BTreeMap<i32, f64> = BTreeMap::new();
    let mut far: BTreeMap<i32, f64> = BTreeMap::new();
    let mut lo = [f64::INFINITY; 3];
    let mut hi = [f64::NEG_INFINITY; 3];
    for &t in &solid {
        let part = find(&mut parent, vertex_of[detail.indices[t * 3] as usize]);
        for k in 0..3 {
            let r = detail.indices[t * 3 + k] as usize;
            let d = distance(r);
            gap.entry(part)
                .and_modify(|g| {
                    if d < *g {
                        *g = d;
                    }
                })
                .or_insert(d);
            far.entry(part)
                .and_modify(|f| {
                    if d > *f {
                        *f = d;
                    }
                })
                .or_insert(d);
            for c in 0..3 {
                let v = detail.position[r * 3 + c];
                if v < lo[c] {
                    lo[c] = v;
                }
                if v > hi[c] {
                    hi[c] = v;
                }
            }
        }
    }
    if gap.len() < 2 {
        return none();
    }
    let touch = CAGE_FLOOR * hypot3(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]);
    let closest = gap.values().copied().fold(f64::INFINITY, f64::min);
    let mut relief = 0.0f64;
    for (&part, &g) in &gap {
        if g <= closest + touch {
            relief = relief.max(far[&part]);
        }
    }
    let strays: BTreeSet<i32> = gap
        .iter()
        .filter(|(_, &g)| g > relief + touch)
        .map(|(&p, _)| p)
        .collect();
    if strays.is_empty() {
        return none();
    }

    let tri_count = detail.indices.len() / 3;
    let mut stray = vec![0u8; tri_count];
    let mut tris_by_part: BTreeMap<i32, Vec<usize>> = BTreeMap::new();
    for &t in &solid {
        let part = find(&mut parent, vertex_of[detail.indices[t * 3] as usize]);
        if !strays.contains(&part) {
            continue;
        }
        stray[t] = 1;
        tris_by_part.entry(part).or_default().push(t);
    }

    let mut parts: Vec<(Vec<usize>, StrayPartFull)> = Vec::new();
    for (_, own) in tris_by_part {
        let mut faces_set: BTreeSet<i32> = BTreeSet::new();
        let mut part_gap = f64::INFINITY;
        let mut bmin = [f64::INFINITY; 3];
        let mut bmax = [f64::NEG_INFINITY; 3];
        for &t in &own {
            faces_set.insert(detail.triangle_face[t]);
            for k in 0..3 {
                let r = detail.indices[t * 3 + k] as usize;
                let d = distance(r);
                if d < part_gap {
                    part_gap = d;
                }
                for c in 0..3 {
                    let v = detail.position[r * 3 + c];
                    if v < bmin[c] {
                        bmin[c] = v;
                    }
                    if v > bmax[c] {
                        bmax[c] = v;
                    }
                }
            }
        }
        let faces: Vec<i32> = faces_set.into_iter().collect();
        parts.push((
            own,
            StrayPartFull {
                gap: part_gap,
                faces,
                bounds_min: bmin,
                bounds_max: bmax,
            },
        ));
    }
    parts.sort_by_key(|(_, info)| info.faces[0]);
    let mut stray_index = vec![-1i32; tri_count];
    for (i, (own, _)) in parts.iter().enumerate() {
        for &t in own {
            stray_index[t] = i as i32;
        }
    }
    let stray_gap = strays
        .iter()
        .map(|p| gap[p])
        .fold(f64::INFINITY, f64::min);
    HoveringResult {
        stray,
        stray_parts: strays.len(),
        stray_gap,
        stray_info: parts.into_iter().map(|(_, info)| info).collect(),
        stray_index,
    }
}

pub fn tiled_surface_full(
    surface: &BakeSurfaceFull,
    u: Option<Vec3>,
    v: Option<Vec3>,
) -> BakeSurfaceFull {
    let vertices = surface.position.len() / 3;
    let u_span: &[i32] = if u.is_some() { &[-1, 0, 1] } else { &[0] };
    let v_span: &[i32] = if v.is_some() { &[-1, 0, 1] } else { &[0] };
    let mut copies: Vec<(i32, i32)> = Vec::new();
    for &j in v_span {
        for &i in u_span {
            copies.push((i, j));
        }
    }
    let n = copies.len();
    let uv = u.unwrap_or([0.0, 0.0, 0.0]);
    let vv = v.unwrap_or([0.0, 0.0, 0.0]);
    let mut position = vec![0.0f64; vertices * 3 * n];
    let mut indices = vec![0u32; surface.indices.len() * n];
    for (k, &(i, j)) in copies.iter().enumerate() {
        let fi = i as f64;
        let fj = j as f64;
        for r in 0..vertices {
            for c in 0..3 {
                position[(k * vertices + r) * 3 + c] =
                    surface.position[r * 3 + c] + fi * uv[c] + fj * vv[c];
            }
        }
        let v_off = (k * vertices) as u32;
        let i_off = k * surface.indices.len();
        for x in 0..surface.indices.len() {
            indices[i_off + x] = surface.indices[x] + v_off;
        }
    }
    let repeat_f64 = |src: &[f64]| -> Vec<f64> {
        let mut out = Vec::with_capacity(src.len() * n);
        for _ in 0..n {
            out.extend_from_slice(src);
        }
        out
    };
    let repeat_i32 = |src: &[i32]| -> Vec<i32> {
        let mut out = Vec::with_capacity(src.len() * n);
        for _ in 0..n {
            out.extend_from_slice(src);
        }
        out
    };
    BakeSurfaceFull {
        position,
        normal: repeat_f64(&surface.normal),
        tangent: repeat_f64(&surface.tangent),
        uv: repeat_f64(&surface.uv),
        indices,
        vertex_corner: repeat_i32(&surface.vertex_corner),
        triangle_slot: repeat_i32(&surface.triangle_slot),
        triangle_face: repeat_i32(&surface.triangle_face),
    }
}

pub fn position_bounds_full(positions: &[f64], sphere: bool) -> (Vec3, Vec3) {
    let mut min = [f64::INFINITY; 3];
    let mut max = [f64::NEG_INFINITY; 3];
    for chunk in positions.chunks_exact(3) {
        for c in 0..3 {
            if chunk[c] < min[c] {
                min[c] = chunk[c];
            }
            if chunk[c] > max[c] {
                max[c] = chunk[c];
            }
        }
    }
    if !sphere {
        return (min, max);
    }
    let center = [
        (min[0] + max[0]) * 0.5,
        (min[1] + max[1]) * 0.5,
        (min[2] + max[2]) * 0.5,
    ];
    let radius = length(sub(max, min)) * 0.5;
    (
        [center[0] - radius, center[1] - radius, center[2] - radius],
        [center[0] + radius, center[1] + radius, center[2] + radius],
    )
}

pub fn diagonal_of_slices(slices: &[&[f64]]) -> f64 {
    let mut lo = [f64::INFINITY; 3];
    let mut hi = [f64::NEG_INFINITY; 3];
    for s in slices {
        for chunk in s.chunks_exact(3) {
            for c in 0..3 {
                if chunk[c] < lo[c] {
                    lo[c] = chunk[c];
                }
                if chunk[c] > hi[c] {
                    hi[c] = chunk[c];
                }
            }
        }
    }
    let mut sum = 0.0f64;
    for c in 0..3 {
        let d = hi[c] - lo[c];
        sum += d * d;
    }
    sum.sqrt()
}

fn joined_roots(indices: &[u32], key: &[i32]) -> Vec<i32> {
    let n = key.len();
    let mut parent: Vec<i32> = (0..n as i32).collect();
    let find = |parent: &mut [i32], mut i: i32| -> i32 {
        let mut r = i;
        while parent[r as usize] != r {
            r = parent[r as usize];
        }
        while parent[i as usize] != r {
            let next = parent[i as usize];
            parent[i as usize] = r;
            i = next;
        }
        r
    };
    let triangles = indices.len() / 3;
    for t in 0..triangles {
        let mut a = find(&mut parent, key[indices[t * 3] as usize]);
        for k in 1..3 {
            let b = find(&mut parent, key[indices[t * 3 + k] as usize]);
            if a != b {
                let hi = a.max(b);
                let lo = a.min(b);
                parent[hi as usize] = lo;
                a = lo;
            }
        }
    }
    (0..n)
        .map(|v| find(&mut parent, key[v]))
        .collect()
}

pub fn triangle_islands_full(surface: &BakeSurfaceFull) -> Vec<i32> {
    let v_count = surface.position.len() / 3;
    let key: Vec<i32> = (0..v_count as i32).collect();
    let roots = joined_roots(&surface.indices, &key);
    let triangles = surface.indices.len() / 3;
    (0..triangles)
        .map(|t| roots[surface.indices[t * 3] as usize])
        .collect()
}

pub fn uv_chart_roots_full(surface: &BakeSurfaceFull) -> Vec<i32> {
    let v_count = surface.position.len() / 3;
    let mut canonical: HashMap<(u64, u64, u64, u64, u64), i32> = HashMap::with_capacity(v_count);
    let mut corner = Vec::with_capacity(v_count);
    for v in 0..v_count {
        let k = (
            f64_key(surface.position[v * 3]),
            f64_key(surface.position[v * 3 + 1]),
            f64_key(surface.position[v * 3 + 2]),
            f64_key(surface.uv[v * 2]),
            f64_key(surface.uv[v * 2 + 1]),
        );
        let first = *canonical.entry(k).or_insert(v as i32);
        corner.push(first);
    }
    joined_roots(&surface.indices, &corner)
}

// ---- Additive finding log & cluster assembly (exact parity with bake-findings.ts) ----

type FindingKey = [i32; 7];

#[derive(Debug, Clone)]
pub struct FindingRow {
    pub key: FindingKey,
    pub count: f64,
    pub worst: f64,
    pub min: Vec3,
    pub max: Vec3,
}

pub struct FindingLogFull {
    rows: BTreeMap<FindingKey, FindingRow>,
    cell: f64,
}

impl FindingLogFull {
    pub fn new(diagonal: f64) -> Self {
        Self {
            rows: BTreeMap::new(),
            cell: diagonal / CELLS_PER_DIAGONAL,
        }
    }

    pub fn clip(
        &mut self,
        group: i32,
        kind: i32,
        p: Vec3,
        base_face: i32,
        detail_face: i32,
        excess: f64,
    ) {
        let cx = (p[0] / self.cell).floor() as i32;
        let cy = (p[1] / self.cell).floor() as i32;
        let cz = (p[2] / self.cell).floor() as i32;
        self.add([kind, group, cx, cy, cz, base_face, detail_face], excess, p);
    }

    pub fn miss(
        &mut self,
        group: i32,
        p: Vec3,
        base_face: i32,
        detail_face: i32,
        distance: f64,
    ) {
        let cx = (p[0] / self.cell).floor() as i32;
        let cy = (p[1] / self.cell).floor() as i32;
        let cz = (p[2] / self.cell).floor() as i32;
        self.add(
            [FINDING_MISS, group, cx, cy, cz, base_face, detail_face],
            distance,
            p,
        );
    }

    pub fn stray(&mut self, group: i32, part: i32, base_face: i32) {
        self.add(
            [FINDING_STRAY, group, part, 0, 0, base_face, -1],
            0.0,
            [0.0, 0.0, 0.0],
        );
    }

    fn add(&mut self, key: FindingKey, worst: f64, p: Vec3) {
        if let Some(row) = self.rows.get_mut(&key) {
            row.count += 1.0;
            if worst > row.worst {
                row.worst = worst;
            }
            for c in 0..3 {
                if p[c] < row.min[c] {
                    row.min[c] = p[c];
                }
                if p[c] > row.max[c] {
                    row.max[c] = p[c];
                }
            }
        } else {
            self.rows.insert(
                key,
                FindingRow {
                    key,
                    count: 1.0,
                    worst,
                    min: p,
                    max: p,
                },
            );
        }
    }

    pub fn drain_flat(&mut self) -> Vec<f64> {
        let mut out = Vec::with_capacity(self.rows.len() * FINDING_WIDTH);
        for row in self.rows.values() {
            for &k in &row.key {
                out.push(k as f64);
            }
            out.push(row.count);
            out.push(row.worst);
            out.extend_from_slice(&row.min);
            out.extend_from_slice(&row.max);
        }
        self.rows.clear();
        out
    }
}

pub fn merge_findings_full(parts: &[&[f64]]) -> Vec<FindingRow> {
    let mut merged: BTreeMap<FindingKey, FindingRow> = BTreeMap::new();
    for part in parts {
        for chunk in part.chunks_exact(FINDING_WIDTH) {
            let key: FindingKey = [
                chunk[0] as i32,
                chunk[1] as i32,
                chunk[2] as i32,
                chunk[3] as i32,
                chunk[4] as i32,
                chunk[5] as i32,
                chunk[6] as i32,
            ];
            let count = chunk[7];
            let worst = chunk[8];
            let min = [chunk[9], chunk[10], chunk[11]];
            let max = [chunk[12], chunk[13], chunk[14]];
            if let Some(into) = merged.get_mut(&key) {
                into.count += count;
                if worst > into.worst {
                    into.worst = worst;
                }
                for c in 0..3 {
                    if min[c] < into.min[c] {
                        into.min[c] = min[c];
                    }
                    if max[c] > into.max[c] {
                        into.max[c] = max[c];
                    }
                }
            } else {
                merged.insert(
                    key,
                    FindingRow {
                        key,
                        count,
                        worst,
                        min,
                        max,
                    },
                );
            }
        }
    }
    merged.into_values().collect()
}

fn listed(ids: impl Iterator<Item = i32>) -> (Vec<i32>, usize) {
    let set: BTreeSet<i32> = ids.collect();
    let count = set.len();
    let list: Vec<i32> = set.into_iter().take(BAKE_CLUSTER_FACES).collect();
    (list, count)
}

fn cell_components(rows: &[&FindingRow]) -> Vec<Vec<usize>> {
    let mut cell_of: BTreeMap<(i32, i32, i32), usize> = BTreeMap::new();
    let mut parent: Vec<usize> = Vec::new();
    for row in rows {
        let cell = (row.key[2], row.key[3], row.key[4]);
        if !cell_of.contains_key(&cell) {
            let id = parent.len();
            cell_of.insert(cell, id);
            parent.push(id);
        }
    }
    let find = |parent: &[usize], mut x: usize| -> usize {
        while parent[x] != x {
            x = parent[x];
        }
        x
    };
    let cells: Vec<((i32, i32, i32), usize)> = cell_of.iter().map(|(&c, &i)| (c, i)).collect();
    for &((x, y, z), a) in &cells {
        for dx in -1..=1 {
            for dy in -1..=1 {
                for dz in -1..=1 {
                    if let Some(&b) = cell_of.get(&(x + dx, y + dy, z + dz)) {
                        let ra = find(&parent, a);
                        let rb = find(&parent, b);
                        if ra != rb {
                            parent[rb] = ra;
                        }
                    }
                }
            }
        }
    }
    let mut by_root: BTreeMap<usize, Vec<usize>> = BTreeMap::new();
    for (i, row) in rows.iter().enumerate() {
        let root = find(&parent, cell_of[&(row.key[2], row.key[3], row.key[4])]);
        by_root.entry(root).or_default().push(i);
    }
    by_root.into_values().collect()
}

#[derive(Debug, Clone)]
pub struct BakeClipClusterFull {
    pub side: &'static str,
    pub samples: f64,
    pub worst: f64,
    pub min: Vec3,
    pub max: Vec3,
    pub base_faces: Vec<i32>,
    pub base_face_count: usize,
    pub detail_faces: Vec<i32>,
    pub detail_face_count: usize,
}

#[derive(Debug, Clone)]
pub struct BakeMissClusterFull {
    pub samples: f64,
    pub worst: f64,
    pub min: Vec3,
    pub max: Vec3,
    pub base_faces: Vec<i32>,
    pub base_face_count: usize,
    pub detail_faces: Vec<i32>,
    pub detail_face_count: usize,
}

#[derive(Debug, Clone)]
pub struct BakeStrayClusterFull {
    pub part: usize,
    pub samples: f64,
    pub gap: f64,
    pub min: Vec3,
    pub max: Vec3,
    pub base_faces: Vec<i32>,
    pub base_face_count: usize,
    pub detail_faces: Vec<i32>,
    pub detail_face_count: usize,
}

pub fn clip_clusters_full(merged: &[FindingRow], group: i32) -> Vec<BakeClipClusterFull> {
    let mut clusters = Vec::new();
    for kind in [FINDING_ABOVE, FINDING_BELOW] {
        let rows: Vec<&FindingRow> = merged
            .iter()
            .filter(|r| r.key[0] == kind && r.key[1] == group)
            .collect();
        for members in cell_components(&rows) {
            let mut min = [f64::INFINITY; 3];
            let mut max = [f64::NEG_INFINITY; 3];
            let mut samples = 0.0f64;
            let mut worst = f64::NEG_INFINITY;
            for &i in &members {
                let r = rows[i];
                samples += r.count;
                if r.worst > worst {
                    worst = r.worst;
                }
                for c in 0..3 {
                    if r.min[c] < min[c] {
                        min[c] = r.min[c];
                    }
                    if r.max[c] > max[c] {
                        max[c] = r.max[c];
                    }
                }
            }
            let (base_faces, base_face_count) = listed(members.iter().map(|&i| rows[i].key[5]));
            let (detail_faces, detail_face_count) = listed(members.iter().map(|&i| rows[i].key[6]));
            clusters.push(BakeClipClusterFull {
                side: if kind == FINDING_ABOVE { "above" } else { "below" },
                samples,
                worst,
                min,
                max,
                base_faces,
                base_face_count,
                detail_faces,
                detail_face_count,
            });
        }
    }
    clusters.sort_by(|a, b| {
        b.samples
            .total_cmp(&a.samples)
            .then_with(|| a.min[0].total_cmp(&b.min[0]))
            .then_with(|| a.min[1].total_cmp(&b.min[1]))
            .then_with(|| a.min[2].total_cmp(&b.min[2]))
            .then_with(|| a.side.cmp(b.side))
    });
    clusters
}

pub fn miss_clusters_full(merged: &[FindingRow], group: i32) -> Vec<BakeMissClusterFull> {
    let rows: Vec<&FindingRow> = merged
        .iter()
        .filter(|r| r.key[0] == FINDING_MISS && r.key[1] == group)
        .collect();
    let mut clusters: Vec<BakeMissClusterFull> = cell_components(&rows)
        .into_iter()
        .map(|members| {
            let mut min = [f64::INFINITY; 3];
            let mut max = [f64::NEG_INFINITY; 3];
            let mut samples = 0.0f64;
            let mut worst = f64::NEG_INFINITY;
            for &i in &members {
                let r = rows[i];
                samples += r.count;
                if r.worst > worst {
                    worst = r.worst;
                }
                for c in 0..3 {
                    if r.min[c] < min[c] {
                        min[c] = r.min[c];
                    }
                    if r.max[c] > max[c] {
                        max[c] = r.max[c];
                    }
                }
            }
            let (base_faces, base_face_count) = listed(members.iter().map(|&i| rows[i].key[5]));
            let (detail_faces, detail_face_count) = listed(members.iter().map(|&i| rows[i].key[6]));
            BakeMissClusterFull {
                samples,
                worst,
                min,
                max,
                base_faces,
                base_face_count,
                detail_faces,
                detail_face_count,
            }
        })
        .collect();
    clusters.sort_by(|a, b| {
        b.samples
            .total_cmp(&a.samples)
            .then_with(|| a.min[0].total_cmp(&b.min[0]))
            .then_with(|| a.min[1].total_cmp(&b.min[1]))
            .then_with(|| a.min[2].total_cmp(&b.min[2]))
    });
    clusters
}

pub fn stray_clusters_full(
    merged: &[FindingRow],
    group: i32,
    parts: &[StrayPartFull],
) -> Vec<BakeStrayClusterFull> {
    let mut clusters = Vec::new();
    for (part, info) in parts.iter().enumerate() {
        let rows: Vec<&FindingRow> = merged
            .iter()
            .filter(|r| r.key[0] == FINDING_STRAY && r.key[1] == group && r.key[2] == part as i32)
            .collect();
        if rows.is_empty() {
            continue;
        }
        let samples = rows.iter().fold(0.0, |acc, r| acc + r.count);
        let (base_faces, base_face_count) = listed(rows.iter().map(|r| r.key[5]));
        let (detail_faces, detail_face_count) = listed(info.faces.iter().copied());
        clusters.push(BakeStrayClusterFull {
            part,
            samples,
            gap: info.gap,
            min: info.bounds_min,
            max: info.bounds_max,
            base_faces,
            base_face_count,
            detail_faces,
            detail_face_count,
        });
    }
    clusters
}
