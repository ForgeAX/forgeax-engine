//! Full-contract semantic + measurement-driven UV seam planner (`uv.plan`)
//! matching `packages/modeling/src/seams.ts` and `packages/modeling/src/mirror-pairing.ts` 100%.

use std::collections::{BTreeSet, HashMap, HashSet};

use crate::dmath::{atan2, cos, hypot2};
use crate::mesh::geom::{dot, face_area, face_centroid, face_normal, length, sub, Vec3};
use crate::mesh::rewrite::flag_sharpness;
use crate::mesh::{CornerChannelKind, EditMesh, EDGE_SEAM, EDGE_SHARP, FACE_MIRRORED, NONE};
use crate::ops::bevel_full::BevelError;
use crate::query::export_mesh::compact_edit_mesh_with_names;
use crate::uv::fxem::{encode_fxem_dense, FxemNames};
use crate::uv::slim_full::overlap_pairs;
use crate::uv::sparse_full::WorkBudget;
use crate::uv::unwrap_full::{
    islands_of, measure_uv_full, metrics_of, run_unwrap_job_full, samples_of,
    uv_self_overlaps_full, IslandMetricsCore, PinMode, UnionFind, UnwrapJobParams, UnwrapMethod,
};

const PART: u8 = 0;
const PATCH: u8 = 1;
const FEATURE: u8 = 2;
const CURVATURE: u8 = 3;

const FORBID_COST: f64 = 1e6;
const AVOID_COST: f64 = 8.0;
const MIN_CUT_FACES: usize = 2;
const ABSORB_ROUNDS: usize = 3;
const MIN_DEFECT: f64 = 0.05;
const STRIP_ROLES: [&str; 2] = ["bevel", "corner"];
const MIN_WIDTH_FRACTION: f64 = 0.015;
const MERGE_ROUNDS: usize = 6;
const MAX_ELONGATION: f64 = 40.0;
const MERGE_CUTS: usize = 6;
const MERGE_TARGETS: usize = 3;
const MERGE_SLACK: f64 = 1.0;
const ARM_CELLS: usize = 6;
const ARM_LENGTH: f64 = 5.0;

pub type PlanSeamsError = BevelError;

#[derive(Debug, Clone, PartialEq)]
pub enum RespectSharp {
    Bool(bool),
    Flat,
    Smooth,
    AutoSmooth(f64),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PlanMirrorMode {
    Unique,
    Mirrored,
}

#[derive(Debug, Clone)]
pub struct PlanSeamsParams {
    /// Optional subset of face IDs. `None` plans all alive faces of the mesh.
    pub faces: Option<Vec<i32>>,
    pub mirror: PlanMirrorMode,
    pub hard_angle: f64,
    pub small_group: f64,
    pub max_stretch: f64,
    pub max_rounds: f64,
    pub slit_rounds: f64,
    pub material_borders: bool,
    pub tag_borders: bool,
    pub respect_sharp: RespectSharp,
    pub refine_slim: bool,
    pub min_width: Option<f64>,
    pub min_area: Option<f64>,
    pub max_length: Option<f64>,
    pub manual: bool,
    pub merge_marked: bool,
    pub force: Vec<i32>,
    pub forbid: Vec<i32>,
    pub avoid: Vec<i32>,
    pub avoid_cost: f64,
    pub tolerance: f64,
    pub budget: f64,
}

impl Default for PlanSeamsParams {
    fn default() -> Self {
        Self {
            faces: None,
            mirror: PlanMirrorMode::Unique,
            hard_angle: 75.0,
            small_group: 8.0,
            max_stretch: 1.6,
            max_rounds: 30.0,
            slit_rounds: 2.0,
            material_borders: true,
            tag_borders: true,
            respect_sharp: RespectSharp::Bool(false),
            refine_slim: false,
            min_width: None,
            min_area: None,
            max_length: None,
            manual: false,
            merge_marked: false,
            force: Vec::new(),
            forbid: Vec::new(),
            avoid: Vec::new(),
            avoid_cost: AVOID_COST,
            tolerance: 1e-5,
            budget: f64::INFINITY,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PlanSeamSources {
    pub part: usize,
    pub patch: usize,
    pub feature: usize,
    pub curvature: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PlanMirrorReport {
    pub pairs: usize,
    pub unpaired: Vec<i32>,
    pub asymmetric: Vec<i32>,
}

#[derive(Debug, Clone)]
pub struct PlanSeamsReport {
    pub planned: usize,
    pub seams: i64,
    pub semantic: i64,
    pub merged: usize,
    pub pruned: usize,
    pub cuts: usize,
    pub islands: usize,
    pub unresolved: usize,
    pub stuck: bool,
    pub stretch_linf: f64,
    pub thin: usize,
    pub sources: PlanSeamSources,
    pub mirror: Option<PlanMirrorReport>,
}

fn fmt_f64(v: f64) -> String {
    if v.is_finite() {
        format!("{v}")
    } else if v.is_infinite() {
        if v.is_sign_positive() {
            "\"Infinity\"".to_string()
        } else {
            "\"-Infinity\"".to_string()
        }
    } else {
        "\"NaN\"".to_string()
    }
}

fn invalid_arg(message: impl Into<String>, detail_json: String) -> PlanSeamsError {
    BevelError {
        code: "model-invalid-argument",
        message: message.into(),
        detail_json,
        hint: None,
    }
}

fn failed_precondition(message: impl Into<String>, detail_json: String) -> PlanSeamsError {
    BevelError {
        code: "model-precondition",
        message: message.into(),
        detail_json,
        hint: None,
    }
}

// =========================================================================
// Binary Min-Heap with Lower-ID Tie-Breaking (`distance-queue.ts`)
// =========================================================================

struct DistanceQueue {
    keys: Vec<f64>,
    ids: Vec<i32>,
}

impl DistanceQueue {
    fn new() -> Self {
        Self {
            keys: Vec::new(),
            ids: Vec::new(),
        }
    }

    #[inline]
    fn is_empty(&self) -> bool {
        self.keys.is_empty()
    }

    #[inline]
    fn minimum(&self) -> f64 {
        self.keys[0]
    }

    #[inline]
    fn precedes(a: f64, a_id: i32, b: f64, b_id: i32) -> bool {
        a < b || (a == b && a_id < b_id)
    }

    fn push(&mut self, key: f64, id: i32) {
        let mut i = self.keys.len();
        self.keys.push(key);
        self.ids.push(id);
        while i > 0 {
            let parent = (i - 1) >> 1;
            let pk = self.keys[parent];
            let pid = self.ids[parent];
            if !Self::precedes(key, id, pk, pid) {
                break;
            }
            self.keys[i] = pk;
            self.ids[i] = pid;
            i = parent;
        }
        self.keys[i] = key;
        self.ids[i] = id;
    }

    fn pop(&mut self) -> i32 {
        let first = self.ids[0];
        let key = self.keys.pop().unwrap();
        let id = self.ids.pop().unwrap();
        if self.keys.is_empty() {
            return first;
        }
        let n = self.keys.len();
        let mut i = 0;
        loop {
            let left = 2 * i + 1;
            if left >= n {
                break;
            }
            let right = left + 1;
            let child = if right < n
                && Self::precedes(self.keys[right], self.ids[right], self.keys[left], self.ids[left])
            {
                right
            } else {
                left
            };
            let ck = self.keys[child];
            let cid = self.ids[child];
            if !Self::precedes(ck, cid, key, id) {
                break;
            }
            self.keys[i] = ck;
            self.ids[i] = cid;
            i = child;
        }
        self.keys[i] = key;
        self.ids[i] = id;
        first
    }
}

// =========================================================================
// Mirror Pairing (`mirror-pairing.ts`)
// =========================================================================

pub struct MirrorPairsFull {
    /// Flagged copy face -> `(partner_face, axis)` where `axis` is `0 | 1 | 2`.
    pub partner: HashMap<i32, (i32, usize)>,
    /// Flagged faces of the set that reflect no unflagged face of the set (sorted ascending).
    pub unpaired: Vec<i32>,
    /// Paired copy faces whose material slot or tag set differs from their partner's (sorted ascending).
    pub asymmetric: Vec<i32>,
    images: [HashMap<i32, i32>; 3],
}

impl MirrorPairsFull {
    pub fn image(&self, axis: usize, vertex: i32) -> Option<i32> {
        self.images[axis].get(&vertex).copied()
    }

    pub fn edge_image(&self, mesh: &EditMesh, half: i32) -> Option<i32> {
        let f = mesh.h_face[half as usize];
        let &(_partner_face, axis) = self.partner.get(&f)?;
        let a = self.image(axis, mesh.h_vert[half as usize])?;
        let b = self.image(axis, mesh.h_vert[mesh.h_next[half as usize] as usize])?;
        let twin = mesh.find_half(b, a);
        if twin == NONE {
            None
        } else {
            Some(twin >> 1)
        }
    }
}

fn same_tags(mesh: &EditMesh, f: i32, g: i32) -> bool {
    let tw = mesh.tag_words;
    let fb = (f as usize) * tw;
    let gb = (g as usize) * tw;
    for w in 0..tw {
        if mesh.f_tags[fb + w] != mesh.f_tags[gb + w] {
            return false;
        }
    }
    true
}

/// Exact position-based mirror pairing matching `packages/modeling/src/mirror-pairing.ts`.
pub fn compute_mirror_pairs_full(
    mesh: &EditMesh,
    faces: &[i32],
    tolerance: f64,
) -> MirrorPairsFull {
    let in_set: HashSet<i32> = faces.iter().copied().collect();
    let flagged = |f: i32| (mesh.f_flags[f as usize] & FACE_MIRRORED) != 0;
    let mut copies: Vec<i32> = faces.iter().copied().filter(|&f| flagged(f)).collect();
    copies.sort_unstable();

    let mut partner: HashMap<i32, (i32, usize)> = HashMap::new();
    let mut unpaired: Vec<i32> = Vec::new();
    let mut asymmetric: Vec<i32> = Vec::new();
    let mut images: [HashMap<i32, i32>; 3] = [HashMap::new(), HashMap::new(), HashMap::new()];
    if copies.is_empty() {
        return MirrorPairsFull {
            partner,
            unpaired,
            asymmetric,
            images,
        };
    }

    let cell = 2.0 * tolerance.max(1e-12);
    let cell_of = |x: f64| (x / cell).floor() as i64;
    let mut buckets: HashMap<(i64, i64, i64), Vec<i32>> = HashMap::new();
    let mut seen: HashSet<i32> = HashSet::new();
    for &f in faces {
        if flagged(f) {
            continue;
        }
        for v in mesh.face_vertices(f) {
            if !seen.insert(v) {
                continue;
            }
            let p = mesh.position(v);
            buckets
                .entry((cell_of(p[0]), cell_of(p[1]), cell_of(p[2])))
                .or_default()
                .push(v);
        }
    }

    let mut memo: [HashMap<i32, Option<i32>>; 3] = [HashMap::new(), HashMap::new(), HashMap::new()];
    let mut get_image = |axis: usize, vertex: i32| -> Option<i32> {
        if let Some(&cached) = memo[axis].get(&vertex) {
            return cached;
        }
        let mut p = mesh.position(vertex);
        p[axis] = -p[axis];
        let cx = cell_of(p[0]);
        let cy = cell_of(p[1]);
        let cz = cell_of(p[2]);
        let mut best: Option<i32> = None;
        let mut best_dist = f64::INFINITY;
        for i in -1..=1 {
            for j in -1..=1 {
                for k in -1..=1 {
                    if let Some(list) = buckets.get(&(cx + i, cy + j, cz + k)) {
                        for &v in list {
                            let q = mesh.position(v);
                            let d = (q[0] - p[0])
                                .abs()
                                .max((q[1] - p[1]).abs())
                                .max((q[2] - p[2]).abs());
                            if d <= tolerance
                                && (d < best_dist || (d == best_dist && best.is_none_or(|b| v < b)))
                            {
                                best = Some(v);
                                best_dist = d;
                            }
                        }
                    }
                }
            }
        }
        memo[axis].insert(vertex, best);
        if let Some(b) = best {
            images[axis].insert(vertex, b);
        }
        best
    };

    for f in copies {
        let lp = mesh.face_vertices(f);
        let mut found: Option<(i32, usize)> = None;
        for axis in 0..3 {
            let mut imgs = Vec::with_capacity(lp.len());
            let mut all_some = true;
            for &v in &lp {
                if let Some(im) = get_image(axis, v) {
                    imgs.push(im);
                } else {
                    all_some = false;
                    break;
                }
            }
            if !all_some {
                continue;
            }
            for i in 0..lp.len() {
                if found.is_some() {
                    break;
                }
                let half = mesh.find_half(imgs[(i + 1) % lp.len()], imgs[i]);
                if half == NONE {
                    continue;
                }
                let g = mesh.h_face[half as usize];
                if g == NONE || g == f || !in_set.contains(&g) || flagged(g) {
                    continue;
                }
                let members: HashSet<i32> = mesh.face_vertices(g).into_iter().collect();
                if members.len() != lp.len() || !imgs.iter().all(|v| members.contains(v)) {
                    continue;
                }
                found = Some((g, axis));
            }
            if found.is_some() {
                break;
            }
        }
        match found {
            None => unpaired.push(f),
            Some((g, axis)) => {
                partner.insert(f, (g, axis));
                if mesh.f_material[f as usize] != mesh.f_material[g as usize]
                    || !same_tags(mesh, f, g)
                {
                    asymmetric.push(f);
                }
            }
        }
    }

    MirrorPairsFull {
        partner,
        unpaired,
        asymmetric,
        images,
    }
}

/// Copy corner values from unflagged partners to paired mirrored copies, shifted right in U
/// so copies keep their own island until `uv.pack({ stack: 'mirrored' })`.
pub fn copy_paired_corners(
    mesh: &mut EditMesh,
    pairs: &MirrorPairsFull,
    faces: &[i32],
    channel: CornerChannelKind,
) {
    let mut lo = f64::INFINITY;
    let mut hi = f64::NEG_INFINITY;
    for &f in faces {
        for h in mesh.face_halves(f) {
            if let Some(val) = mesh.corner(channel, h) {
                let u = val[0] as f64;
                if u < lo {
                    lo = u;
                }
                if u > hi {
                    hi = u;
                }
            }
        }
    }
    let shift = if hi >= lo { hi - lo + 1.0 } else { 1.0 };
    let mut entries: Vec<(i32, i32, usize)> = pairs
        .partner
        .iter()
        .map(|(&c, &(pf, ax))| (c, pf, ax))
        .collect();
    entries.sort_unstable_by_key(|&(c, _, _)| c);
    for (copy, partner_face, axis) in entries {
        let source = mesh.face_halves(partner_face);
        let copy_halves = mesh.face_halves(copy);
        for h in copy_halves {
            let Some(img) = pairs.image(axis, mesh.h_vert[h as usize]) else {
                continue;
            };
            let twin = source.iter().copied().find(|&s| mesh.h_vert[s as usize] == img);
            let Some(val) = twin.and_then(|s| mesh.corner(channel, s)) else {
                continue;
            };
            let u = ((val[0] as f64) + shift) as f32;
            let v = val[1];
            mesh.set_corner(channel, h, &[u, v]);
        }
    }
}

// =========================================================================
// Internal Seam Planner Helpers
// =========================================================================

#[inline]
fn faces_of_raw(mesh: &EditMesh, e: i32) -> [i32; 2] {
    [mesh.h_face[(e * 2) as usize], mesh.h_face[(e * 2 + 1) as usize]]
}

fn is_edge_sharp(
    mesh: &EditMesh,
    e: i32,
    f: i32,
    g: i32,
    respect_sharp: &RespectSharp,
    normal: &[Vec3],
) -> bool {
    let flags = mesh.e_flags[e as usize];
    match *respect_sharp {
        RespectSharp::Bool(false) => false,
        RespectSharp::Bool(true) => (flags & EDGE_SHARP) != 0,
        RespectSharp::Flat => true,
        RespectSharp::Smooth => flag_sharpness(flags, true).is_infinite(),
        RespectSharp::AutoSmooth(angle) => {
            if flag_sharpness(flags, true).is_infinite() {
                return true;
            }
            let cosine = dot(normal[f as usize], normal[g as usize]);
            cosine < cos((angle * std::f64::consts::PI) / 180.0) - 1e-12
        }
    }
}

fn strip_anchors(
    mesh: &EditMesh,
    faces: &[i32],
    in_plan: &HashSet<i32>,
    normal: &[Vec3],
) -> Vec<Vec3> {
    let fhw = mesh.face_high_water.max(0) as usize;
    let mut strip = HashSet::new();
    for role in STRIP_ROLES {
        if let Some(r) = mesh.role_names.iter().position(|n| n == role) {
            let ri = r as i32;
            for &f in faces {
                if mesh.f_role[f as usize] == ri {
                    strip.insert(f);
                }
            }
        }
    }
    let mut anchor = vec![[0.0; 3]; fhw];
    let mut has_anchor = vec![false; fhw];
    let mut frontier: Vec<i32> = Vec::new();
    for &f in faces {
        if !strip.contains(&f) {
            anchor[f as usize] = normal[f as usize];
            has_anchor[f as usize] = true;
            frontier.push(f);
        }
    }
    while !frontier.is_empty() {
        let mut next: Vec<i32> = Vec::new();
        for f in frontier {
            for h in mesh.face_halves(f) {
                let g = mesh.h_face[(h ^ 1) as usize];
                if g == NONE || !in_plan.contains(&g) || has_anchor[g as usize] {
                    continue;
                }
                anchor[g as usize] = anchor[f as usize];
                has_anchor[g as usize] = true;
                next.push(g);
            }
        }
        frontier = next;
    }
    for &f in faces {
        if !has_anchor[f as usize] {
            anchor[f as usize] = normal[f as usize];
        }
    }
    anchor
}

struct PlanIsland {
    faces: Vec<i32>,
}

fn islands_of_plan(mesh: &EditMesh, faces: &[i32], interior: &[i32]) -> Vec<PlanIsland> {
    let fhw = mesh.face_high_water.max(0) as usize;
    let mut groups = UnionFind::new(fhw);
    for &e in interior {
        if (mesh.e_flags[e as usize] & EDGE_SEAM) == 0 {
            let [f, g] = faces_of_raw(mesh, e);
            groups.union(f as usize, g as usize);
        }
    }
    let mut root_to_idx: HashMap<usize, usize> = HashMap::new();
    let mut out: Vec<PlanIsland> = Vec::new();
    for &f in faces {
        let r = groups.find(f as usize);
        if let Some(&idx) = root_to_idx.get(&r) {
            out[idx].faces.push(f);
        } else {
            let idx = out.len();
            root_to_idx.insert(r, idx);
            out.push(PlanIsland { faces: vec![f] });
        }
    }
    out
}

fn unwrap_faces_in_place(
    mesh: &mut EditMesh,
    dirty: &[i32],
    refine_slim: bool,
    work: &mut WorkBudget,
) -> Result<(), PlanSeamsError> {
    if dirty.is_empty() {
        return Ok(());
    }
    let default_empty = [String::new()];
    let default_mat = ["Default".to_string()];
    let mut compacted = if dirty.len() == mesh.face_count() {
        compact_edit_mesh_with_names(mesh, &[], &default_empty, &default_empty, &default_mat)
    } else {
        let dirty_set: HashSet<i32> = dirty.iter().copied().collect();
        let mut sub = mesh.clone();
        for f in mesh.faces() {
            if !dirty_set.contains(&f) {
                sub.remove_face(f);
            }
        }
        compact_edit_mesh_with_names(&sub, &[], &default_empty, &default_empty, &default_mat)
    };
    for fl in &mut compacted.mesh.e_flags {
        *fl &= EDGE_SEAM;
    }
    let names = FxemNames::from_mesh(&compacted.mesh);
    let fxem = encode_fxem_dense(&compacted.mesh, &names);
    let unwrap_params = UnwrapJobParams {
        method: UnwrapMethod::Lscm,
        pins: PinMode::Boundary,
        tolerance: 1e-9,
        max_iterations: None,
        start_expmap: false,
        refine_slim,
    };
    let out = run_unwrap_job_full(&fxem, &unwrap_params, work)?;
    let cfaces = compacted.mesh.faces();
    let mut off = 0usize;
    for cf in cfaces {
        for ch in compacted.mesh.face_halves(cf) {
            if off + 8 > out.corner_uvs.len() {
                break;
            }
            let u = f32::from_le_bytes([
                out.corner_uvs[off],
                out.corner_uvs[off + 1],
                out.corner_uvs[off + 2],
                out.corner_uvs[off + 3],
            ]);
            let v = f32::from_le_bytes([
                out.corner_uvs[off + 4],
                out.corner_uvs[off + 5],
                out.corner_uvs[off + 6],
                out.corner_uvs[off + 7],
            ]);
            off += 8;
            if let Some(&orig_h) = compacted.corner_map.get(ch as usize) {
                if orig_h != u32::MAX {
                    mesh.set_corner(CornerChannelKind::Uv0, orig_h as i32, &[u, v]);
                }
            }
        }
    }
    Ok(())
}

struct MeasureAndOverlaps {
    face_island: Vec<i32>,
    islands: Vec<IslandMetricsCore>,
    stretch_linf: f64,
    overlaps: Vec<usize>,
}

fn measure_and_overlaps(
    mesh: &EditMesh,
    faces: &[i32],
) -> Result<MeasureAndOverlaps, PlanSeamsError> {
    if faces.is_empty() {
        return Ok(MeasureAndOverlaps {
            face_island: vec![NONE; mesh.face_high_water.max(0) as usize],
            islands: Vec::new(),
            stretch_linf: 0.0,
            overlaps: Vec::new(),
        });
    }
    let all_have_uv = faces.len() == mesh.face_count()
        || mesh
            .faces()
            .into_iter()
            .all(|f| mesh.face_halves(f).into_iter().all(|h| mesh.corner(CornerChannelKind::Uv0, h).is_some()));
    if all_have_uv {
        let measured = measure_uv_full(mesh, CornerChannelKind::Uv0)?;
        let folded = uv_self_overlaps_full(mesh, CornerChannelKind::Uv0)?;
        return Ok(MeasureAndOverlaps {
            face_island: measured.face_island,
            islands: measured.islands.into_iter().map(|(_, c)| c).collect(),
            stretch_linf: measured.stretch_linf,
            overlaps: folded,
        });
    }
    // Subset fallback when faces outside `faces` do not carry uv0 yet.
    let mut work = WorkBudget::unlimited();
    let same = |a: i32, b: i32| -> bool {
        let x = mesh.corner(CornerChannelKind::Uv0, a).unwrap();
        let y = mesh.corner(CornerChannelKind::Uv0, b).unwrap();
        x[0] == y[0] && x[1] == y[1]
    };
    let found = islands_of(
        mesh,
        |h| {
            let t = h ^ 1;
            same(h, mesh.h_next[t as usize]) && same(mesh.h_next[h as usize], t)
        },
        &mut work,
        Some(faces),
    )?;
    let mut islands = Vec::with_capacity(found.islands.len());
    let mut overlaps = Vec::with_capacity(found.islands.len());
    let mut stretch_linf = 0.0f64;
    for island in &found.islands {
        let mut uv = vec![[0.0, 0.0]; island.vertex_of.len()];
        let mut flat = vec![0.0; island.vertex_of.len() * 2];
        for (&h, &k) in &island.element {
            let v = mesh.corner(CornerChannelKind::Uv0, h).unwrap();
            uv[k] = [v[0] as f64, v[1] as f64];
            flat[2 * k] = v[0] as f64;
            flat[2 * k + 1] = v[1] as f64;
        }
        let s = samples_of(mesh, island, &uv);
        let core = metrics_of(&s);
        stretch_linf = stretch_linf.max(core.stretch_linf);
        islands.push(core);
        overlaps.push(overlap_pairs(&island.triangles, &flat));
    }
    Ok(MeasureAndOverlaps {
        face_island: found.face_island,
        islands,
        stretch_linf,
        overlaps,
    })
}

struct PlanGraph<'a> {
    normal: &'a [Vec3],
    vertex_edges: &'a [Vec<i32>],
    edges: &'a [i32],
    forbid: &'a HashSet<i32>,
    avoid: &'a HashSet<i32>,
    avoid_cost: f64,
    cos_crease: f64,
}

impl<'a> PlanGraph<'a> {
    #[inline]
    fn edge_length(&self, mesh: &EditMesh, e: i32) -> f64 {
        let [a, b] = mesh.edge_vertices(e);
        length(sub(mesh.position(a), mesh.position(b)))
    }

    #[inline]
    fn other(&self, mesh: &EditMesh, e: i32, v: i32) -> i32 {
        let [a, b] = mesh.edge_vertices(e);
        if a == v {
            b
        } else {
            a
        }
    }

    fn cut_cost(&self, mesh: &EditMesh, e: i32) -> f64 {
        let [f, g] = faces_of_raw(mesh, e);
        let c = dot(self.normal[f as usize], self.normal[g as usize]);
        let flat = ((c - self.cos_crease) / (1.0 - self.cos_crease)).clamp(0.0, 1.0);
        let factor = if self.forbid.contains(&e) {
            FORBID_COST
        } else if self.avoid.contains(&e) {
            self.avoid_cost
        } else {
            1.0
        };
        self.edge_length(mesh, e) * (1.0 + 4.0 * flat) * factor
    }

    fn shortest(
        &self,
        mesh: &EditMesh,
        sources: &[i32],
        targets: &HashSet<i32>,
        allowed: &HashSet<i32>,
    ) -> Vec<i32> {
        let mut dist: HashMap<i32, f64> = HashMap::new();
        let mut via: HashMap<i32, (i32, i32)> = HashMap::new();
        let mut heap = DistanceQueue::new();
        for &s in sources {
            dist.insert(s, 0.0);
            heap.push(0.0, s);
        }
        let mut hit = NONE;
        while !heap.is_empty() {
            let d = heap.minimum();
            let v = heap.pop();
            if d > dist[&v] {
                continue;
            }
            if targets.contains(&v) && d > 0.0 {
                hit = v;
                break;
            }
            for &e in &self.vertex_edges[v as usize] {
                if !allowed.contains(&e) {
                    continue;
                }
                let w = self.other(mesh, e, v);
                let nd = d + self.cut_cost(mesh, e);
                if nd < dist.get(&w).copied().unwrap_or(f64::INFINITY) {
                    dist.insert(w, nd);
                    via.insert(w, (v, e));
                    heap.push(nd, w);
                }
            }
        }
        let mut path = Vec::new();
        let mut v = hit;
        while v != NONE {
            let Some(&(p, e)) = via.get(&v) else {
                break;
            };
            path.push(e);
            v = p;
        }
        path
    }

    fn cone_vertex(&self, mesh: &EditMesh, island: &PlanIsland, boundary: &HashSet<i32>) -> i32 {
        let mut order: Vec<i32> = Vec::new();
        let mut sum: HashMap<i32, f64> = HashMap::new();
        for &f in &island.faces {
            let vs = mesh.face_vertices(f);
            let pts: Vec<Vec3> = vs.iter().map(|&v| mesh.position(v)).collect();
            let n = vs.len();
            for i in 0..n {
                let prev = pts[(i + n - 1) % n];
                let here = pts[i];
                let next = pts[(i + 1) % n];
                let a = sub(prev, here);
                let b = sub(next, here);
                let cx = a[1] * b[2] - a[2] * b[1];
                let cy = a[2] * b[0] - a[0] * b[2];
                let cz = a[0] * b[1] - a[1] * b[0];
                let angle = atan2(length([cx, cy, cz]), dot(a, b));
                let v = vs[i];
                sum.entry(v)
                    .and_modify(|s| *s += angle)
                    .or_insert_with(|| {
                        order.push(v);
                        angle
                    });
            }
        }
        let mut best = MIN_DEFECT;
        let mut found = NONE;
        for v in order {
            if boundary.contains(&v) {
                continue;
            }
            let defect = (2.0 * std::f64::consts::PI - sum[&v]).abs();
            if defect > best {
                best = defect;
                found = v;
            }
        }
        found
    }

    fn tree_cotree(
        &self,
        mesh: &EditMesh,
        island: &PlanIsland,
        boundary_order: &[i32],
        inner: &HashSet<i32>,
    ) -> Vec<i32> {
        let mut dist: HashMap<i32, f64> = HashMap::new();
        let mut parent: HashMap<i32, (i32, i32)> = HashMap::new();
        let mut heap = DistanceQueue::new();
        for &v in boundary_order {
            dist.insert(v, 0.0);
            heap.push(0.0, v);
        }
        while !heap.is_empty() {
            let d = heap.minimum();
            let v = heap.pop();
            if d > dist[&v] {
                continue;
            }
            for &e in &self.vertex_edges[v as usize] {
                if !inner.contains(&e) {
                    continue;
                }
                let w = self.other(mesh, e, v);
                let nd = d + self.cut_cost(mesh, e);
                if nd < dist.get(&w).copied().unwrap_or(f64::INFINITY) {
                    dist.insert(w, nd);
                    parent.insert(w, (v, e));
                    heap.push(nd, w);
                }
            }
        }
        let tree: HashSet<i32> = parent.values().map(|&(_, e)| e).collect();
        let mut seen: HashSet<i32> = HashSet::new();
        let start_f = island.faces[0];
        seen.insert(start_f);
        let mut cotree: HashSet<i32> = HashSet::new();
        let mut dual = DistanceQueue::new();
        let push = |dual: &mut DistanceQueue, f: i32| {
            for h in mesh.face_halves(f) {
                let e = h >> 1;
                if inner.contains(&e) && !tree.contains(&e) {
                    dual.push(-self.cut_cost(mesh, e), h);
                }
            }
        };
        push(&mut dual, start_f);
        while !dual.is_empty() {
            let h = dual.pop();
            let to = mesh.h_face[(h ^ 1) as usize];
            if !seen.insert(to) {
                continue;
            }
            cotree.insert(h >> 1);
            push(&mut dual, to);
        }
        let mut out_set: HashSet<i32> = HashSet::new();
        let mut out_vec: Vec<i32> = Vec::new();
        let mut done: HashSet<i32> = HashSet::new();
        let mut inner_sorted: Vec<i32> = inner.iter().copied().collect();
        inner_sorted.sort_unstable();
        for e in inner_sorted {
            if tree.contains(&e) || cotree.contains(&e) {
                continue;
            }
            if out_set.insert(e) {
                out_vec.push(e);
            }
            for mut v in mesh.edge_vertices(e) {
                while let Some(&(p, te)) = parent.get(&v) {
                    if !done.insert(v) {
                        break;
                    }
                    if out_set.insert(te) {
                        out_vec.push(te);
                    }
                    v = p;
                }
            }
        }
        out_vec
    }

    fn cut_open(&self, mesh: &EditMesh, island: &PlanIsland) -> Vec<i32> {
        let members: HashSet<i32> = island.faces.iter().copied().collect();
        let mut inner: HashSet<i32> = HashSet::new();
        let mut boundary: HashSet<i32> = HashSet::new();
        let mut boundary_order: Vec<i32> = Vec::new();
        let mut loop_edges: Vec<i32> = Vec::new();
        for &e in self.edges {
            let [f1, f2] = faces_of_raw(mesh, e);
            let m1 = f1 != NONE && members.contains(&f1);
            let m2 = f2 != NONE && members.contains(&f2);
            if !m1 && !m2 {
                continue;
            }
            if m1 && m2 && (mesh.e_flags[e as usize] & EDGE_SEAM) == 0 {
                inner.insert(e);
            } else {
                loop_edges.push(e);
                for v in mesh.edge_vertices(e) {
                    if boundary.insert(v) {
                        boundary_order.push(v);
                    }
                }
            }
        }
        let mut loops = UnionFind::new(mesh.vertex_high_water.max(0) as usize);
        for e in loop_edges {
            let [a, b] = mesh.edge_vertices(e);
            loops.union(a as usize, b as usize);
        }
        let mut loop_roots: HashSet<usize> = HashSet::new();
        for &v in &boundary_order {
            loop_roots.insert(loops.find(v as usize));
        }
        let raw = if loop_roots.len() <= 1 {
            let cone = self.cone_vertex(mesh, island, &boundary);
            if cone == NONE {
                Vec::new()
            } else {
                self.shortest(mesh, &[cone], &boundary, &inner)
            }
        } else {
            self.tree_cotree(mesh, island, &boundary_order, &inner)
        };
        raw.into_iter().filter(|e| !self.forbid.contains(e)).collect()
    }

    fn spine(
        &self,
        mesh: &EditMesh,
        island: &PlanIsland,
    ) -> (HashMap<i32, Vec<(i32, i32)>>, HashMap<i32, f64>, HashMap<i32, f64>, f64) {
        let members: HashSet<i32> = island.faces.iter().copied().collect();
        let mut centroid: HashMap<i32, Vec3> = HashMap::with_capacity(island.faces.len());
        let mut adj: HashMap<i32, Vec<(i32, i32)>> = HashMap::with_capacity(island.faces.len());
        for &f in &island.faces {
            centroid.insert(f, face_centroid(mesh, f));
            let mut nbs = Vec::new();
            for h in mesh.face_halves(f) {
                let g = mesh.h_face[(h ^ 1) as usize];
                let e = h >> 1;
                if g != NONE && members.contains(&g) && (mesh.e_flags[e as usize] & EDGE_SEAM) == 0 {
                    nbs.push((g, e));
                }
            }
            adj.insert(f, nbs);
        }
        let geodesic = |source: i32| -> HashMap<i32, f64> {
            let mut dist: HashMap<i32, f64> = HashMap::new();
            dist.insert(source, 0.0);
            let mut heap = DistanceQueue::new();
            heap.push(0.0, source);
            while !heap.is_empty() {
                let d = heap.minimum();
                let f = heap.pop();
                if d > dist[&f] {
                    continue;
                }
                let cf = centroid[&f];
                for &(g, _) in &adj[&f] {
                    let nd = d + length(sub(cf, centroid[&g]));
                    if nd < dist.get(&g).copied().unwrap_or(f64::INFINITY) {
                        dist.insert(g, nd);
                        heap.push(nd, g);
                    }
                }
            }
            dist
        };
        let farthest = |dist: &HashMap<i32, f64>| -> i32 {
            let mut entries: Vec<(i32, f64)> = dist.iter().map(|(&f, &d)| (f, d)).collect();
            entries.sort_unstable_by_key(|&(f, _)| f);
            let mut best = -1.0f64;
            let mut at = island.faces[0];
            for (f, d) in entries {
                if d > best {
                    best = d;
                    at = f;
                }
            }
            at
        };
        let a = farthest(&geodesic(island.faces[0]));
        let from_a = geodesic(a);
        let b = farthest(&from_a);
        let from_b = geodesic(b);
        let len = from_a.get(&b).copied().unwrap_or(0.0);
        (adj, from_a, from_b, len)
    }

    fn too_long(&self, mesh: &EditMesh, island: &PlanIsland, max_length: f64) -> bool {
        max_length < f64::INFINITY
            && island.faces.len() > MIN_CUT_FACES
            && self.spine(mesh, island).3 > max_length
    }

    fn bisect(&self, mesh: &EditMesh, island: &PlanIsland) -> Vec<i32> {
        let (adj, from_a, from_b, _) = self.spine(mesh, island);
        let near_a = |f: i32| {
            from_a.get(&f).copied().unwrap_or(f64::INFINITY)
                <= from_b.get(&f).copied().unwrap_or(f64::INFINITY)
        };
        let mut cut = Vec::new();
        for &f in &island.faces {
            for &(g, e) in &adj[&f] {
                if f < g && near_a(f) != near_a(g) && !self.forbid.contains(&e) {
                    cut.push(e);
                }
            }
        }
        cut
    }
}

fn unwraps_well(
    mesh: &mut EditMesh,
    fs: &[i32],
    all_faces: &[i32],
    limit: f64,
    refine_slim: bool,
    work: &mut WorkBudget,
) -> Result<bool, PlanSeamsError> {
    unwrap_faces_in_place(mesh, fs, refine_slim, work)?;
    let mo = measure_and_overlaps(mesh, all_faces)?;
    for &f in fs {
        let id = mo.face_island[f as usize];
        if id < 0 {
            return Ok(false);
        }
        let idu = id as usize;
        let Some(m) = mo.islands.get(idu) else {
            return Ok(false);
        };
        if !(m.stretch_linf <= limit)
            || m.flipped > 0
            || m.zero_area > 0
            || mo.overlaps.get(idu).copied().unwrap_or(0) > 0
        {
            return Ok(false);
        }
    }
    Ok(true)
}

fn arms_of(mesh: &EditMesh, island: &PlanIsland, min_width: f64) -> Vec<Vec<i32>> {
    let mut tris: Vec<[[f64; 2]; 3]> = Vec::new();
    let mut a3 = 0.0;
    let mut auv = 0.0;
    let mut centers: HashMap<i32, [f64; 2]> = HashMap::with_capacity(island.faces.len());
    for &f in &island.faces {
        a3 += face_area(mesh, f);
        let halves = mesh.face_halves(f);
        if halves.len() < 3 {
            continue;
        }
        let mut uvs: Vec<[f64; 2]> = Vec::with_capacity(halves.len());
        let mut su = 0.0;
        let mut sv = 0.0;
        for &h in &halves {
            let Some(c) = mesh.corner(CornerChannelKind::Uv0, h) else {
                return Vec::new();
            };
            let pt = [c[0] as f64, c[1] as f64];
            su += pt[0];
            sv += pt[1];
            uvs.push(pt);
        }
        centers.insert(f, [su / (uvs.len() as f64), sv / (uvs.len() as f64)]);
        let first = uvs[0];
        for k in 1..(uvs.len() - 1) {
            let b = uvs[k];
            let c = uvs[k + 1];
            tris.push([first, b, c]);
            auv += ((b[0] - first[0]) * (c[1] - first[1]) - (c[0] - first[0]) * (b[1] - first[1])).abs() * 0.5;
        }
    }
    if !(auv > 0.0) || !(a3 > 0.0) {
        return Vec::new();
    }
    let scale = (a3 / auv).sqrt();
    let mut u0 = f64::INFINITY;
    let mut v0 = f64::INFINITY;
    let mut u1 = f64::NEG_INFINITY;
    let mut v1 = f64::NEG_INFINITY;
    for t in &tris {
        for q in t {
            u0 = u0.min(q[0]);
            v0 = v0.min(q[1]);
            u1 = u1.max(q[0]);
            v1 = v1.max(q[1]);
        }
    }
    let radius = ARM_CELLS / 2;
    let h = min_width / (ARM_CELLS as f64) / scale;
    if !(h > 0.0) || !h.is_finite() {
        return Vec::new();
    }
    let nx = ((u1 - u0) / h).ceil() as usize + 2 * radius + 1;
    let ny = ((v1 - v0) / h).ceil() as usize + 2 * radius + 1;
    if nx.saturating_mul(ny) > 4_000_000 {
        return Vec::new();
    }
    let mut grid = vec![0u8; nx * ny];
    for &[a, b, c] in &tris {
        let i_lo = (((a[0].min(b[0]).min(c[0]) - u0) / h).floor() as isize + radius as isize)
            .clamp(0, (nx - 1) as isize) as usize;
        let i_hi = (((a[0].max(b[0]).max(c[0]) - u0) / h).floor() as isize + radius as isize)
            .clamp(0, (nx - 1) as isize) as usize;
        let j_lo = (((a[1].min(b[1]).min(c[1]) - v0) / h).floor() as isize + radius as isize)
            .clamp(0, (ny - 1) as isize) as usize;
        let j_hi = (((a[1].max(b[1]).max(c[1]) - v0) / h).floor() as isize + radius as isize)
            .clamp(0, (ny - 1) as isize) as usize;
        for j in j_lo..=j_hi {
            let py = v0 + ((j as f64) - (radius as f64) + 0.5) * h;
            for i in i_lo..=i_hi {
                let px = u0 + ((i as f64) - (radius as f64) + 0.5) * h;
                let side = |p: [f64; 2], q: [f64; 2]| {
                    (q[0] - p[0]) * (py - p[1]) - (q[1] - p[1]) * (px - p[0])
                };
                let e0 = side(a, b);
                let e1 = side(b, c);
                let e2 = side(c, a);
                if (e0 >= 0.0 && e1 >= 0.0 && e2 >= 0.0) || (e0 <= 0.0 && e1 <= 0.0 && e2 <= 0.0) {
                    grid[j * nx + i] = 1;
                }
            }
        }
    }
    let r_i = radius as isize;
    let mut disc: Vec<isize> = Vec::new();
    for j in -r_i..=r_i {
        for i in -r_i..=r_i {
            if i * i + j * j <= r_i * r_i {
                disc.push(j * (nx as isize) + i);
            }
        }
    }
    let morph = |source: &[u8], erode: bool| -> Vec<u8> {
        let mut out = vec![0u8; nx * ny];
        for j in radius..ny.saturating_sub(radius) {
            for i in radius..nx.saturating_sub(radius) {
                let center = (j * nx + i) as isize;
                let mut hit = erode;
                for &d in &disc {
                    let set = source[(center + d) as usize] == 1;
                    if if erode { !set } else { set } {
                        hit = !erode;
                        break;
                    }
                }
                out[j * nx + i] = if hit { 1 } else { 0 };
            }
        }
        out
    };
    let eroded = morph(&grid, true);
    let open = morph(&eroded, false);
    let mut arm_faces: HashSet<i32> = HashSet::new();
    for &f in &island.faces {
        let Some(&c) = centers.get(&f) else {
            continue;
        };
        let ci = (((c[0] - u0) / h).floor() as isize + radius as isize)
            .clamp(0, (nx - 1) as isize) as usize;
        let cj = (((c[1] - v0) / h).floor() as isize + radius as isize)
            .clamp(0, (ny - 1) as isize) as usize;
        if open[cj * nx + ci] == 0 {
            arm_faces.insert(f);
        }
    }
    let mut out: Vec<Vec<i32>> = Vec::new();
    let mut seen: HashSet<i32> = HashSet::new();
    for &start in &island.faces {
        if !arm_faces.contains(&start) || !seen.insert(start) {
            continue;
        }
        let mut run = vec![start];
        let mut k = 0;
        while k < run.len() {
            let cur = run[k];
            k += 1;
            for he in mesh.face_halves(cur) {
                let g = mesh.h_face[(he ^ 1) as usize];
                if g == NONE
                    || seen.contains(&g)
                    || !arm_faces.contains(&g)
                    || (mesh.e_flags[(he >> 1) as usize] & EDGE_SEAM) != 0
                {
                    continue;
                }
                seen.insert(g);
                run.push(g);
            }
        }
        let mut lu = f64::INFINITY;
        let mut lv = f64::INFINITY;
        let mut hu = f64::NEG_INFINITY;
        let mut hv = f64::NEG_INFINITY;
        for &f in &run {
            let c = centers[&f];
            lu = lu.min(c[0]);
            lv = lv.min(c[1]);
            hu = hu.max(c[0]);
            hv = hv.max(c[1]);
        }
        if run.len() < island.faces.len() && hypot2(hu - lu, hv - lv) * scale >= ARM_LENGTH * min_width
        {
            out.push(run);
        }
    }
    out
}

fn plan_mirrored(
    mesh: &mut EditMesh,
    faces: &[i32],
    params: &PlanSeamsParams,
) -> Result<PlanSeamsReport, PlanSeamsError> {
    let pairs = compute_mirror_pairs_full(mesh, faces, params.tolerance);
    let mut inner = params.clone();
    inner.mirror = PlanMirrorMode::Unique;
    if pairs.partner.is_empty() {
        inner.faces = Some(faces.to_vec());
        let mut rep = plan_unique(mesh, faces, &inner)?;
        rep.mirror = Some(PlanMirrorReport {
            pairs: 0,
            unpaired: pairs.unpaired,
            asymmetric: pairs.asymmetric,
        });
        return Ok(rep);
    }

    let mut half = mesh.clone();
    for &c in pairs.partner.keys() {
        half.remove_face(c);
    }
    let original: Vec<i32> = faces
        .iter()
        .copied()
        .filter(|f| !pairs.partner.contains_key(f))
        .collect();
    inner.faces = Some(original.clone());
    let mut rep = plan_unique(&mut half, &original, &inner)?;

    for e in half.edges() {
        if half.h_face[(e * 2) as usize] == NONE || half.h_face[(e * 2 + 1) as usize] == NONE {
            continue;
        }
        let eu = e as usize;
        mesh.e_flags[eu] = (mesh.e_flags[eu] & !EDGE_SEAM) | (half.e_flags[eu] & EDGE_SEAM);
    }
    for &f in &original {
        for h in mesh.face_halves(f) {
            if let Some(val) = half.corner(CornerChannelKind::Uv0, h) {
                mesh.set_corner(CornerChannelKind::Uv0, h, val);
            }
        }
    }
    let in_set: HashSet<i32> = faces.iter().copied().collect();
    let mut sorted_copies: Vec<i32> = pairs.partner.keys().copied().collect();
    sorted_copies.sort_unstable();
    for c in sorted_copies {
        for h in mesh.face_halves(c) {
            let other = mesh.h_face[(h ^ 1) as usize];
            if other == NONE || !in_set.contains(&other) {
                continue;
            }
            let image = if pairs.partner.contains_key(&other) {
                pairs.edge_image(mesh, h)
            } else {
                None
            };
            let seam = match image {
                None => true,
                Some(img_e) => (mesh.e_flags[img_e as usize] & EDGE_SEAM) != 0,
            };
            let eu = (h >> 1) as usize;
            if seam {
                mesh.e_flags[eu] |= EDGE_SEAM;
            } else {
                mesh.e_flags[eu] &= !EDGE_SEAM;
            }
        }
    }
    copy_paired_corners(mesh, &pairs, &original, CornerChannelKind::Uv0);
    mesh.shape_stamp = mesh.shape_stamp.wrapping_add(1);

    rep.planned = faces.len();
    rep.mirror = Some(PlanMirrorReport {
        pairs: pairs.partner.len(),
        unpaired: pairs.unpaired,
        asymmetric: pairs.asymmetric,
    });
    Ok(rep)
}

fn plan_unique(
    mesh: &mut EditMesh,
    faces: &[i32],
    params: &PlanSeamsParams,
) -> Result<PlanSeamsReport, PlanSeamsError> {
    let mut diagonal = 0.0;
    if !faces.is_empty() {
        let mut lo = [f64::INFINITY; 3];
        let mut hi = [f64::NEG_INFINITY; 3];
        for &f in faces {
            for v in mesh.face_vertices(f) {
                let p = mesh.position(v);
                for a in 0..3 {
                    lo[a] = lo[a].min(p[a]);
                    hi[a] = hi[a].max(p[a]);
                }
            }
        }
        diagonal = length(sub(hi, lo));
    }
    let min_width = params.min_width.unwrap_or(MIN_WIDTH_FRACTION * diagonal);
    let min_area = params.min_area.unwrap_or(min_width * min_width);
    let max_length = params.max_length.unwrap_or(f64::INFINITY);

    for (name, value, min) in [
        ("hardAngle", params.hard_angle, 0.0),
        ("smallGroup", params.small_group, 0.0),
        ("maxStretch", params.max_stretch, 1.0),
        ("maxRounds", params.max_rounds, 0.0),
        ("slitRounds", params.slit_rounds, 0.0),
        ("minWidth", min_width, 0.0),
        ("minArea", min_area, 0.0),
        ("avoidCost", params.avoid_cost, 1.0),
    ] {
        if !value.is_finite() || value < min {
            return Err(invalid_arg(
                format!("{name} is a finite number of at least {min}"),
                format!("{{\"{name}\":{}}}", fmt_f64(value)),
            ));
        }
    }
    if !(max_length > 0.0) {
        return Err(invalid_arg(
            "maxLength is a positive number",
            format!("{{\"maxLength\":{}}}", fmt_f64(max_length)),
        ));
    }

    let small_group = params.small_group as usize;
    let max_rounds = params.max_rounds as usize;
    let slit_rounds = params.slit_rounds as usize;

    let forced: HashSet<i32> = params.force.iter().copied().collect();
    let forbid: HashSet<i32> = params.forbid.iter().copied().collect();
    let avoid: HashSet<i32> = params.avoid.iter().copied().collect();

    let in_plan: HashSet<i32> = faces.iter().copied().collect();
    let edges: Vec<i32> = mesh
        .edges()
        .into_iter()
        .filter(|&e| {
            let [f1, f2] = faces_of_raw(mesh, e);
            (f1 != NONE && in_plan.contains(&f1)) || (f2 != NONE && in_plan.contains(&f2))
        })
        .collect();

    let fhw = mesh.face_high_water.max(0) as usize;
    let mut normal = vec![[0.0; 3]; fhw];
    for &f in faces {
        normal[f as usize] = face_normal(mesh, f);
    }
    let anchor = strip_anchors(mesh, faces, &in_plan, &normal);

    let interior: Vec<i32> = edges
        .iter()
        .copied()
        .filter(|&e| {
            let [f1, f2] = faces_of_raw(mesh, e);
            f1 != NONE && f2 != NONE && in_plan.contains(&f1) && in_plan.contains(&f2)
        })
        .collect();
    let interior_set: HashSet<i32> = interior.iter().copied().collect();
    let cos_hard = cos((params.hard_angle * std::f64::consts::PI) / 180.0);

    // Check forbid vs force / existing EDGE_SEAM in deterministic order.
    for &e in &params.forbid {
        if forced.contains(&e)
            || (interior_set.contains(&e) && (mesh.e_flags[e as usize] & EDGE_SEAM) != 0)
        {
            return Err(invalid_arg(
                "a forbidden edge is also forced or already a seam",
                format!("{{\"code\":\"conflict\",\"edge\":{e}}}"),
            ));
        }
    }

    let snapshot = if !forbid.is_empty() {
        Some(mesh.clone())
    } else {
        None
    };

    let mut forced_sorted: Vec<i32> = forced.iter().copied().collect();
    forced_sorted.sort_unstable();
    for e in forced_sorted {
        if interior_set.contains(&e) {
            mesh.e_flags[e as usize] |= EDGE_SEAM;
        }
    }

    let edge_cap = (mesh.half_high_water.max(0) as usize) >> 1;
    let mut origin = vec![0u8; edge_cap];
    let mut mandatory = vec![0u8; edge_cap];
    let mut angular = vec![0u8; edge_cap];
    let mut explicit: HashSet<i32> = HashSet::new();
    let mut hard: HashSet<i32> = HashSet::new();

    for &e in &interior {
        let eu = e as usize;
        let flags = mesh.e_flags[eu];
        let [f, g] = faces_of_raw(mesh, e);
        let sharp = is_edge_sharp(mesh, e, f, g, &params.respect_sharp, &normal);
        if (flags & EDGE_SEAM) != 0 {
            mandatory[eu] = 1;
            origin[eu] = PATCH;
            explicit.insert(e);
            if sharp {
                hard.insert(e);
            }
        } else if params.manual || forbid.contains(&e) {
            // Leave unmarked.
        } else if (params.material_borders
            && mesh.f_material[f as usize] != mesh.f_material[g as usize])
            || (params.tag_borders && !same_tags(mesh, f, g))
        {
            mandatory[eu] = 1;
            origin[eu] = PART;
            if sharp {
                hard.insert(e);
            }
        } else if sharp {
            mandatory[eu] = 1;
            origin[eu] = FEATURE;
            hard.insert(e);
        } else if dot(anchor[f as usize], anchor[g as usize]) < cos_hard - 1e-12 {
            angular[eu] = 1;
            origin[eu] = FEATURE;
        }
    }

    if small_group > 0 && !params.manual {
        for _round in 0..ABSORB_ROUNDS {
            let mut groups = UnionFind::new(fhw);
            for &e in &interior {
                let eu = e as usize;
                if mandatory[eu] == 0 && angular[eu] == 0 {
                    let [f, g] = faces_of_raw(mesh, e);
                    groups.union(f as usize, g as usize);
                }
            }
            let mut size: HashMap<usize, usize> = HashMap::new();
            for &f in faces {
                *size.entry(groups.find(f as usize)).or_insert(0) += 1;
            }
            let mut freed = 0usize;
            for &e in &interior {
                let eu = e as usize;
                if angular[eu] == 0 {
                    continue;
                }
                let [f, g] = faces_of_raw(mesh, e);
                let a = size[&groups.find(f as usize)];
                let b = size[&groups.find(g as usize)];
                if a.min(b) <= small_group && a.max(b) > small_group {
                    angular[eu] = 0;
                    freed += 1;
                }
            }
            if freed == 0 {
                break;
            }
        }
    }

    let planned_edges: Vec<i32> = interior
        .iter()
        .copied()
        .filter(|&e| mandatory[e as usize] == 1 || angular[e as usize] == 1)
        .collect();
    let mut removable: HashSet<i32> = planned_edges
        .iter()
        .copied()
        .filter(|e| !hard.contains(e) && (params.merge_marked || !explicit.contains(e)))
        .collect();

    let mut semantic: i64 = 0;
    for e in planned_edges {
        let eu = e as usize;
        if (mesh.e_flags[eu] & EDGE_SEAM) == 0 {
            mesh.e_flags[eu] |= EDGE_SEAM;
            semantic += 1;
        }
    }

    let vhw = mesh.vertex_high_water.max(0) as usize;
    let mut vertex_edges: Vec<Vec<i32>> = vec![Vec::new(); vhw];
    for &e in &edges {
        for v in mesh.edge_vertices(e) {
            vertex_edges[v as usize].push(e);
        }
    }

    let graph = PlanGraph {
        normal: &normal,
        vertex_edges: &vertex_edges,
        edges: &edges,
        forbid: &forbid,
        avoid: &avoid,
        avoid_cost: params.avoid_cost,
        cos_crease: cos(std::f64::consts::FRAC_PI_4),
    };

    let mark_edges = |mesh: &mut EditMesh, origin: &mut [u8], ids: &[i32], source: u8| -> usize {
        let mut n = 0;
        for &e in ids {
            let eu = e as usize;
            if (mesh.e_flags[eu] & EDGE_SEAM) == 0 {
                mesh.e_flags[eu] |= EDGE_SEAM;
                origin[eu] = source;
                n += 1;
            }
        }
        n
    };

    // Open closed islands before unwrapping.
    let closed: Vec<PlanIsland> = islands_of_plan(mesh, faces, &interior)
        .into_iter()
        .filter(|island| {
            let members: HashSet<i32> = island.faces.iter().copied().collect();
            island.faces.iter().all(|&f| {
                mesh.face_halves(f).into_iter().all(|h| {
                    let g = mesh.h_face[(h ^ 1) as usize];
                    g != NONE
                        && members.contains(&g)
                        && (mesh.e_flags[(h >> 1) as usize] & EDGE_SEAM) == 0
                })
            })
        })
        .collect();
    let mut opened: Vec<i32> = Vec::new();
    for island in &closed {
        opened.extend(graph.bisect(mesh, island));
    }
    if !closed.is_empty() && opened.is_empty() && !forbid.is_empty() {
        if let Some(snap) = snapshot {
            *mesh = snap;
        }
        return Err(failed_precondition(
            "a closed island needs a cut and every cut edge is forbidden",
            format!("{{\"code\":\"forbid-closed\",\"islands\":{}}}", closed.len()),
        ));
    }
    opened.sort_unstable();
    let closed_cuts = mark_edges(mesh, &mut origin, &opened, CURVATURE);
    for e in &opened {
        removable.insert(*e);
    }

    let mut work = WorkBudget::new(params.budget);
    let mut tries: HashMap<i32, usize> = HashMap::new();
    let mut dirty: Vec<i32> = faces.to_vec();
    let mut cuts = closed_cuts;
    let mut unresolved = 0usize;
    let mut stuck = false;
    let mut peak = 1.0f64;

    for round in 0.. {
        unwrap_faces_in_place(mesh, &dirty, params.refine_slim, &mut work)?;
        let mo = measure_and_overlaps(mesh, faces)?;
        let all = islands_of_plan(mesh, faces, &interior);
        peak = mo.stretch_linf;

        let mut long_set: HashSet<usize> = HashSet::new();
        for (idx, island) in all.iter().enumerate() {
            if graph.too_long(mesh, island, max_length) {
                long_set.insert(idx);
            }
        }
        let mut bad_indices: Vec<usize> = Vec::new();
        for (idx, island) in all.iter().enumerate() {
            if island.faces.len() <= MIN_CUT_FACES {
                continue;
            }
            if long_set.contains(&idx) {
                bad_indices.push(idx);
                continue;
            }
            let id = mo.face_island[island.faces[0] as usize];
            if id < 0 {
                continue;
            }
            let idu = id as usize;
            let Some(m) = mo.islands.get(idu) else {
                continue;
            };
            if m.stretch_linf > params.max_stretch
                || m.flipped > 0
                || m.zero_area > 0
                || mo.overlaps.get(idu).copied().unwrap_or(0) > 0
            {
                bad_indices.push(idx);
            }
        }
        unresolved = bad_indices.len();
        if bad_indices.is_empty() || round == max_rounds {
            break;
        }
        let mut next: Vec<i32> = Vec::new();
        let mut added: BTreeSet<i32> = BTreeSet::new();
        for idx in bad_indices {
            let island = &all[idx];
            let key = *island.faces.iter().min().unwrap();
            let n = *tries.entry(key).and_modify(|c| *c += 1).or_insert(1);
            let cut = if n > slit_rounds || long_set.contains(&idx) {
                graph.bisect(mesh, island)
            } else {
                graph.cut_open(mesh, island)
            };
            if cut.is_empty() {
                continue;
            }
            for e in cut {
                added.insert(e);
            }
            next.extend_from_slice(&island.faces);
        }
        if added.is_empty() {
            stuck = true;
            break;
        }
        let added_vec: Vec<i32> = added.iter().copied().collect();
        cuts += mark_edges(mesh, &mut origin, &added_vec, CURVATURE);
        for e in added_vec {
            removable.insert(e);
        }
        dirty = next;
    }

    if stuck && !forbid.is_empty() {
        if let Some(snap) = snapshot {
            *mesh = snap;
        }
        return Err(failed_precondition(
            "an island exceeds maxStretch or maxLength and every cut that would split it is forbidden",
            format!(
                "{{\"code\":\"forbid-unresolved\",\"unresolved\":{unresolved},\"forbidden\":{}}}",
                forbid.len()
            ),
        ));
    }

    // Merge thin or small islands.
    let mut merged = 0usize;
    if (min_width > 0.0 || min_area > 0.0) && !removable.is_empty() {
        let limit = params.max_stretch * MERGE_SLACK;
        let mut blocked: HashSet<i32> = HashSet::new();
        for _round in 0..MERGE_ROUNDS {
            let all = islands_of_plan(mesh, faces, &interior);
            let mut of: HashMap<i32, usize> = HashMap::with_capacity(faces.len());
            for (i, island) in all.iter().enumerate() {
                for &f in &island.faces {
                    of.insert(f, i);
                }
            }
            struct SharedBorder {
                length: f64,
                weakest: u8,
                edges: Vec<i32>,
            }
            struct IslandStat {
                area: f64,
                perimeter: f64,
                width: f64,
                shared: HashMap<usize, SharedBorder>,
            }
            let mut stats: Vec<IslandStat> = Vec::with_capacity(all.len());
            for (i, island) in all.iter().enumerate() {
                let mut a = 0.0;
                for &f in &island.faces {
                    a += face_area(mesh, f);
                }
                let mut perimeter = 0.0;
                let mut shared: HashMap<usize, SharedBorder> = HashMap::new();
                for &f in &island.faces {
                    for h in mesh.face_halves(f) {
                        let g = mesh.h_face[(h ^ 1) as usize];
                        if g != NONE && of.get(&g).copied() == Some(i) {
                            continue;
                        }
                        let e = h >> 1;
                        let len = graph.edge_length(mesh, e);
                        perimeter += len;
                        if g == NONE
                            || !removable.contains(&e)
                            || (mesh.e_flags[e as usize] & EDGE_SEAM) == 0
                        {
                            continue;
                        }
                        let Some(&j) = of.get(&g) else {
                            continue;
                        };
                        let entry = shared.entry(j).or_insert_with(|| SharedBorder {
                            length: 0.0,
                            weakest: PART,
                            edges: Vec::new(),
                        });
                        entry.length += len;
                        entry.weakest = entry.weakest.max(origin[e as usize]);
                        entry.edges.push(e);
                    }
                }
                let width = if perimeter > 0.0 {
                    (2.0 * a) / perimeter
                } else {
                    f64::INFINITY
                };
                stats.push(IslandStat {
                    area: a,
                    perimeter,
                    width,
                    shared,
                });
            }
            let mut candidates: Vec<usize> = (0..stats.len())
                .filter(|&i| {
                    let s = &stats[i];
                    let min_f = *all[i].faces.iter().min().unwrap();
                    (s.width < min_width
                        || s.area < min_area
                        || (min_width > 0.0 && s.perimeter * s.perimeter > MAX_ELONGATION * s.area))
                        && !s.shared.is_empty()
                        && !blocked.contains(&min_f)
                })
                .collect();
            candidates.sort_by(|&x, &y| {
                stats[x]
                    .width
                    .total_cmp(&stats[y].width)
                    .then_with(|| x.cmp(&y))
            });
            if candidates.is_empty() {
                break;
            }
            let mut progress = 0usize;
            let mut taken: HashSet<usize> = HashSet::new();
            for i in candidates {
                if taken.contains(&i) {
                    continue;
                }
                let mut order: Vec<usize> = stats[i]
                    .shared
                    .keys()
                    .copied()
                    .filter(|j| !taken.contains(j))
                    .collect();
                order.sort_by(|&x, &y| {
                    let sx = &stats[i].shared[&x];
                    let sy = &stats[i].shared[&y];
                    sy.length
                        .total_cmp(&sx.length)
                        .then_with(|| sy.weakest.cmp(&sx.weakest))
                        .then_with(|| x.cmp(&y))
                });
                order.truncate(MERGE_TARGETS);
                if order.is_empty() {
                    continue;
                }
                let mut done = false;
                for target in order {
                    let mut fs = all[i].faces.clone();
                    fs.extend_from_slice(&all[target].faces);
                    let gone = stats[i].shared[&target].edges.clone();
                    for &e in &gone {
                        mesh.e_flags[e as usize] &= !EDGE_SEAM;
                    }
                    let mut added: Vec<i32> = Vec::new();
                    let mut good =
                        unwraps_well(mesh, &fs, faces, limit, params.refine_slim, &mut work)?;
                    for _cut in 0..MERGE_CUTS {
                        if good {
                            break;
                        }
                        let joined = islands_of_plan(mesh, faces, &interior)
                            .into_iter()
                            .find(|isl| isl.faces.contains(&fs[0]))
                            .unwrap();
                        let more: Vec<i32> = graph
                            .cut_open(mesh, &joined)
                            .into_iter()
                            .filter(|&e| (mesh.e_flags[e as usize] & EDGE_SEAM) == 0)
                            .collect();
                        if more.is_empty() {
                            break;
                        }
                        mark_edges(mesh, &mut origin, &more, CURVATURE);
                        added.extend_from_slice(&more);
                        good =
                            unwraps_well(mesh, &fs, faces, limit, params.refine_slim, &mut work)?;
                    }
                    if good && max_length < f64::INFINITY {
                        let joined = islands_of_plan(mesh, faces, &interior)
                            .into_iter()
                            .find(|isl| isl.faces.contains(&fs[0]))
                            .unwrap();
                        if graph.too_long(mesh, &joined, max_length) {
                            good = false;
                        }
                    }
                    if good {
                        for &e in &gone {
                            removable.remove(&e);
                        }
                        for &e in &added {
                            removable.insert(e);
                        }
                        semantic -= gone.len() as i64;
                        merged += 1;
                        progress += 1;
                        taken.insert(i);
                        taken.insert(target);
                        done = true;
                        break;
                    }
                    for &e in &added {
                        mesh.e_flags[e as usize] &= !EDGE_SEAM;
                    }
                    for &e in &gone {
                        mesh.e_flags[e as usize] |= EDGE_SEAM;
                    }
                    let _ = unwraps_well(mesh, &fs, faces, limit, params.refine_slim, &mut work)?;
                }
                if !done {
                    blocked.insert(*all[i].faces.iter().min().unwrap());
                }
            }
            if progress == 0 {
                break;
            }
        }
    }

    // Prune thin arms.
    let mut pruned = 0usize;
    if min_width > 0.0 {
        let limit = params.max_stretch * MERGE_SLACK;
        unwrap_faces_in_place(mesh, faces, params.refine_slim, &mut work)?;
        for island in islands_of_plan(mesh, faces, &interior) {
            let arms = arms_of(mesh, &island, min_width);
            for arm in arms {
                let in_arm: HashSet<i32> = arm.iter().copied().collect();
                let mut cut: Vec<i32> = Vec::new();
                for &f in &arm {
                    for h in mesh.face_halves(f) {
                        let g = mesh.h_face[(h ^ 1) as usize];
                        let e = h >> 1;
                        if g != NONE
                            && !in_arm.contains(&g)
                            && (mesh.e_flags[e as usize] & EDGE_SEAM) == 0
                            && in_plan.contains(&g)
                            && !forbid.contains(&e)
                        {
                            cut.push(e);
                        }
                    }
                }
                if cut.is_empty() {
                    continue;
                }
                mark_edges(mesh, &mut origin, &cut, CURVATURE);
                let good = unwraps_well(
                    mesh,
                    &island.faces,
                    faces,
                    limit,
                    params.refine_slim,
                    &mut work,
                )?;
                if good {
                    for &e in &cut {
                        removable.insert(e);
                    }
                    semantic += cut.len() as i64;
                    pruned += 1;
                } else {
                    for &e in &cut {
                        mesh.e_flags[e as usize] &= !EDGE_SEAM;
                    }
                    let _ = unwraps_well(
                        mesh,
                        &island.faces,
                        faces,
                        limit,
                        params.refine_slim,
                        &mut work,
                    )?;
                }
            }
        }
    }

    let mut sources = PlanSeamSources::default();
    for &e in &interior {
        let eu = e as usize;
        if (mesh.e_flags[eu] & EDGE_SEAM) != 0 {
            match origin[eu] {
                PART => sources.part += 1,
                PATCH => sources.patch += 1,
                FEATURE => sources.feature += 1,
                _ => sources.curvature += 1,
            }
        }
    }
    let final_islands = islands_of_plan(mesh, faces, &interior);
    let islands = final_islands.len();
    let thin = if min_width > 0.0 || min_area > 0.0 {
        final_islands
            .iter()
            .filter(|island| {
                let inside: HashSet<i32> = island.faces.iter().copied().collect();
                let mut a = 0.0;
                let mut perimeter = 0.0;
                for &f in &island.faces {
                    a += face_area(mesh, f);
                    for h in mesh.face_halves(f) {
                        let g = mesh.h_face[(h ^ 1) as usize];
                        if g == NONE || !inside.contains(&g) {
                            perimeter += graph.edge_length(mesh, h >> 1);
                        }
                    }
                }
                perimeter > 0.0 && ((2.0 * a) / perimeter < min_width || a < min_area)
            })
            .count()
    } else {
        0
    };

    mesh.shape_stamp = mesh.shape_stamp.wrapping_add(1);

    Ok(PlanSeamsReport {
        planned: faces.len(),
        seams: semantic + (cuts as i64),
        semantic,
        merged,
        pruned,
        cuts,
        islands,
        unresolved,
        stuck,
        stretch_linf: peak,
        thin,
        sources,
        mirror: None,
    })
}

/// Full-contract seam planner matching `packages/modeling/src/seams.ts:planSeams`.
/// Mutates `EDGE_SEAM` flags and `'uv0'` corner coordinates directly in-place on `mesh`.
pub fn run_plan_seams_full(
    mesh: &mut EditMesh,
    params: &PlanSeamsParams,
) -> Result<PlanSeamsReport, PlanSeamsError> {
    let faces: Vec<i32> = match &params.faces {
        None => mesh.faces(),
        Some(list) => list
            .iter()
            .copied()
            .filter(|&f| mesh.is_face_alive(f))
            .collect(),
    };
    if params.mirror == PlanMirrorMode::Mirrored {
        plan_mirrored(mesh, &faces, params)
    } else {
        plan_unique(mesh, &faces, params)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ops::primitives::{append_box, append_sphere, Attribution};
    use crate::ops::wave2::mirror;

    #[test]
    fn plan_seams_box_and_sphere_basic() {
        // 1. Box: 90-degree edges exceed default hardAngle (75), splitting into 6 islands (or merged).
        let mut box_mesh = EditMesh::new();
        append_box(
            &mut box_mesh,
            [1.0, 1.0, 1.0],
            [1, 1, 1],
            [0.0, 0.0, 0.0],
            Attribution::default(),
        )
        .unwrap();
        let rep = run_plan_seams_full(&mut box_mesh, &PlanSeamsParams::default()).unwrap();
        assert_eq!(rep.planned, 6);
        assert!(rep.seams > 0);
        assert!(rep.islands >= 1);
        assert_eq!(rep.unresolved, 0);
        assert!(!rep.stuck);
        assert!(rep.stretch_linf <= 1.6);
        // Every corner must have uv0 set.
        for f in box_mesh.faces() {
            for h in box_mesh.face_halves(f) {
                assert!(box_mesh.corner(CornerChannelKind::Uv0, h).is_some());
            }
        }

        // 2. Closed sphere with no hard angles: closed island is bisected and cut until within maxStretch.
        let mut sphere = EditMesh::new();
        append_sphere(&mut sphere, 1.0, 12, 8, [0.0, 0.0, 0.0], Attribution::default()).unwrap();
        let srep = run_plan_seams_full(
            &mut sphere,
            &PlanSeamsParams {
                max_stretch: 1.8,
                ..PlanSeamsParams::default()
            },
        )
        .unwrap();
        assert_eq!(srep.planned, sphere.face_count());
        assert!(srep.cuts > 0);
        assert_eq!(srep.unresolved, 0);
        assert!(srep.stretch_linf <= 1.8);
    }

    #[test]
    fn plan_seams_forbid_conflict_and_rollback() {
        let mut sphere = EditMesh::new();
        append_sphere(&mut sphere, 1.0, 8, 6, [0.0, 0.0, 0.0], Attribution::default()).unwrap();
        let all_edges = sphere.edges();

        // Conflict: forbid + force on same edge.
        let err = run_plan_seams_full(
            &mut sphere,
            &PlanSeamsParams {
                force: vec![all_edges[0]],
                forbid: vec![all_edges[0]],
                ..PlanSeamsParams::default()
            },
        )
        .unwrap_err();
        assert_eq!(err.code, "model-invalid-argument");
        assert!(err.detail_json.contains("\"code\":\"conflict\""));

        // Rollback on forbid-closed: forbidding all edges of a closed sphere must fail and restore mesh.
        let before_flags = sphere.e_flags.clone();
        let err_closed = run_plan_seams_full(
            &mut sphere,
            &PlanSeamsParams {
                forbid: all_edges,
                ..PlanSeamsParams::default()
            },
        )
        .unwrap_err();
        assert_eq!(err_closed.code, "model-precondition");
        assert!(err_closed.detail_json.contains("\"code\":\"forbid-closed\""));
        assert_eq!(sphere.e_flags, before_flags);
        assert!(sphere.channels[CornerChannelKind::Uv0 as usize].is_none());
    }

    #[test]
    fn plan_seams_mirrored_pairs_and_shifts_copy_uvs() {
        let mut m = EditMesh::new();
        append_box(
            &mut m,
            [1.0, 1.0, 1.0],
            [1, 1, 1],
            [0.5, 0.0, 0.0],
            Attribution::default(),
        )
        .unwrap();
        // Remove the face sitting on x = 0 so mirroring creates a welded symmetric solid.
        let on_plane: Vec<i32> = m
            .faces()
            .into_iter()
            .filter(|&f| face_centroid(&m, f)[0].abs() < 1e-6)
            .collect();
        for f in on_plane {
            m.remove_face(f);
        }
        mirror(&mut m, 0, 1e-5).unwrap();
        let rep = run_plan_seams_full(
            &mut m,
            &PlanSeamsParams {
                mirror: PlanMirrorMode::Mirrored,
                ..PlanSeamsParams::default()
            },
        )
        .unwrap();
        let mir = rep.mirror.expect("mirror report expected");
        assert_eq!(mir.pairs, 5);
        assert!(mir.unpaired.is_empty());
        assert!(mir.asymmetric.is_empty());
        // Mirror plane edges must be marked as seams.
        let mut plane_seams = 0;
        for e in m.edges() {
            let [a, b] = m.edge_vertices(e);
            if m.position(a)[0].abs() < 1e-5 && m.position(b)[0].abs() < 1e-5 {
                assert_ne!(m.e_flags[e as usize] & EDGE_SEAM, 0);
                plane_seams += 1;
            }
        }
        assert!(plane_seams > 0);
        // Copy face UVs must be shifted right of original face UVs.
        let mut orig_max_u = f32::NEG_INFINITY;
        let mut copy_min_u = f32::INFINITY;
        for f in m.faces() {
            let is_copy = (m.f_flags[f as usize] & FACE_MIRRORED) != 0;
            for h in m.face_halves(f) {
                let u = m.corner(CornerChannelKind::Uv0, h).unwrap()[0];
                if is_copy {
                    copy_min_u = copy_min_u.min(u);
                } else {
                    orig_max_u = orig_max_u.max(u);
                }
            }
        }
        assert!(copy_min_u > orig_max_u);
    }

    #[test]
    fn plan_seams_thin_merge_absorbs_narrow_strip() {
        // Tall box with a very thin rim face on one side separated by a material border.
        let mut m = EditMesh::new();
        let faces = append_box(
            &mut m,
            [2.0, 2.0, 0.05],
            [1, 1, 1],
            [0.0, 0.0, 0.0],
            Attribution::default(),
        )
        .unwrap();
        assert_eq!(faces.len(), 6);
        let rep = run_plan_seams_full(
            &mut m,
            &PlanSeamsParams {
                min_width: Some(0.2),
                hard_angle: 75.0,
                ..PlanSeamsParams::default()
            },
        )
        .unwrap();
        assert!(rep.merged > 0, "expected thin rim faces to merge into larger face");
        assert!(rep.islands < 6);
    }
}
