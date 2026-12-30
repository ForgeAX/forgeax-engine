//! Full-contract `remesh` compute job (`simplify`, `isotropic`, `tiling`):
//! Garland-Heckbert QEM (plane, Lindstrom-Turk volume, normal-attribute),
//! silhouette contour weights, Botsch-Kobbelt isotropic & anisotropic line-field remeshing,
//! curvature-adaptive sizing, Delaunay/cap/needle tiling cleanup, clearance guards,
//! UV-island corner transfer, and Hausdorff/volume/edge quality metrics.

use std::cmp::Ordering;
use std::collections::{BTreeMap, BTreeSet, BinaryHeap, HashMap, HashSet};

use crate::error::{KernelError, KernelErrorCode};
use crate::mesh::geom::{cross, dot, length, sub, Vec3};
use crate::mesh::rewrite::{merge_flags, triangulate_loop};
use crate::mesh::{CornerChannelKind, EditMesh, EDGE_SEAM, EDGE_SHARP, NONE};

use super::remesh_query::{
    build_line_field, flow_at, hausdorff, solve_symmetric, soup_volume, ClearanceGrid, LineField,
    PrimitiveGrid, RemeshGuide,
};

const F_BOUNDARY: u32 = 1;
const F_SHARP: u32 = 2;
const F_SEAM: u32 = 4;
const F_MATERIAL: u32 = 8;
const F_LABEL: u32 = 16;
const F_BORDER: u32 = 32;
const F_UV: u32 = 64;
const F_CREASE_SHIFT: u32 = 8;
const F_FEATURE_BITS: u32 = (1 << F_CREASE_SHIFT) - 1;
const CREASE_BITS: u8 = EDGE_SHARP | 0b1111_1100;

const MIN_NORMAL_DOT: f64 = 0.2;
const REMESH_NORMAL_DOT: f64 = std::f64::consts::FRAC_1_SQRT_2;
const FLIP_CREASE_DOT: f64 = 0.9;
const SHAPE_WEIGHT: f64 = 0.5;
const NEEDLE_ASPECT: f64 = 3.0;
const FINAL_RELAX_ROUNDS: usize = 8;
const VOLUME_TOLERANCE: f64 = 1e-12;
const FINAL_RELAX_FLOOR: f64 = 1.5;
const MAX_SPLIT_ROUNDS: usize = 12;
const SIZE_GRADATION: f64 = 1.0;
const TILING_MAX_VALENCE: usize = 8;
const CAP_COS: f64 = -0.866;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum RemeshJobOp {
    Simplify = 0,
    Isotropic = 1,
    Tiling = 2,
}

impl RemeshJobOp {
    pub fn from_u8(v: u8) -> Option<Self> {
        match v {
            0 => Some(Self::Simplify),
            1 => Some(Self::Isotropic),
            2 => Some(Self::Tiling),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum RemeshConstraintLevel {
    Free = 0,
    Slide = 1,
    Pin = 2,
}

impl RemeshConstraintLevel {
    pub fn from_u8(v: u8) -> Self {
        match v {
            0 => Self::Free,
            2 => Self::Pin,
            _ => Self::Slide,
        }
    }
}

#[derive(Debug, Clone, Copy)]
pub struct RemeshJobConstraints {
    pub boundary: RemeshConstraintLevel,
    pub sharp: RemeshConstraintLevel,
    pub seam: RemeshConstraintLevel,
    pub material: RemeshConstraintLevel,
    pub label: RemeshConstraintLevel,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum RemeshQuadricKind {
    Plane = 0,
    Volume = 1,
    Attribute = 2,
}

impl RemeshQuadricKind {
    pub fn from_u8(v: u8) -> Self {
        match v {
            0 => Self::Plane,
            2 => Self::Attribute,
            _ => Self::Volume,
        }
    }
}

#[derive(Debug, Clone)]
pub enum RemeshDirectionGuides {
    Principal,
    Guides(Vec<RemeshGuide>),
}

#[derive(Debug, Clone)]
pub struct RemeshJobDirection {
    pub guides: RemeshDirectionGuides,
    pub anisotropy: f64,
    pub constrain: Vec<i32>,
}

#[derive(Debug, Clone)]
pub struct RemeshJobParams {
    pub operation: RemeshJobOp,
    pub faces: Option<Vec<i32>>, // None = 'all'
    pub constraints: RemeshJobConstraints,
    pub quadric: RemeshQuadricKind,
    pub target_faces: Option<usize>,
    pub max_error: Option<f64>,
    pub clearance: Option<f64>,
    pub max_aspect: Option<f64>,
    pub max_valence: Option<usize>,
    pub silhouette_eyes: Vec<Vec3>,
    pub silhouette_weight: Option<f64>,
    pub target_edge_length: Option<f64>,
    pub adaptive: Option<(f64, f64)>, // (error, min_edge)
    pub iterations: Option<usize>,
    pub smoothing: Option<f64>,
    pub direction: Option<RemeshJobDirection>,
}

/// Closed reason explaining why a simplify/remesh/tiling job did not meet its target.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum UnmetTargetReason {
    None = 0,
    MaxError = 1,
    FeatureConstraints = 2,
    Clearance = 3,
    QualityGuards = 4,
    NoCollapsibleEdges = 5,
    IterationCap = 6,
}

impl UnmetTargetReason {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::None => "none",
            Self::MaxError => "max-error",
            Self::FeatureConstraints => "feature-constraints",
            Self::Clearance => "clearance",
            Self::QualityGuards => "quality-guards",
            Self::NoCollapsibleEdges => "no-collapsible-edges",
            Self::IterationCap => "iteration-cap",
        }
    }
}

/// Breakdown of edges/collapses blocked during simplification.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct BlockedCollapseBreakdown {
    pub boundary: usize,
    pub sharp: usize,
    pub seam: usize,
    pub material: usize,
    pub label: usize,
    pub border: usize,
    pub link_condition: usize,
    pub foldover: usize,
    pub max_aspect: usize,
    pub max_valence: usize,
    pub clearance: usize,
}

impl BlockedCollapseBreakdown {
    pub fn has_any_constraint(&self) -> bool {
        self.boundary > 0
            || self.sharp > 0
            || self.seam > 0
            || self.material > 0
            || self.label > 0
            || self.border > 0
    }
}

pub struct RemeshJobMetrics {
    pub triangles_before: usize,
    pub triangles_after: usize,
    pub collapses: Option<usize>,
    pub blocked_collapses: Option<usize>,
    pub clearance_blocked: Option<usize>,
    pub last_collapse_error: Option<f64>,
    pub stopped_by_max_error: Option<bool>,
    pub target_met: bool,
    pub unmet_reason: UnmetTargetReason,
    pub blocked_breakdown: Option<BlockedCollapseBreakdown>,
    pub splits: Option<usize>,
    pub flips: Option<usize>,
    pub iterations: Option<usize>,
    pub normal_flips_prevented: Option<usize>,
    pub passes: Option<usize>,
    pub prevented: Option<usize>,
    pub field_constrained: Option<usize>,
    pub field_roughness: Option<f64>,
    pub hausdorff: f64,
    pub hausdorff_mean: f64,
    pub hausdorff_relative: f64,
    pub volume_before: Option<f64>,
    pub volume_after: Option<f64>,
    pub volume_change: Option<f64>,
    pub edge_length_mean: Option<f64>,
    pub edge_length_min: Option<f64>,
    pub edge_length_max: Option<f64>,
    pub edges_in_range: Option<f64>,
}

pub struct RemeshJobOutput {
    pub mesh: EditMesh,
    pub provenance: Vec<i32>,
    pub locations: Vec<Vec3>,
    pub metrics: RemeshJobMetrics,
    pub work_spent: f64,
}

// ---- Helpers -------------------------------------------------------------------------------

#[inline]
fn sq(x: f64) -> f64 {
    x * x
}

#[inline]
fn edge_key(a: usize, b: usize) -> u64 {
    let (lo, hi) = if a < b { (a, b) } else { (b, a) };
    ((lo as u64) << 32) | (hi as u64)
}

#[inline]
fn edge_ends(key: u64) -> (usize, usize) {
    ((key >> 32) as usize, (key & 0xffff_ffff) as usize)
}

#[inline]
fn merge_bits(a: u32, b: u32) -> u32 {
    let ca = ((a >> F_CREASE_SHIFT) & 0xff) as u8;
    let cb = ((b >> F_CREASE_SHIFT) & 0xff) as u8;
    let crease = merge_flags(ca, cb) as u32;
    ((a | b) & F_FEATURE_BITS) | (crease << F_CREASE_SHIFT)
}

#[inline]
fn triangle_aspect(a: Vec3, b: Vec3, c: Vec3) -> f64 {
    let ab = sub(b, a);
    let ac = sub(c, a);
    let area2 = length(cross(ab, ac));
    if !(area2 > 0.0) {
        return f64::INFINITY;
    }
    let bc = sub(c, b);
    dot(ab, ab).max(dot(ac, ac)).max(dot(bc, bc)) / area2
}

struct WorkBudget<'a> {
    budget: f64,
    spent: f64,
    failed: bool,
    cancelled: bool,
    cancel: Option<&'a dyn Fn() -> bool>,
}

impl<'a> WorkBudget<'a> {
    fn new(budget: f64, cancel: Option<&'a dyn Fn() -> bool>) -> Self {
        Self {
            budget,
            spent: 0.0,
            failed: false,
            cancelled: false,
            cancel,
        }
    }

    fn spend(&mut self, units: usize) -> Result<(), KernelError> {
        if self.cancel.is_some_and(|f| f()) {
            self.cancelled = true;
            return Err(KernelError::new(
                KernelErrorCode::Cancelled,
                "cancelled",
                "operation cancelled",
            ));
        }
        self.spent += units as f64;
        if self.spent > self.budget {
            self.failed = true;
            return Err(KernelError::precondition(
                "work-budget",
                format!("work:{}:budget:{}", self.spent as u64, self.budget),
            ));
        }
        Ok(())
    }

    fn add_unchecked(&mut self, units: usize) {
        if self.cancel.is_some_and(|f| f()) {
            self.cancelled = true;
        }
        self.spent += units as f64;
        if self.spent > self.budget {
            self.failed = true;
        }
    }

    fn check(&self) -> Result<(), KernelError> {
        if self.cancelled || self.cancel.is_some_and(|f| f()) {
            return Err(KernelError::new(
                KernelErrorCode::Cancelled,
                "cancelled",
                "operation cancelled",
            ));
        }
        if self.failed || self.spent > self.budget {
            Err(KernelError::precondition(
                "work-budget",
                format!("work:{}:budget:{}", self.spent as u64, self.budget),
            ))
        } else {
            Ok(())
        }
    }
}

// ---- Working triangle mesh -----------------------------------------------------------------

struct Work {
    pos: Vec<f64>,
    tri: Vec<i32>,
    src: Vec<i32>,
    vt: Vec<Vec<usize>>,
    alive: Vec<bool>,
    flags: BTreeMap<u64, u32>,
    vclass: Vec<u8>,
    vfeat: Vec<u32>,
    boundary: Vec<bool>,
    triangles: usize,
}

impl Work {
    fn new(points: &[f64], vertices: usize) -> Self {
        let mut pos = vec![0.0; vertices * 3];
        let copy_len = pos.len().min(points.len());
        pos[..copy_len].copy_from_slice(&points[..copy_len]);
        Self {
            pos,
            tri: Vec::new(),
            src: Vec::new(),
            vt: vec![Vec::new(); vertices],
            alive: vec![true; vertices],
            flags: BTreeMap::new(),
            vclass: vec![0; vertices],
            vfeat: vec![0; vertices],
            boundary: vec![false; vertices],
            triangles: 0,
        }
    }

    #[inline]
    fn p(&self, v: usize) -> Vec3 {
        [self.pos[v * 3], self.pos[v * 3 + 1], self.pos[v * 3 + 2]]
    }

    #[inline]
    fn set(&mut self, v: usize, p: Vec3) {
        self.pos[v * 3] = p[0];
        self.pos[v * 3 + 1] = p[1];
        self.pos[v * 3 + 2] = p[2];
    }

    fn add_vertex(&mut self, p: Vec3) -> usize {
        let v = self.alive.len();
        self.pos.extend_from_slice(&p);
        self.vt.push(Vec::new());
        self.alive.push(true);
        self.vclass.push(0);
        self.vfeat.push(0);
        self.boundary.push(false);
        v
    }

    fn add_tri(&mut self, a: usize, b: usize, c: usize, src: i32) -> usize {
        let t = self.src.len();
        self.tri.push(a as i32);
        self.tri.push(b as i32);
        self.tri.push(c as i32);
        self.src.push(src);
        self.vt[a].push(t);
        self.vt[b].push(t);
        self.vt[c].push(t);
        self.triangles += 1;
        t
    }

    #[inline]
    fn corners(&self, t: usize) -> [usize; 3] {
        [
            self.tri[t * 3] as usize,
            self.tri[t * 3 + 1] as usize,
            self.tri[t * 3 + 2] as usize,
        ]
    }

    #[inline]
    fn is_tri_alive(&self, t: usize) -> bool {
        self.tri[t * 3] >= 0
    }

    #[inline]
    fn flag(&self, a: usize, b: usize) -> u32 {
        self.flags.get(&edge_key(a, b)).copied().unwrap_or(0)
    }

    fn edge_tris(&self, a: usize, b: usize) -> Vec<usize> {
        let mut out = Vec::new();
        for &t in &self.vt[a] {
            let [x, y, z] = self.corners(t);
            if x == b || y == b || z == b {
                out.push(t);
            }
        }
        out
    }

    fn rotated(&self, t: usize, a: usize, b: usize) -> [usize; 3] {
        let c = self.corners(t);
        for i in 0..3 {
            let p = c[i];
            let q = c[(i + 1) % 3];
            if (p == a && q == b) || (p == b && q == a) {
                return [p, q, c[(i + 2) % 3]];
            }
        }
        c
    }

    fn neighbour_set(&self, v: usize) -> BTreeSet<usize> {
        let mut out = BTreeSet::new();
        for &t in &self.vt[v] {
            for k in 0..3 {
                let x = self.tri[t * 3 + k] as usize;
                if x != v {
                    out.insert(x);
                }
            }
        }
        out
    }

    fn neighbours(&self, v: usize) -> Vec<usize> {
        self.neighbour_set(v).into_iter().collect()
    }

    fn valence(&self, v: usize) -> usize {
        self.neighbour_set(v).len()
    }

    fn mark_boundaries(&mut self) {
        for t in 0..self.src.len() {
            let c = self.corners(t);
            for i in 0..3 {
                let a = c[i];
                let b = c[(i + 1) % 3];
                if self.edge_tris(a, b).len() == 1 {
                    self.boundary[a] = true;
                    self.boundary[b] = true;
                }
            }
        }
    }

    fn normal(&self, t: usize, moved: Option<(usize, Vec3)>) -> Vec3 {
        let c = self.corners(t);
        let at = |v: usize| match moved {
            Some((mv, pos)) if mv == v => pos,
            _ => self.p(v),
        };
        let a = at(c[0]);
        let b = at(c[1]);
        let d = at(c[2]);
        cross(sub(b, a), sub(d, a))
    }

    #[inline]
    fn edge_length(&self, a: usize, b: usize) -> f64 {
        length(sub(self.p(b), self.p(a)))
    }

    fn edges_around<I: IntoIterator<Item = usize>>(&self, vertices: I) -> Vec<u64> {
        let mut keys = BTreeSet::new();
        for v in vertices {
            if !self.alive[v] {
                continue;
            }
            for x in self.neighbour_set(v) {
                keys.insert(edge_key(v, x));
            }
        }
        keys.into_iter().collect()
    }

    fn collapse(&mut self, keep: usize, remove: usize, position: Vec3) {
        for x in self.neighbours(remove) {
            let from = edge_key(remove, x);
            let bits = self.flags.remove(&from).unwrap_or(0);
            if x == keep {
                continue;
            }
            let to = edge_key(keep, x);
            let merged = merge_bits(self.flags.get(&to).copied().unwrap_or(0), bits);
            if merged != 0 {
                self.flags.insert(to, merged);
            }
        }
        let remove_tris = self.vt[remove].clone();
        for t in remove_tris {
            let c = self.corners(t);
            if c[0] == keep || c[1] == keep || c[2] == keep {
                for v in c {
                    if let Some(pos) = self.vt[v].iter().position(|&x| x == t) {
                        self.vt[v].remove(pos);
                    }
                }
                self.tri[t * 3] = -1;
                self.triangles -= 1;
                continue;
            }
            for i in 0..3 {
                if self.tri[t * 3 + i] == remove as i32 {
                    self.tri[t * 3 + i] = keep as i32;
                }
            }
            self.vt[keep].push(t);
        }
        self.vt[remove].clear();
        self.alive[remove] = false;
        self.boundary[keep] = self.boundary[keep] || self.boundary[remove];
        self.set(keep, position);
    }

    fn split(&mut self, a: usize, b: usize, position: Vec3) -> usize {
        let around = self.edge_tris(a, b);
        let open = around.len() == 1;
        let m = self.add_vertex(position);
        self.boundary[m] = open;
        for t in around {
            let [p, q, c] = self.rotated(t, a, b);
            self.tri[t * 3] = p as i32;
            self.tri[t * 3 + 1] = m as i32;
            self.tri[t * 3 + 2] = c as i32;
            if let Some(pos) = self.vt[q].iter().position(|&x| x == t) {
                self.vt[q].remove(pos);
            }
            self.vt[m].push(t);
            let src = self.src[t];
            self.add_tri(m, q, c, src);
        }
        let bits = self.flags.remove(&edge_key(a, b)).unwrap_or(0);
        if bits != 0 {
            self.flags.insert(edge_key(a, m), bits);
            self.flags.insert(edge_key(m, b), bits);
        }
        m
    }

    fn flip(&mut self, a: usize, b: usize) {
        let Some((first, second)) = oriented_pair(self, a, b) else {
            return;
        };
        let c = self.rotated(first, a, b)[2];
        let d = self.rotated(second, a, b)[2];
        self.tri[first * 3] = c as i32;
        self.tri[first * 3 + 1] = a as i32;
        self.tri[first * 3 + 2] = d as i32;
        self.tri[second * 3] = d as i32;
        self.tri[second * 3 + 1] = b as i32;
        self.tri[second * 3 + 2] = c as i32;
        if let Some(pos) = self.vt[a].iter().position(|&x| x == second) {
            self.vt[a].remove(pos);
        }
        if let Some(pos) = self.vt[b].iter().position(|&x| x == first) {
            self.vt[b].remove(pos);
        }
        self.vt[c].push(second);
        self.vt[d].push(first);
    }
}

fn oriented_pair(w: &Work, a: usize, b: usize) -> Option<(usize, usize)> {
    let tris = w.edge_tris(a, b);
    if tris.len() != 2 {
        return None;
    }
    let (t1, t2) = (tris[0], tris[1]);
    let c = w.corners(t1);
    for i in 0..3 {
        if c[i] == a && c[(i + 1) % 3] == b {
            return Some((t1, t2));
        }
    }
    Some((t2, t1))
}

// ---- Setup ---------------------------------------------------------------------------------

struct Setup<'a> {
    mesh: &'a EditMesh,
    work: Work,
    selected: Vec<u8>,
    feature_mask: u32,
    pin_mask: u32,
    source_corners: Vec<i32>,
    source_face: Vec<i32>,
    source_halves: Vec<i32>,
    seg_corners: Vec<i32>,
    seg_bits: Vec<u32>,
    flag_order: Vec<u64>,
    scale: f64,
    shape_aware: bool,
}

fn mask_of(c: &RemeshJobConstraints, pred: fn(RemeshConstraintLevel) -> bool) -> u32 {
    let mut mask = 0u32;
    if pred(c.boundary) {
        mask |= F_BOUNDARY;
    }
    if pred(c.sharp) {
        mask |= F_SHARP;
    }
    if pred(c.seam) {
        mask |= F_SEAM | F_UV;
    }
    if pred(c.material) {
        mask |= F_MATERIAL;
    }
    if pred(c.label) {
        mask |= F_LABEL;
    }
    mask
}

fn corner_values_differ(mesh: &EditMesh, h1: i32, h2: i32) -> bool {
    for kind in CornerChannelKind::ALL {
        if mesh.channels[kind as usize].is_none() {
            continue;
        }
        let x = mesh.corner(kind, h1);
        let y = mesh.corner(kind, h2);
        if x.is_some() != y.is_some() {
            return true;
        }
        if let (Some(xv), Some(yv)) = (x, y) {
            if xv != yv {
                return true;
            }
        }
    }
    false
}

fn same_label(mesh: &EditMesh, f: i32, g: i32) -> bool {
    let fu = f as usize;
    let gu = g as usize;
    if mesh.f_label[fu] != mesh.f_label[gu] || mesh.f_role[fu] != mesh.f_role[gu] {
        return false;
    }
    for w in 0..mesh.tag_words {
        if mesh.f_tags[fu * mesh.tag_words + w] != mesh.f_tags[gu * mesh.tag_words + w] {
            return false;
        }
    }
    true
}

fn triangulate_face_halves(mesh: &EditMesh, f: i32) -> Vec<[i32; 3]> {
    let halves = mesh.face_halves(f);
    if halves.len() < 3 {
        return Vec::new();
    }
    let pts: Vec<Vec3> = halves
        .iter()
        .map(|&h| mesh.position(mesh.h_vert[h as usize]))
        .collect();
    if let Some(indices) = triangulate_loop(&pts) {
        let mut out = Vec::with_capacity(indices.len() / 3);
        for chunk in indices.chunks_exact(3) {
            out.push([halves[chunk[0]], halves[chunk[1]], halves[chunk[2]]]);
        }
        return out;
    }
    let mut out = Vec::with_capacity(halves.len() - 2);
    for i in 1..(halves.len() - 1) {
        out.push([halves[0], halves[i], halves[i + 1]]);
    }
    out
}

fn setup<'a>(mesh: &'a EditMesh, params: &RemeshJobParams) -> Setup<'a> {
    let fhw = mesh.face_high_water.max(0) as usize;
    let mut selected = vec![0u8; fhw];
    let faces: Vec<i32> = match &params.faces {
        None => mesh.faces(),
        Some(list) => list
            .iter()
            .copied()
            .filter(|&f| f >= 0 && (f as usize) < fhw && mesh.is_face_alive(f))
            .collect(),
    };
    for &f in &faces {
        selected[f as usize] = 1;
    }
    let vhw = mesh.vertex_high_water.max(0) as usize;
    let mut work = Work::new(&mesh.pos, vhw);
    for v in 0..vhw {
        work.alive[v] = mesh.is_vertex_alive(v as i32);
    }
    let mut source_corners = Vec::new();
    let mut source_face = Vec::new();
    let mut source_halves = Vec::new();
    for &f in &faces {
        for tri in triangulate_face_halves(mesh, f) {
            let a = mesh.h_vert[tri[0] as usize];
            let b = mesh.h_vert[tri[1] as usize];
            let c = mesh.h_vert[tri[2] as usize];
            work.add_tri(a as usize, b as usize, c as usize, f);
            source_corners.push(a);
            source_corners.push(b);
            source_corners.push(c);
            source_face.push(f);
            source_halves.push(tri[0]);
            source_halves.push(tri[1]);
            source_halves.push(tri[2]);
        }
    }
    work.mark_boundaries();
    let feature_mask = mask_of(&params.constraints, |l| l != RemeshConstraintLevel::Free) | F_BORDER;
    let pin_mask = mask_of(&params.constraints, |l| l == RemeshConstraintLevel::Pin) | F_BORDER;

    let mut seg_corners = Vec::new();
    let mut seg_bits = Vec::new();
    let mut flag_order = Vec::new();
    for e in mesh.edges() {
        let f1 = mesh.h_face[(e * 2) as usize];
        let f2 = mesh.h_face[(e * 2 + 1) as usize];
        let s1 = f1 != NONE && selected[f1 as usize] == 1;
        let s2 = f2 != NONE && selected[f2 as usize] == 1;
        if !s1 && !s2 {
            continue;
        }
        let [a, b] = mesh.edge_vertices(e);
        let mut bits = 0u32;
        if f1 == NONE || f2 == NONE {
            bits |= F_BOUNDARY;
        } else if s1 != s2 {
            bits |= F_BORDER;
        }
        let intent = mesh.e_flags[e as usize];
        if (intent & EDGE_SHARP) != 0 {
            bits |= F_SHARP | (((intent & CREASE_BITS) as u32) << F_CREASE_SHIFT);
        }
        if (intent & EDGE_SEAM) != 0 {
            bits |= F_SEAM;
        }
        if f1 != NONE && f2 != NONE {
            if mesh.f_material[f1 as usize] != mesh.f_material[f2 as usize] {
                bits |= F_MATERIAL;
            }
            if !same_label(mesh, f1, f2) {
                bits |= F_LABEL;
            }
            let h1 = e * 2;
            let h2 = e * 2 + 1;
            if corner_values_differ(mesh, h1, mesh.h_next[h2 as usize])
                || corner_values_differ(mesh, h2, mesh.h_next[h1 as usize])
            {
                bits |= F_UV;
            }
        }
        if bits == 0 {
            continue;
        }
        let key = edge_key(a as usize, b as usize);
        if work.flags.insert(key, bits).is_none() {
            flag_order.push(key);
        }
        if (bits & feature_mask) != 0 {
            seg_corners.push(a);
            seg_corners.push(b);
            seg_corners.push(b);
            seg_bits.push(bits & feature_mask);
        }
    }

    let mut counts: BTreeMap<usize, usize> = BTreeMap::new();
    for (&key, &bits) in &work.flags {
        let (a, b) = edge_ends(key);
        for v in [a, b] {
            if (bits & pin_mask) != 0 {
                work.vclass[v] = 2;
            }
            if (bits & feature_mask) != 0 {
                *counts.entry(v).or_insert(0) += 1;
                work.vfeat[v] |= bits & feature_mask;
            }
        }
    }
    for (v, count) in counts {
        if work.vclass[v] != 2 {
            work.vclass[v] = if count == 2 { 1 } else { 2 };
        }
    }

    let mut lo = [f64::INFINITY; 3];
    let mut hi = [f64::NEG_INFINITY; 3];
    for &v in &source_corners {
        let p = work.p(v as usize);
        for d in 0..3 {
            lo[d] = lo[d].min(p[d]);
            hi[d] = hi[d].max(p[d]);
        }
    }
    let scale = length(sub(hi, lo)).max(1e-9);
    let shape_aware = params.faces.is_none()
        && params.constraints.sharp != RemeshConstraintLevel::Free
        && !work
            .flags
            .values()
            .any(|&bits| (bits & (F_BOUNDARY | F_SEAM | F_UV | F_MATERIAL | F_LABEL)) != 0);

    Setup {
        mesh,
        work,
        selected,
        feature_mask,
        pin_mask,
        source_corners,
        source_face,
        source_halves,
        seg_corners,
        seg_bits,
        flag_order,
        scale,
        shape_aware,
    }
}

// ---- Collapse planning & validation --------------------------------------------------------

#[derive(Clone, Copy, PartialEq, Eq)]
enum CollapseKind {
    Free,
    Keep,
    Curve,
}

#[derive(Clone, Copy)]
struct CollapsePlan {
    keep: usize,
    remove: usize,
    kind: CollapseKind,
}

fn plan_collapse(w: &Work, feature_mask: u32, pin_mask: u32, a: usize, b: usize) -> Option<CollapsePlan> {
    let ca = w.vclass[a];
    let cb = w.vclass[b];
    let bits = w.flag(a, b);
    if (bits & pin_mask) != 0 {
        return None;
    }
    let along = (bits & feature_mask) != 0;
    if ca == 2 && cb == 2 {
        return None;
    }
    if ca == 0 && cb == 0 {
        if (bits & F_BOUNDARY) == 0
            && w.edge_tris(a, b).len() == 2
            && w.boundary[a]
            && w.boundary[b]
        {
            return None;
        }
        return Some(CollapsePlan {
            keep: a.min(b),
            remove: a.max(b),
            kind: CollapseKind::Free,
        });
    }
    if ca == 0 {
        return Some(CollapsePlan {
            keep: b,
            remove: a,
            kind: CollapseKind::Keep,
        });
    }
    if cb == 0 {
        return Some(CollapsePlan {
            keep: a,
            remove: b,
            kind: CollapseKind::Keep,
        });
    }
    if !along {
        return None;
    }
    if ca == 2 {
        return Some(CollapsePlan {
            keep: a,
            remove: b,
            kind: CollapseKind::Keep,
        });
    }
    if cb == 2 {
        return Some(CollapsePlan {
            keep: b,
            remove: a,
            kind: CollapseKind::Keep,
        });
    }
    Some(CollapsePlan {
        keep: a.min(b),
        remove: a.max(b),
        kind: CollapseKind::Curve,
    })
}

enum CollapseReject {
    LinkCondition,
    Foldover,
}

fn record_constraint_bits(bits: u32, out: &mut BlockedCollapseBreakdown) {
    if (bits & F_BOUNDARY) != 0 {
        out.boundary += 1;
    }
    if (bits & F_SHARP) != 0 {
        out.sharp += 1;
    }
    if (bits & (F_SEAM | F_UV)) != 0 {
        out.seam += 1;
    }
    if (bits & F_MATERIAL) != 0 {
        out.material += 1;
    }
    if (bits & F_LABEL) != 0 {
        out.label += 1;
    }
    if (bits & F_BORDER) != 0 {
        out.border += 1;
    }
}

fn classify_plan_blocker(
    w: &Work,
    feature_mask: u32,
    pin_mask: u32,
    a: usize,
    b: usize,
    out: &mut BlockedCollapseBreakdown,
) {
    let bits = w.flag(a, b);
    let pinned = bits & pin_mask;
    if pinned != 0 {
        record_constraint_bits(pinned, out);
        return;
    }
    let ca = w.vclass[a];
    let cb = w.vclass[b];
    if ca == 2 && cb == 2 {
        let feat = (w.vfeat[a] | w.vfeat[b]) & feature_mask;
        if feat != 0 {
            record_constraint_bits(feat, out);
        } else {
            out.border += 1;
        }
        return;
    }
    if ca == 0 && cb == 0 {
        if (bits & F_BOUNDARY) == 0
            && w.edge_tris(a, b).len() == 2
            && w.boundary[a]
            && w.boundary[b]
        {
            out.boundary += 1;
        }
        return;
    }
    if ca != 0 && cb != 0 && (bits & feature_mask) == 0 {
        let feat = (w.vfeat[a] | w.vfeat[b]) & feature_mask;
        if feat != 0 {
            record_constraint_bits(feat, out);
        } else {
            out.border += 1;
        }
    }
}

fn collapse_allowed_detailed(
    w: &Work,
    scale: f64,
    p: CollapsePlan,
    position: Vec3,
    max_length: f64,
    min_dot: f64,
) -> Option<CollapseReject> {
    let ring = w.edge_tris(p.keep, p.remove);
    if ring.is_empty() {
        return Some(CollapseReject::LinkCondition);
    }
    let opposite: HashSet<usize> = ring
        .iter()
        .map(|&t| w.rotated(t, p.keep, p.remove)[2])
        .collect();
    let na = w.neighbours(p.keep);
    let nb = w.neighbour_set(p.remove);
    for &x in &na {
        if nb.contains(&x) && !opposite.contains(&x) {
            return Some(CollapseReject::LinkCondition);
        }
    }
    for &c in &opposite {
        if w.valence(c) <= 3 && ring.len() == 2 {
            return Some(CollapseReject::LinkCondition);
        }
    }
    if na.len() + nb.len() < 5 + opposite.len() {
        return Some(CollapseReject::LinkCondition);
    }
    if max_length.is_finite() {
        for &x in &nb {
            if x == p.keep {
                continue;
            }
            if length(sub(w.p(x), position)) > max_length {
                return Some(CollapseReject::Foldover);
            }
        }
    }
    let tiny = sq(scale * 1e-7);
    for v in [p.keep, p.remove] {
        for &t in &w.vt[v] {
            let c = w.corners(t);
            if (c[0] == p.keep || c[1] == p.keep || c[2] == p.keep)
                && (c[0] == p.remove || c[1] == p.remove || c[2] == p.remove)
            {
                continue;
            }
            let before = w.normal(t, None);
            let after = w.normal(t, Some((v, position)));
            let lb = length(before);
            let la = length(after);
            if la * la <= tiny {
                return Some(CollapseReject::Foldover);
            }
            if lb > 0.0 && dot(before, after) < min_dot * la * lb {
                return Some(CollapseReject::Foldover);
            }
        }
    }
    None
}

fn collapse_allowed(
    w: &Work,
    scale: f64,
    p: CollapsePlan,
    position: Vec3,
    max_length: f64,
    min_dot: f64,
) -> bool {
    collapse_allowed_detailed(w, scale, p, position, max_length, min_dot).is_none()
}

// ---- Generalized N-dim Quadric & Min-Heap --------------------------------------------------

#[derive(Clone)]
struct Quadric {
    a: Vec<f64>,
    b: Vec<f64>,
    c: f64,
    area: f64,
    n: usize,
}

impl Quadric {
    fn new(n: usize) -> Self {
        Self {
            a: vec![0.0; n * n],
            b: vec![0.0; n],
            c: 0.0,
            area: 0.0,
            n,
        }
    }

    fn add(&mut self, q: &Quadric) {
        for i in 0..self.a.len() {
            self.a[i] += q.a[i];
        }
        for i in 0..self.n {
            self.b[i] += q.b[i];
        }
        self.c += q.c;
        self.area += q.area;
    }

    fn scale_err(&mut self, weight: f64) {
        for x in &mut self.a {
            *x *= weight;
        }
        for x in &mut self.b {
            *x *= weight;
        }
        self.c *= weight;
    }

    fn sum(&self, q: &Quadric) -> Quadric {
        let mut out = self.clone();
        out.add(q);
        out
    }

    fn evaluate(&self, v: &[f64]) -> f64 {
        let mut e = self.c;
        for i in 0..self.n {
            let mut row = 0.0;
            for j in 0..self.n {
                row += self.a[i * self.n + j] * v[j];
            }
            e += v[i] * row + 2.0 * self.b[i] * v[i];
        }
        e
    }

    fn triangle(n: usize, q0: &[f64], q1: &[f64], q2: &[f64], area: f64) -> Option<Self> {
        let mut e1 = vec![0.0; n];
        let mut l1_sq = 0.0;
        for i in 0..n {
            e1[i] = q1[i] - q0[i];
            l1_sq += e1[i] * e1[i];
        }
        let l1 = l1_sq.sqrt();
        if !(l1 > 0.0) {
            return None;
        }
        for i in 0..n {
            e1[i] /= l1;
        }
        let mut d2 = vec![0.0; n];
        let mut proj = 0.0;
        for i in 0..n {
            d2[i] = q2[i] - q0[i];
            proj += d2[i] * e1[i];
        }
        let mut e2 = vec![0.0; n];
        let mut l2_sq = 0.0;
        for i in 0..n {
            e2[i] = d2[i] - proj * e1[i];
            l2_sq += e2[i] * e2[i];
        }
        let l2 = l2_sq.sqrt();
        if !(l2 > 0.0) {
            return None;
        }
        for i in 0..n {
            e2[i] /= l2;
        }
        let mut q = Self::new(n);
        let mut p1 = 0.0;
        let mut p2 = 0.0;
        let mut q0_sq = 0.0;
        for i in 0..n {
            p1 += q0[i] * e1[i];
            p2 += q0[i] * e2[i];
            q0_sq += q0[i] * q0[i];
        }
        for i in 0..n {
            for j in 0..n {
                let id = if i == j { 1.0 } else { 0.0 };
                q.a[i * n + j] = area * (id - e1[i] * e1[j] - e2[i] * e2[j]);
            }
            q.b[i] = area * (p1 * e1[i] + p2 * e2[i] - q0[i]);
        }
        q.c = area * (q0_sq - p1 * p1 - p2 * p2);
        q.area = area;
        Some(q)
    }

    fn plane(n: usize, normal: Vec3, p: Vec3, weight: f64) -> Self {
        let mut q = Self::new(n);
        let d = -dot(normal, p);
        for i in 0..3 {
            for j in 0..3 {
                q.a[i * n + j] = weight * normal[i] * normal[j];
            }
            q.b[i] = weight * d * normal[i];
        }
        q.c = weight * d * d;
        q
    }
}

#[derive(Clone, Copy)]
struct HeapEntry {
    error: f64,
    cost: f64,
    key: u64,
    stamp: u64,
}

impl PartialEq for HeapEntry {
    fn eq(&self, other: &Self) -> bool {
        self.cost.to_bits() == other.cost.to_bits() && self.key == other.key
    }
}
impl Eq for HeapEntry {}

impl PartialOrd for HeapEntry {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl Ord for HeapEntry {
    fn cmp(&self, other: &Self) -> Ordering {
        // Reverse for min-heap: smaller cost, then smaller key has HIGHER priority.
        other
            .cost
            .total_cmp(&self.cost)
            .then_with(|| other.key.cmp(&self.key))
    }
}

fn contour_vertices(w: &Work, eyes: &[Vec3]) -> Vec<usize> {
    let mut out = Vec::new();
    for v in 0..w.alive.len() {
        let star = &w.vt[v];
        if star.is_empty() {
            continue;
        }
        let p = w.p(v);
        for &eye in eyes {
            let mut front = false;
            let mut back = false;
            let view = sub(p, eye);
            for &t in star {
                let s = dot(w.normal(t, None), view);
                if s < 0.0 {
                    front = true;
                } else if s > 0.0 {
                    back = true;
                }
            }
            if front && back {
                out.push(v);
                break;
            }
        }
    }
    out
}

fn vertex_normals(w: &Work) -> Vec<Vec3> {
    let mut normals = vec![[0.0; 3]; w.alive.len()];
    for t in 0..w.src.len() {
        if !w.is_tri_alive(t) {
            continue;
        }
        let n = w.normal(t, None);
        for v in w.corners(t) {
            normals[v][0] += n[0];
            normals[v][1] += n[1];
            normals[v][2] += n[2];
        }
    }
    for n in &mut normals {
        let l = length(*n);
        if l > 0.0 {
            n[0] /= l;
            n[1] /= l;
            n[2] /= l;
        }
    }
    normals
}

fn on_rim(w: &Work, v: usize) -> bool {
    w.boundary[v] || w.vfeat[v] != 0
}

fn repairs_needle(a: Vec3, b: Vec3, c: Vec3, d: Vec3, floor: f64) -> bool {
    let old = triangle_aspect(a, b, c).max(triangle_aspect(b, a, d));
    if !(old > floor) {
        return false;
    }
    triangle_aspect(c, a, d).max(triangle_aspect(d, b, c)) < old
}

fn relax_aspect(
    w: &mut Work,
    feature_mask: u32,
    around: &[usize],
    volume_tol: f64,
    floor: f64,
) -> Vec<usize> {
    let mut touched = Vec::new();
    for key in w.edges_around(around.iter().copied()) {
        let (a, b) = edge_ends(key);
        if !w.alive[a] || !w.alive[b] || (w.flag(a, b) & feature_mask) != 0 {
            continue;
        }
        let Some((t1, t2)) = oriented_pair(w, a, b) else {
            continue;
        };
        let c = w.rotated(t1, a, b)[2];
        let d = w.rotated(t2, a, b)[2];
        if c == d || !w.edge_tris(c, d).is_empty() || w.valence(a) <= 3 || w.valence(b) <= 3 {
            continue;
        }
        if on_rim(w, c) && on_rim(w, d) {
            continue;
        }
        let (pa, pb, pc, pd) = (w.p(a), w.p(b), w.p(c), w.p(d));
        if !repairs_needle(pa, pb, pc, pd, floor) {
            continue;
        }
        let n1 = w.normal(t1, None);
        let n2 = w.normal(t2, None);
        if dot(n1, n2) < FLIP_CREASE_DOT * length(n1) * length(n2) {
            continue;
        }
        let m1 = cross(sub(pa, pc), sub(pd, pc));
        let m2 = cross(sub(pb, pd), sub(pc, pd));
        if dot(m1, n1) <= 0.0 || dot(m2, n1) <= 0.0 {
            continue;
        }
        if dot(cross(sub(pb, pa), sub(pc, pa)), sub(pd, pa)).abs() / 6.0 > volume_tol {
            continue;
        }
        w.flip(a, b);
        touched.extend_from_slice(&[a, b, c, d]);
    }
    touched
}

// ---- Clearance helper wrapper --------------------------------------------------------------

struct ClearanceState {
    grid: ClearanceGrid,
    fixed: Vec<[i32; 3]>,
}

impl ClearanceState {
    fn build(s: &Setup, clearance: f64, mean_edge: f64) -> Self {
        let mut fixed = Vec::new();
        for f in s.mesh.faces() {
            if s.selected[f as usize] == 1 {
                continue;
            }
            for tri in triangulate_face_halves(s.mesh, f) {
                fixed.push([
                    s.mesh.h_vert[tri[0] as usize],
                    s.mesh.h_vert[tri[1] as usize],
                    s.mesh.h_vert[tri[2] as usize],
                ]);
            }
        }
        let mut grid = ClearanceGrid::new((2.0 * mean_edge).max(clearance), clearance);
        for id in 0..s.work.src.len() {
            let c = s.work.corners(id);
            grid.insert(id as i32, [s.work.p(c[0]), s.work.p(c[1]), s.work.p(c[2])]);
        }
        for (k, c) in fixed.iter().enumerate() {
            grid.insert(
                -(k as i32) - 1,
                [
                    s.work.p(c[0] as usize),
                    s.work.p(c[1] as usize),
                    s.work.p(c[2] as usize),
                ],
            );
        }
        Self { grid, fixed }
    }

    fn allows(&self, w: &Work, before: &[i32], after: &[([i32; 3], [Vec3; 3])]) -> bool {
        let fixed = &self.fixed;
        self.grid.allows(
            before,
            after,
            |id| {
                if id < 0 {
                    fixed.get((-id - 1) as usize).copied()
                } else {
                    let t = id as usize;
                    if t < w.src.len() && w.is_tri_alive(t) {
                        let c = w.corners(t);
                        Some([c[0] as i32, c[1] as i32, c[2] as i32])
                    } else {
                        None
                    }
                }
            },
            |v| w.p(v as usize),
        )
    }

    fn refresh(&mut self, w: &Work, before: &[i32], after: &[usize]) {
        for &id in before {
            self.grid.remove(id);
        }
        for &t in after {
            if w.is_tri_alive(t) {
                let c = w.corners(t);
                self.grid
                    .insert(t as i32, [w.p(c[0]), w.p(c[1]), w.p(c[2])]);
            }
        }
    }
}

// ---- Simplify (Garland-Heckbert QEM) -------------------------------------------------------

struct SimplifyStats {
    collapses: usize,
    blocked: usize,
    clearance_blocked: usize,
    last_error: f64,
    stopped_by_max_error: bool,
    breakdown: BlockedCollapseBreakdown,
}

fn run_simplify(
    s: &mut Setup,
    params: &RemeshJobParams,
    work: &mut WorkBudget,
) -> Result<SimplifyStats, KernelError> {
    let kind = params.quadric;
    let n = if kind == RemeshQuadricKind::Attribute { 6 } else { 3 };
    let normals = vertex_normals(&s.work);
    let mut edge_sum = 0.0;
    let mut edge_count = 0usize;
    for t in 0..s.work.src.len() {
        let [a, b, c] = s.work.corners(t);
        edge_sum += s.work.edge_length(a, b) + s.work.edge_length(b, c) + s.work.edge_length(c, a);
        edge_count += 3;
    }
    let attr_scale = if edge_count > 0 {
        edge_sum / (edge_count as f64)
    } else {
        1.0
    };
    let mut attr: Vec<Vec3> = normals
        .iter()
        .map(|m| [m[0] * attr_scale, m[1] * attr_scale, m[2] * attr_scale])
        .collect();

    let vec_of = |w: &Work, attr: &[Vec3], v: usize| -> Vec<f64> {
        let p = w.p(v);
        if n == 3 {
            vec![p[0], p[1], p[2]]
        } else {
            let a = attr[v];
            vec![p[0], p[1], p[2], a[0], a[1], a[2]]
        }
    };

    let mut quadrics: Vec<Quadric> = (0..s.work.alive.len()).map(|_| Quadric::new(n)).collect();
    for t in 0..s.work.src.len() {
        let [a, b, c] = s.work.corners(t);
        let area = length(s.work.normal(t, None)) / 2.0;
        let va = vec_of(&s.work, &attr, a);
        let vb = vec_of(&s.work, &attr, b);
        let vc = vec_of(&s.work, &attr, c);
        if let Some(q) = Quadric::triangle(n, &va, &vb, &vc, area) {
            quadrics[a].add(&q);
            quadrics[b].add(&q);
            quadrics[c].add(&q);
        }
    }

    for &key in &s.flag_order {
        let Some(&bits) = s.work.flags.get(&key) else {
            continue;
        };
        if (bits & s.feature_mask) == 0 {
            continue;
        }
        let (a, b) = edge_ends(key);
        let pa = s.work.p(a);
        let pb = s.work.p(b);
        let e = sub(pb, pa);
        let len2 = dot(e, e);
        for t in s.work.edge_tris(a, b) {
            let fn_ = s.work.normal(t, None);
            let c = cross(e, fn_);
            let l = length(c);
            if !(l > 0.0) {
                continue;
            }
            let q = Quadric::plane(n, [c[0] / l, c[1] / l, c[2] / l], pa, 10.0 * len2);
            quadrics[a].add(&q);
            quadrics[b].add(&q);
        }
    }

    if let Some(weight) = params.silhouette_weight {
        if weight > 0.0 && !params.silhouette_eyes.is_empty() {
            for v in contour_vertices(&s.work, &params.silhouette_eyes) {
                quadrics[v].scale_err(1.0 + weight);
            }
        }
    }

    let target = params.target_faces.unwrap_or(0);
    let max_error = params.max_error.unwrap_or(f64::INFINITY);

    let optimal = |w: &Work, quadrics: &[Quadric], attr: &[Vec3], p: CollapsePlan| -> (Vec<f64>, f64) {
        let q = quadrics[p.keep].sum(&quadrics[p.remove]);
        let ka = vec_of(w, attr, p.keep);
        let kb = vec_of(w, attr, p.remove);
        let x: Vec<f64> = match p.kind {
            CollapseKind::Keep => ka,
            CollapseKind::Curve => {
                let d: Vec<f64> = (0..n).map(|i| kb[i] - ka[i]).collect();
                let mut dad = 0.0;
                let mut dg = 0.0;
                for i in 0..n {
                    let mut row = 0.0;
                    let mut row_a = 0.0;
                    for j in 0..n {
                        row += q.a[i * n + j] * d[j];
                        row_a += q.a[i * n + j] * ka[j];
                    }
                    dad += d[i] * row;
                    dg += d[i] * (row_a + q.b[i]);
                }
                let t = if dad > 0.0 {
                    (-dg / dad).clamp(0.0, 1.0)
                } else {
                    0.5
                };
                (0..n).map(|i| ka[i] + t * d[i]).collect()
            }
            CollapseKind::Free => {
                let m: Vec<f64> = (0..n).map(|i| (ka[i] + kb[i]) / 2.0).collect();
                let mut rhs = vec![0.0; n];
                for i in 0..n {
                    let mut row = 0.0;
                    for j in 0..n {
                        row += q.a[i * n + j] * m[j];
                    }
                    rhs[i] = -(row + q.b[i]);
                }
                if kind == RemeshQuadricKind::Volume {
                    let local = |v: usize| -> Vec3 {
                        let q0 = w.p(v);
                        [q0[0] - m[0], q0[1] - m[1], q0[2] - m[2]]
                    };
                    let mut g = [0.0; 3];
                    let mut h = 0.0;
                    let mut star: BTreeSet<usize> = BTreeSet::new();
                    for &t in &w.vt[p.keep] {
                        star.insert(t);
                    }
                    for &t in &w.vt[p.remove] {
                        star.insert(t);
                    }
                    for t in star {
                        let c = w.corners(t);
                        if (c[0] == p.keep || c[1] == p.keep || c[2] == p.keep)
                            && (c[0] == p.remove || c[1] == p.remove || c[2] == p.remove)
                        {
                            let q0 = local(c[0]);
                            let q1 = local(c[1]);
                            let q2 = local(c[2]);
                            h += dot(q0, cross(q1, q2));
                            continue;
                        }
                        let i = if c[0] == p.keep || c[0] == p.remove {
                            0
                        } else if c[1] == p.keep || c[1] == p.remove {
                            1
                        } else {
                            2
                        };
                        let pv = local(c[i]);
                        let pb = local(c[(i + 1) % 3]);
                        let pc = local(c[(i + 2) % 3]);
                        let nb = cross(pb, pc);
                        g[0] += nb[0];
                        g[1] += nb[1];
                        g[2] += nb[2];
                        h += dot(nb, pv);
                    }
                    let mut kkt = [0.0; 16];
                    for i in 0..3 {
                        for j in 0..3 {
                            kkt[i * 4 + j] = q.a[i * n + j];
                        }
                        kkt[i * 4 + 3] = g[i];
                        kkt[12 + i] = g[i];
                    }
                    let (sx, rank) = solve_symmetric(4, &kkt, &[rhs[0], rhs[1], rhs[2], h], 1e-12);
                    if rank == 4 && length(g) > 0.0 {
                        vec![m[0] + sx[0], m[1] + sx[1], m[2] + sx[2]]
                    } else {
                        let (px, _) = solve_symmetric(n, &q.a, &rhs, 1e-9);
                        (0..n).map(|i| m[i] + px[i]).collect()
                    }
                } else {
                    let (px, _) = solve_symmetric(n, &q.a, &rhs, 1e-9);
                    (0..n).map(|i| m[i] + px[i]).collect()
                }
            }
        };
        let value = q.evaluate(&x).max(0.0);
        let error = (value / q.area.max(1e-300)).sqrt();
        (x, error)
    };

    let mut stamps: HashMap<u64, u64> = HashMap::new();
    let mut heap: BinaryHeap<HeapEntry> = BinaryHeap::new();
    let mut stamp = 0u64;
    let feature_mask = s.feature_mask;
    let pin_mask = s.pin_mask;
    let shape_aware = s.shape_aware;
    let scale = s.scale;

    let schedule = |w: &Work,
                    quadrics: &[Quadric],
                    attr: &[Vec3],
                    stamps: &mut HashMap<u64, u64>,
                    heap: &mut BinaryHeap<HeapEntry>,
                    stamp: &mut u64,
                    a: usize,
                    b: usize| {
        let key = edge_key(a, b);
        let Some(p) = plan_collapse(w, feature_mask, pin_mask, a, b) else {
            stamps.remove(&key);
            return;
        };
        let (_, error) = optimal(w, quadrics, attr, p);
        *stamp += 1;
        stamps.insert(key, *stamp);
        let (a0, b0) = edge_ends(key);
        let cost = if shape_aware {
            error + SHAPE_WEIGHT * w.edge_length(a0, b0)
        } else {
            error
        };
        heap.push(HeapEntry {
            error,
            cost,
            key,
            stamp: *stamp,
        });
    };

    let init_edges = s.work.edges_around(0..s.work.alive.len());
    for key in init_edges {
        let (a, b) = edge_ends(key);
        schedule(
            &s.work,
            &quadrics,
            &attr,
            &mut stamps,
            &mut heap,
            &mut stamp,
            a,
            b,
        );
    }
    work.spend(s.work.src.len() * 4)?;

    let mut grid = params
        .clearance
        .map(|cl| ClearanceState::build(s, cl, attr_scale));

    let mut collapses = 0usize;
    let mut blocked = 0usize;
    let mut clearance_blocked = 0usize;
    let mut last_error = 0.0;
    let mut stopped_by_max_error = false;
    let mut breakdown = BlockedCollapseBreakdown::default();

    while let Some(entry) = heap.pop() {
        if s.work.triangles <= target {
            break;
        }
        if stamps.get(&entry.key).copied() != Some(entry.stamp) {
            continue;
        }
        if entry.error > max_error {
            stopped_by_max_error = true;
            break;
        }
        work.spend(16)?;
        let (a, b) = edge_ends(entry.key);
        stamps.remove(&entry.key);
        if !s.work.alive[a] || !s.work.alive[b] || s.work.edge_tris(a, b).is_empty() {
            continue;
        }
        let Some(p) = plan_collapse(&s.work, feature_mask, pin_mask, a, b) else {
            continue;
        };
        let (best_x, best_err) = optimal(&s.work, &quadrics, &attr, p);
        if best_err > entry.error * (1.0 + 1e-9) {
            schedule(
                &s.work,
                &quadrics,
                &attr,
                &mut stamps,
                &mut heap,
                &mut stamp,
                a,
                b,
            );
            continue;
        }
        let position = [best_x[0], best_x[1], best_x[2]];
        if let Some(reject) =
            collapse_allowed_detailed(&s.work, scale, p, position, f64::INFINITY, MIN_NORMAL_DOT)
        {
            blocked += 1;
            match reject {
                CollapseReject::LinkCondition => breakdown.link_condition += 1,
                CollapseReject::Foldover => breakdown.foldover += 1,
            }
            continue;
        }
        let mut star_set: BTreeSet<usize> = BTreeSet::new();
        for &t in &s.work.vt[p.keep] {
            star_set.insert(t);
        }
        for &t in &s.work.vt[p.remove] {
            star_set.insert(t);
        }
        let star: Vec<usize> = star_set.into_iter().collect();

        if let Some(max_aspect) = params.max_aspect {
            let mut old_max = 0.0f64;
            let mut next_max = 0.0f64;
            for &t in &star {
                let c = s.work.corners(t);
                old_max = old_max.max(triangle_aspect(
                    s.work.p(c[0]),
                    s.work.p(c[1]),
                    s.work.p(c[2]),
                ));
                if (c[0] == p.keep || c[1] == p.keep || c[2] == p.keep)
                    && (c[0] == p.remove || c[1] == p.remove || c[2] == p.remove)
                {
                    continue;
                }
                let at = |v: usize| {
                    if v == p.keep || v == p.remove {
                        position
                    } else {
                        s.work.p(v)
                    }
                };
                next_max = next_max.max(triangle_aspect(at(c[0]), at(c[1]), at(c[2])));
            }
            if next_max > max_aspect && next_max > old_max {
                blocked += 1;
                breakdown.max_aspect += 1;
                continue;
            }
        }
        if let Some(max_valence) = params.max_valence {
            let mut around = s.work.neighbour_set(p.keep);
            for x in s.work.neighbour_set(p.remove) {
                around.insert(x);
            }
            around.remove(&p.keep);
            around.remove(&p.remove);
            if around.len() > max_valence {
                blocked += 1;
                breakdown.max_valence += 1;
                continue;
            }
        }
        if let Some(ref g) = grid {
            let before_ids: Vec<i32> = star.iter().map(|&t| t as i32).collect();
            let mut after = Vec::new();
            for &t in &star {
                let c = s.work.corners(t);
                if (c[0] == p.keep || c[1] == p.keep || c[2] == p.keep)
                    && (c[0] == p.remove || c[1] == p.remove || c[2] == p.remove)
                {
                    continue;
                }
                let nc = [
                    if c[0] == p.remove { p.keep } else { c[0] },
                    if c[1] == p.remove { p.keep } else { c[1] },
                    if c[2] == p.remove { p.keep } else { c[2] },
                ];
                let pts = [
                    if nc[0] == p.keep { position } else { s.work.p(nc[0]) },
                    if nc[1] == p.keep { position } else { s.work.p(nc[1]) },
                    if nc[2] == p.keep { position } else { s.work.p(nc[2]) },
                ];
                after.push(([nc[0] as i32, nc[1] as i32, nc[2] as i32], pts));
            }
            work.spend(after.len() * 32)?;
            if !g.allows(&s.work, &before_ids, &after) {
                blocked += 1;
                clearance_blocked += 1;
                breakdown.clearance += 1;
                continue;
            }
        }
        let merged = quadrics[p.keep].sum(&quadrics[p.remove]);
        let star_i32: Vec<i32> = star.iter().map(|&t| t as i32).collect();
        s.work.collapse(p.keep, p.remove, position);
        if let Some(ref mut g) = grid {
            g.refresh(&s.work, &star_i32, &s.work.vt[p.keep]);
        }
        quadrics[p.keep] = merged;
        let flipped = if grid.is_none() && shape_aware {
            relax_aspect(
                &mut s.work,
                feature_mask,
                &[p.keep],
                VOLUME_TOLERANCE * scale * scale * scale,
                NEEDLE_ASPECT,
            )
        } else {
            Vec::new()
        };
        if n == 6 {
            let m = [best_x[3], best_x[4], best_x[5]];
            let l = length(m);
            attr[p.keep] = if l > 0.0 {
                [
                    (m[0] / l) * attr_scale,
                    (m[1] / l) * attr_scale,
                    (m[2] / l) * attr_scale,
                ]
            } else {
                m
            };
        }
        collapses += 1;
        last_error = entry.error;
        let mut around_vs = Vec::with_capacity(1 + flipped.len());
        around_vs.push(p.keep);
        around_vs.extend_from_slice(&flipped);
        for key in s.work.edges_around(around_vs) {
            let (x, y) = edge_ends(key);
            schedule(
                &s.work,
                &quadrics,
                &attr,
                &mut stamps,
                &mut heap,
                &mut stamp,
                x,
                y,
            );
        }
    }

    if grid.is_none() && shape_aware {
        let all_vs: Vec<usize> = (0..s.work.alive.len()).collect();
        for _round in 0..FINAL_RELAX_ROUNDS {
            if relax_aspect(
                &mut s.work,
                feature_mask,
                &all_vs,
                VOLUME_TOLERANCE * scale * scale * scale,
                FINAL_RELAX_FLOOR,
            )
            .is_empty()
            {
                break;
            }
        }
    }

    if s.work.triangles > target && !stopped_by_max_error {
        for key in s.work.edges_around(0..s.work.alive.len()) {
            let (a, b) = edge_ends(key);
            if plan_collapse(&s.work, feature_mask, pin_mask, a, b).is_none() {
                classify_plan_blocker(&s.work, feature_mask, pin_mask, a, b, &mut breakdown);
            }
        }
    }

    Ok(SimplifyStats {
        collapses,
        blocked,
        clearance_blocked,
        last_error,
        stopped_by_max_error,
        breakdown,
    })
}

// ---- Surface projection & direction metric -------------------------------------------------

struct SurfaceTools {
    surface: PrimitiveGrid,
    curves: PrimitiveGrid,
    source_corners: Vec<i32>,
    seg_bits: Vec<u32>,
}

impl SurfaceTools {
    fn new(s: &Setup) -> Self {
        Self {
            surface: PrimitiveGrid::new(s.work.pos.clone(), s.source_corners.clone(), None),
            curves: PrimitiveGrid::new(s.work.pos.clone(), s.seg_corners.clone(), None),
            source_corners: s.source_corners.clone(),
            seg_bits: s.seg_bits.clone(),
        }
    }

    fn project_as(&mut self, bits: u32, p: Vec3, work: &mut WorkBudget) -> Vec3 {
        if bits != 0 {
            let seg_bits = &self.seg_bits;
            if let Some(hit) = self
                .curves
                .closest(p, |t| (seg_bits[t] & bits) != 0, |k| work.add_unchecked(k))
            {
                return hit.point;
            }
        }
        match self
            .surface
            .closest(p, |_| true, |k| work.add_unchecked(k))
        {
            Some(hit) => hit.point,
            None => p,
        }
    }

    fn project(&mut self, w: &Work, v: usize, p: Vec3, work: &mut WorkBudget) -> Vec3 {
        let bits = if w.vclass[v] == 1 { w.vfeat[v] } else { 0 };
        self.project_as(bits, p, work)
    }

    fn off_surface(&mut self, p: Vec3, work: &mut WorkBudget) -> f64 {
        match self
            .surface
            .closest(p, |_| true, |k| work.add_unchecked(k))
        {
            Some(hit) => hit.distance2.sqrt(),
            None => 0.0,
        }
    }

    fn interpolate(&mut self, values: &[f64], p: Vec3, fallback: f64, work: &mut WorkBudget) -> f64 {
        let Some(hit) = self
            .surface
            .closest(p, |_| true, |k| work.add_unchecked(k))
        else {
            return fallback;
        };
        let c = &self.source_corners;
        let v0 = c[hit.index * 3] as usize;
        let v1 = c[hit.index * 3 + 1] as usize;
        let v2 = c[hit.index * 3 + 2] as usize;
        hit.weights[0] * values.get(v0).copied().unwrap_or(fallback)
            + hit.weights[1] * values.get(v1).copied().unwrap_or(fallback)
            + hit.weights[2] * values.get(v2).copied().unwrap_or(fallback)
    }

    fn direction_at(&mut self, field: &[f64], p: Vec3, work: &mut WorkBudget) -> Option<Vec3> {
        let hit = self
            .surface
            .closest(p, |_| true, |k| work.add_unchecked(k))?;
        let c = &self.source_corners;
        let mut out = [0.0; 3];
        let mut first: Option<Vec3> = None;
        for k in 0..3 {
            let v = c[hit.index * 3 + k] as usize;
            let d = [field[v * 3], field[v * 3 + 1], field[v * 3 + 2]];
            if d[0] == 0.0 && d[1] == 0.0 && d[2] == 0.0 {
                continue;
            }
            let sign = match first {
                None => 1.0,
                Some(f) if dot(f, d) >= 0.0 => 1.0,
                _ => -1.0,
            };
            if first.is_none() {
                first = Some(d);
            }
            let wk = hit.weights[k];
            out[0] += sign * wk * d[0];
            out[1] += sign * wk * d[1];
            out[2] += sign * wk * d[2];
        }
        let l = length(out);
        if l > 0.0 {
            Some([out[0] / l, out[1] / l, out[2] / l])
        } else {
            None
        }
    }
}

struct DirectionMetric {
    field: Option<LineField>,
    active: bool,
    largest: f64,
    anisotropy: f64,
    input_anisotropy: Vec<f64>,
    vertex_anisotropy: Vec<Option<f64>>,
    dir: Vec<Option<Vec3>>,
}

impl DirectionMetric {
    fn build(s: &Setup, dir_opt: Option<&RemeshJobDirection>) -> Self {
        let Some(opt) = dir_opt else {
            return Self {
                field: None,
                active: false,
                largest: 1.0,
                anisotropy: 1.0,
                input_anisotropy: Vec::new(),
                vertex_anisotropy: Vec::new(),
                dir: Vec::new(),
            };
        };
        let mut constraints: Vec<(usize, usize)> = Vec::new();
        for chunk in s.seg_corners.chunks_exact(3) {
            constraints.push((chunk[0] as usize, chunk[1] as usize));
        }
        for chunk in opt.constrain.chunks_exact(2) {
            constraints.push((chunk[0] as usize, chunk[1] as usize));
        }
        let field = match &opt.guides {
            RemeshDirectionGuides::Principal => build_line_field::<fn(usize, Vec3, Vec3) -> Option<Vec3>>(
                &s.work.pos,
                &s.source_corners,
                true,
                &constraints,
                None,
            ),
            RemeshDirectionGuides::Guides(guides) => {
                let source_face = &s.source_face;
                build_line_field(
                    &s.work.pos,
                    &s.source_corners,
                    false,
                    &constraints,
                    Some(|t: usize, centroid: Vec3, normal: Vec3| {
                        let f = source_face[t];
                        let g = guides
                            .iter()
                            .find(|x| x.faces.as_ref().is_none_or(|fs| fs.contains(&f)))?;
                        flow_at(&g.flow, centroid, normal)
                    }),
                )
            }
        };

        let anisotropy = opt.anisotropy;
        let mut vertex_anisotropy: Vec<Option<f64>> = Vec::new();
        let mut input_anisotropy: Vec<f64> = Vec::new();
        if let RemeshDirectionGuides::Guides(guides) = &opt.guides {
            if guides
                .iter()
                .any(|g| g.anisotropy.is_some_and(|a| a != anisotropy))
            {
                let nv = s.work.alive.len();
                let mut sum = vec![0.0; nv];
                let mut count = vec![0usize; nv];
                for t in 0..(s.source_corners.len() / 3) {
                    let f = s.source_face[t];
                    let val = guides
                        .iter()
                        .find(|x| x.faces.as_ref().is_none_or(|fs| fs.contains(&f)))
                        .and_then(|g| g.anisotropy)
                        .unwrap_or(anisotropy);
                    for k in 0..3 {
                        let v = s.source_corners[t * 3 + k] as usize;
                        sum[v] += val;
                        count[v] += 1;
                    }
                }
                vertex_anisotropy.resize(nv, None);
                input_anisotropy.resize(nv, anisotropy);
                for v in 0..nv {
                    if count[v] > 0 {
                        let val = sum[v] / (count[v] as f64);
                        vertex_anisotropy[v] = Some(val);
                        input_anisotropy[v] = val;
                    }
                }
            }
        }
        let active = anisotropy > 1.0
            || vertex_anisotropy
                .iter()
                .any(|&a| a.is_some_and(|v| v > 1.0));
        let mut largest = anisotropy;
        for &a in &vertex_anisotropy {
            if let Some(v) = a {
                largest = largest.max(v);
            }
        }
        let mut dir = Vec::new();
        if active {
            dir.resize(s.work.alive.len(), None);
            for v in 0..s.work.alive.len() {
                let d = [
                    field.field.get(v * 3).copied().unwrap_or(0.0),
                    field.field.get(v * 3 + 1).copied().unwrap_or(0.0),
                    field.field.get(v * 3 + 2).copied().unwrap_or(0.0),
                ];
                if d[0] != 0.0 || d[1] != 0.0 || d[2] != 0.0 {
                    dir[v] = Some(d);
                }
            }
        }
        Self {
            field: Some(field),
            active,
            largest,
            anisotropy,
            input_anisotropy,
            vertex_anisotropy,
            dir,
        }
    }

    fn anisotropy_of(&self, v: usize) -> f64 {
        self.vertex_anisotropy
            .get(v)
            .and_then(|&x| x)
            .unwrap_or(self.anisotropy)
    }

    fn track(&mut self, tools: &mut SurfaceTools, v: usize, at: Vec3, work: &mut WorkBudget) {
        if !self.active {
            return;
        }
        let Some(ref field) = self.field else {
            return;
        };
        if v >= self.dir.len() {
            self.dir.resize(v + 1, None);
        }
        self.dir[v] = tools.direction_at(&field.field, at, work);
        if !self.input_anisotropy.is_empty() {
            if v >= self.vertex_anisotropy.len() {
                self.vertex_anisotropy.resize(v + 1, None);
            }
            self.vertex_anisotropy[v] =
                Some(tools.interpolate(&self.input_anisotropy, at, self.anisotropy, work));
        }
    }

    fn length(&self, w: &Work, a: usize, b: usize) -> f64 {
        if !self.active {
            return w.edge_length(a, b);
        }
        let d = sub(w.p(b), w.p(a));
        let da = self.dir.get(a).and_then(|&x| x);
        let db = self.dir.get(b).and_then(|&x| x);
        let u = match (da, db) {
            (None, y) => y,
            (x, None) => x,
            (Some(x), Some(y)) => Some(if dot(x, y) >= 0.0 {
                [x[0] + y[0], x[1] + y[1], x[2] + y[2]]
            } else {
                [x[0] - y[0], x[1] - y[1], x[2] - y[2]]
            }),
        };
        let l2 = dot(d, d);
        let Some(u) = u else {
            return l2.sqrt();
        };
        let ul = length(u);
        if ul == 0.0 {
            return l2.sqrt();
        }
        let along = dot(d, u) / ul;
        let across2 = (l2 - along * along).max(0.0);
        let k = (self.anisotropy_of(a) + self.anisotropy_of(b)) / 2.0;
        ((along * along) / k + across2 * k).sqrt()
    }

    fn flips(&self, w: &Work, a: usize, b: usize, c: usize, d: usize) -> bool {
        self.length(w, c, d) < 0.95 * self.length(w, a, b)
    }
}

// ---- Curvature-adaptive sizing -------------------------------------------------------------

fn adaptive_sizes(w: &Work, target: f64, error: f64, min_edge: f64) -> Vec<f64> {
    let normals = vertex_normals(w);
    let mut size: Vec<f64> = (0..w.alive.len())
        .map(|v| {
            if !w.alive[v] || w.vt[v].is_empty() {
                return target;
            }
            let n = normals[v];
            let p = w.p(v);
            let mut k = 0.0f64;
            for x in w.neighbours(v) {
                let m = normals[x];
                let d = length(sub(p, w.p(x)));
                if d > 0.0 {
                    k = k.max(length(sub(n, m)) / d);
                }
            }
            if k == 0.0 {
                return target;
            }
            let h2 = (6.0 * error) / k - 3.0 * error * error;
            let h = if h2 > 0.0 { h2.sqrt() } else { min_edge };
            h.clamp(min_edge, target)
        })
        .collect();

    let mut heap: BinaryHeap<HeapEntry> = BinaryHeap::new();
    for (v, &h) in size.iter().enumerate() {
        if !w.alive[v] {
            continue;
        }
        heap.push(HeapEntry {
            error: h,
            cost: h,
            key: v as u64,
            stamp: 0,
        });
    }
    let mut done = vec![false; size.len()];
    while let Some(entry) = heap.pop() {
        let v = entry.key as usize;
        if done[v] || entry.error > size[v] {
            continue;
        }
        done[v] = true;
        for x in w.neighbours(v) {
            let graded = size[v] + SIZE_GRADATION * w.edge_length(v, x);
            if graded < size[x] {
                size[x] = graded;
                heap.push(HeapEntry {
                    error: graded,
                    cost: graded,
                    key: x as u64,
                    stamp: 0,
                });
            }
        }
    }
    size
}

// ---- Isotropic (and line-field anisotropic) remeshing --------------------------------------

struct IsotropicStats {
    splits: usize,
    collapses: usize,
    flips: usize,
    clearance_blocked: usize,
    iterations: usize,
    normal_flips_prevented: usize,
    field: Option<(usize, f64)>,
}

fn run_isotropic(
    s: &mut Setup,
    params: &RemeshJobParams,
    work: &mut WorkBudget,
) -> Result<IsotropicStats, KernelError> {
    let target = params.target_edge_length.unwrap_or(0.1);
    let speed = params.smoothing.unwrap_or(0.1);
    let iterations = params.iterations.unwrap_or(1);
    let mut tools = SurfaceTools::new(s);
    let mut metric = DirectionMetric::build(s, params.direction.as_ref());
    let largest = metric.largest;

    let field_sizes: Option<Vec<f64>> = match params.adaptive {
        Some((error, min_edge)) if min_edge < target => {
            Some(adaptive_sizes(&s.work, target, error, min_edge))
        }
        _ => None,
    };
    let mut size: Vec<f64> = field_sizes.clone().unwrap_or_default();
    let size_of = |size: &[f64], v: usize| size.get(v).copied().unwrap_or(target);
    let edge_target = |size: &[f64], a: usize, b: usize| size_of(size, a).min(size_of(size, b));

    let mut grid = params
        .clearance
        .map(|cl| ClearanceState::build(s, cl, target));
    let mut clearance_blocked = 0usize;

    let feature_mask = s.feature_mask;
    let pin_mask = s.pin_mask;
    let scale = s.scale;
    let shape_aware = s.shape_aware;

    let mut splits = 0usize;
    let mut collapses = 0usize;
    let mut flips = 0usize;
    let mut prevented = 0usize;
    let mut dirty: BTreeSet<usize> = (0..s.work.alive.len())
        .filter(|&v| s.work.alive[v])
        .collect();
    let mut ran = 0usize;

    let midpoint = |w: &Work, a: usize, b: usize| -> Vec3 {
        let p = w.p(a);
        let q = w.p(b);
        [(p[0] + q[0]) / 2.0, (p[1] + q[1]) / 2.0, (p[2] + q[2]) / 2.0]
    };

    for _iter in 0..iterations {
        if dirty.is_empty() {
            break;
        }
        ran += 1;
        let mut touched: BTreeSet<usize> = BTreeSet::new();

        // 1. Split long edges, longest first.
        let mut pending: Vec<usize> = dirty.iter().copied().collect();
        let max_rounds = if shape_aware && !metric.active {
            MAX_SPLIT_ROUNDS
        } else {
            1
        };
        for _round in 0..max_rounds {
            let mut round_touched: BTreeSet<usize> = BTreeSet::new();
            let mut long: Vec<(u64, f64)> = s
                .work
                .edges_around(pending.iter().copied())
                .into_iter()
                .filter_map(|key| {
                    let (a, b) = edge_ends(key);
                    let len = metric.length(&s.work, a, b);
                    let hi = (4.0 / 3.0) * edge_target(&size, a, b);
                    if len > hi {
                        Some((key, len))
                    } else {
                        None
                    }
                })
                .collect();
            long.sort_by(|x, y| y.1.total_cmp(&x.1).then_with(|| x.0.cmp(&y.0)));
            let long_len = long.len();
            for (key, _) in long {
                let (a, b) = edge_ends(key);
                if !s.work.alive[a] || !s.work.alive[b] || s.work.edge_tris(a, b).is_empty() {
                    continue;
                }
                let hi = (4.0 / 3.0) * edge_target(&size, a, b);
                if metric.length(&s.work, a, b) <= hi || (s.work.flag(a, b) & pin_mask) != 0 {
                    continue;
                }
                let bits = s.work.flag(a, b) & feature_mask;
                let around = s.work.edge_tris(a, b);
                let mid = midpoint(&s.work, a, b);
                if let Some(ref g) = grid {
                    let at = tools.project_as(bits, mid, work);
                    let before_ids: Vec<i32> = around.iter().map(|&t| t as i32).collect();
                    let mut after = Vec::with_capacity(around.len() * 2);
                    for &t in &around {
                        let [p, q, c] = s.work.rotated(t, a, b);
                        after.push(([p as i32, -1, c as i32], [s.work.p(p), at, s.work.p(c)]));
                        after.push(([-1, q as i32, c as i32], [at, s.work.p(q), s.work.p(c)]));
                    }
                    if !g.allows(&s.work, &before_ids, &after) {
                        clearance_blocked += 1;
                        prevented += 1;
                        continue;
                    }
                }
                let m = s.work.split(a, b, mid);
                if bits != 0 {
                    s.work.vclass[m] = 1;
                    s.work.vfeat[m] = bits;
                }
                let proj = tools.project(&s.work, m, s.work.p(m), work);
                s.work.set(m, proj);
                if let Some(ref fs) = field_sizes {
                    if m >= size.len() {
                        size.resize(m + 1, target);
                    }
                    size[m] = tools.interpolate(fs, proj, target, work);
                }
                metric.track(&mut tools, m, proj, work);
                if let Some(ref mut g) = grid {
                    let before_ids: Vec<i32> = around.iter().map(|&t| t as i32).collect();
                    g.refresh(&s.work, &before_ids, &s.work.vt[m]);
                }
                splits += 1;
                touched.insert(a);
                touched.insert(b);
                touched.insert(m);
                for x in s.work.neighbours(m) {
                    touched.insert(x);
                }
                round_touched.insert(a);
                round_touched.insert(b);
                round_touched.insert(m);
            }
            work.spend(long_len * 8 + 1)?;
            if round_touched.is_empty() {
                break;
            }
            pending = round_touched.into_iter().collect();
        }

        // 2. Collapse short edges, shortest first.
        let active: BTreeSet<usize> = dirty.union(&touched).copied().collect();
        let mut short: Vec<(u64, f64)> = s
            .work
            .edges_around(active.iter().copied())
            .into_iter()
            .filter_map(|key| {
                let (a, b) = edge_ends(key);
                let len = metric.length(&s.work, a, b);
                let lo = (4.0 / 5.0) * edge_target(&size, a, b);
                if len < lo {
                    Some((key, len))
                } else {
                    None
                }
            })
            .collect();
        short.sort_by(|x, y| x.1.total_cmp(&y.1).then_with(|| x.0.cmp(&y.0)));
        let short_len = short.len();
        for (key, _) in short {
            let (a, b) = edge_ends(key);
            if !s.work.alive[a] || !s.work.alive[b] || s.work.edge_tris(a, b).is_empty() {
                continue;
            }
            let lo = (4.0 / 5.0) * edge_target(&size, a, b);
            if metric.length(&s.work, a, b) >= lo {
                continue;
            }
            let Some(p) = plan_collapse(&s.work, feature_mask, pin_mask, a, b) else {
                continue;
            };
            let mut position = if p.kind == CollapseKind::Keep {
                s.work.p(p.keep)
            } else {
                midpoint(&s.work, a, b)
            };
            if p.kind != CollapseKind::Keep {
                position = tools.project(&s.work, p.keep, position, work);
            }
            let hi = (4.0 / 3.0) * edge_target(&size, a, b);
            let allowed = collapse_allowed(
                &s.work,
                scale,
                p,
                position,
                0.9 * hi * largest.sqrt(),
                REMESH_NORMAL_DOT,
            );
            let faithful = if allowed {
                let dev = edge_target(&size, p.keep, p.remove) / 16.0;
                let mut ok_dev = true;
                'outer: for v in [p.keep, p.remove] {
                    for &t in &s.work.vt[v] {
                        let c = s.work.corners(t);
                        if (c[0] == p.keep || c[1] == p.keep || c[2] == p.keep)
                            && (c[0] == p.remove || c[1] == p.remove || c[2] == p.remove)
                        {
                            continue;
                        }
                        let mut q = [0.0; 3];
                        for x in c {
                            let r = if x == p.keep || x == p.remove {
                                position
                            } else {
                                s.work.p(x)
                            };
                            q[0] += r[0] / 3.0;
                            q[1] += r[1] / 3.0;
                            q[2] += r[2] / 3.0;
                        }
                        if tools.off_surface(q, work) > dev {
                            ok_dev = false;
                            break 'outer;
                        }
                    }
                }
                ok_dev
            } else {
                false
            };
            if !allowed || !faithful {
                prevented += 1;
                continue;
            }
            let mut star_set: BTreeSet<usize> = BTreeSet::new();
            for &t in &s.work.vt[p.keep] {
                star_set.insert(t);
            }
            for &t in &s.work.vt[p.remove] {
                star_set.insert(t);
            }
            let star: Vec<i32> = star_set.iter().map(|&t| t as i32).collect();
            if let Some(ref g) = grid {
                let mut after = Vec::new();
                for &t in &star_set {
                    let c = s.work.corners(t);
                    if (c[0] == p.keep || c[1] == p.keep || c[2] == p.keep)
                        && (c[0] == p.remove || c[1] == p.remove || c[2] == p.remove)
                    {
                        continue;
                    }
                    let nc = [
                        if c[0] == p.remove { p.keep } else { c[0] },
                        if c[1] == p.remove { p.keep } else { c[1] },
                        if c[2] == p.remove { p.keep } else { c[2] },
                    ];
                    let pts = [
                        if nc[0] == p.keep { position } else { s.work.p(nc[0]) },
                        if nc[1] == p.keep { position } else { s.work.p(nc[1]) },
                        if nc[2] == p.keep { position } else { s.work.p(nc[2]) },
                    ];
                    after.push(([nc[0] as i32, nc[1] as i32, nc[2] as i32], pts));
                }
                if !g.allows(&s.work, &star, &after) {
                    clearance_blocked += 1;
                    prevented += 1;
                    continue;
                }
            }
            let around = s.work.neighbours(p.remove);
            if let Some(ref fs) = field_sizes {
                if p.keep >= size.len() {
                    size.resize(p.keep + 1, target);
                }
                size[p.keep] = tools.interpolate(fs, position, target, work);
            }
            metric.track(&mut tools, p.keep, position, work);
            s.work.collapse(p.keep, p.remove, position);
            if let Some(ref mut g) = grid {
                g.refresh(&s.work, &star, &s.work.vt[p.keep]);
            }
            collapses += 1;
            touched.insert(p.keep);
            for x in around {
                touched.insert(x);
            }
        }
        work.spend(short_len * 16 + 1)?;

        // 3. Valence / metric / needle flips.
        let flip_active: BTreeSet<usize> = dirty.union(&touched).copied().collect();
        let flip_edges = s.work.edges_around(flip_active.iter().copied());
        for key in flip_edges {
            let (a, b) = edge_ends(key);
            if !s.work.alive[a] || !s.work.alive[b] || (s.work.flag(a, b) & feature_mask) != 0 {
                continue;
            }
            let Some((t1, t2)) = oriented_pair(&s.work, a, b) else {
                continue;
            };
            let c = s.work.rotated(t1, a, b)[2];
            let d = s.work.rotated(t2, a, b)[2];
            if c == d || !s.work.edge_tris(c, d).is_empty() {
                continue;
            }
            let (va, vb, vc, vd) = (
                s.work.valence(a) as i32,
                s.work.valence(b) as i32,
                s.work.valence(c) as i32,
                s.work.valence(d) as i32,
            );
            let ideal = |v: usize| if s.work.boundary[v] { 4i32 } else { 6i32 };
            let (ia, ib, ic, id) = (ideal(a), ideal(b), ideal(c), ideal(d));
            let before = (va - ia).pow(2) + (vb - ib).pow(2) + (vc - ic).pow(2) + (vd - id).pow(2);
            let after = (va - 1 - ia).pow(2)
                + (vb - 1 - ib).pow(2)
                + (vc + 1 - ic).pow(2)
                + (vd + 1 - id).pow(2);
            let needle = if metric.active || !shape_aware {
                false
            } else {
                !(on_rim(&s.work, c) && on_rim(&s.work, d))
                    && repairs_needle(s.work.p(a), s.work.p(b), s.work.p(c), s.work.p(d), NEEDLE_ASPECT)
            };
            let better = if metric.active {
                metric.flips(&s.work, a, b, c, d)
            } else {
                after < before || needle
            };
            if !better || va <= 3 || vb <= 3 {
                continue;
            }
            let n1 = s.work.normal(t1, None);
            let n2 = s.work.normal(t2, None);
            let l1 = length(n1);
            let l2 = length(n2);
            if !(l1 > 0.0 && l2 > 0.0) || dot(n1, n2) < FLIP_CREASE_DOT * l1 * l2 {
                continue;
            }
            let (pa, pb, pc, pd) = (s.work.p(a), s.work.p(b), s.work.p(c), s.work.p(d));
            let m1 = cross(sub(pa, pc), sub(pd, pc));
            let m2 = cross(sub(pb, pd), sub(pc, pd));
            let lm1 = length(m1);
            let lm2 = length(m2);
            let tiny = sq(scale * 1e-7);
            if lm1 * lm1 <= tiny || lm2 * lm2 <= tiny {
                continue;
            }
            let ok1 = dot(m1, n1) >= REMESH_NORMAL_DOT * lm1 * l1
                && dot(m1, n2) >= REMESH_NORMAL_DOT * lm1 * l2;
            let ok2 = dot(m2, n1) >= REMESH_NORMAL_DOT * lm2 * l1
                && dot(m2, n2) >= REMESH_NORMAL_DOT * lm2 * l2;
            let clear_ok = if !ok1 || !ok2 {
                false
            } else if let Some(ref g) = grid {
                let ok_c = g.allows(
                    &s.work,
                    &[t1 as i32, t2 as i32],
                    &[
                        ([c as i32, a as i32, d as i32], [pc, pa, pd]),
                        ([d as i32, b as i32, c as i32], [pd, pb, pc]),
                    ],
                );
                if !ok_c {
                    clearance_blocked += 1;
                }
                ok_c
            } else {
                true
            };
            if !clear_ok {
                prevented += 1;
                continue;
            }
            s.work.flip(a, b);
            if let Some(ref mut g) = grid {
                g.refresh(&s.work, &[t1 as i32, t2 as i32], &[t1, t2]);
            }
            flips += 1;
            touched.insert(a);
            touched.insert(b);
            touched.insert(c);
            touched.insert(d);
        }
        work.spend(flip_active.len() * 8 + 1)?;

        // 4. Tangential smoothing with reprojection.
        let normals = vertex_normals(&s.work);
        let mut smooth_set: BTreeSet<usize> = BTreeSet::new();
        for &v in dirty.union(&touched) {
            if !s.work.alive[v] {
                continue;
            }
            smooth_set.insert(v);
            for x in s.work.neighbours(v) {
                smooth_set.insert(x);
            }
        }
        let order: Vec<usize> = smooth_set.into_iter().collect();
        let mut targets: Vec<(usize, Vec3)> = Vec::new();
        for &v in &order {
            let cls = s.work.vclass[v];
            if cls == 2 || s.work.vt[v].is_empty() {
                continue;
            }
            let p = s.work.p(v);
            let ring: Vec<usize> = if cls == 1 {
                s.work
                    .neighbours(v)
                    .into_iter()
                    .filter(|&x| (s.work.flag(v, x) & feature_mask) != 0)
                    .collect()
            } else {
                s.work.neighbours(v)
            };
            if ring.is_empty() {
                continue;
            }
            let mut q = [0.0; 3];
            let rl = ring.len() as f64;
            for x in ring {
                let r = s.work.p(x);
                q[0] += r[0] / rl;
                q[1] += r[1] / rl;
                q[2] += r[2] / rl;
            }
            let mut d = sub(q, p);
            if cls == 0 {
                let n = normals[v];
                let along = dot(n, d);
                d = [d[0] - n[0] * along, d[1] - n[1] * along, d[2] - n[2] * along];
            }
            let moved_pt = [p[0] + speed * d[0], p[1] + speed * d[1], p[2] + speed * d[2]];
            let proj = tools.project(&s.work, v, moved_pt, work);
            targets.push((v, proj));
        }
        for (v, to) in targets {
            let from = s.work.p(v);
            let mut allowed = true;
            for &t in &s.work.vt[v] {
                let before = s.work.normal(t, None);
                let after = s.work.normal(t, Some((v, to)));
                let la = length(after);
                if la == 0.0 || dot(before, after) < REMESH_NORMAL_DOT * length(before) * la {
                    allowed = false;
                    break;
                }
            }
            let star_tris = s.work.vt[v].clone();
            let clear_ok = if !allowed {
                false
            } else if let Some(ref g) = grid {
                let before_ids: Vec<i32> = star_tris.iter().map(|&t| t as i32).collect();
                let after: Vec<([i32; 3], [Vec3; 3])> = star_tris
                    .iter()
                    .map(|&t| {
                        let c = s.work.corners(t);
                        let pts = [
                            if c[0] == v { to } else { s.work.p(c[0]) },
                            if c[1] == v { to } else { s.work.p(c[1]) },
                            if c[2] == v { to } else { s.work.p(c[2]) },
                        ];
                        ([c[0] as i32, c[1] as i32, c[2] as i32], pts)
                    })
                    .collect();
                let ok_c = g.allows(&s.work, &before_ids, &after);
                if !ok_c {
                    clearance_blocked += 1;
                }
                ok_c
            } else {
                true
            };
            if !clear_ok {
                prevented += 1;
                continue;
            }
            s.work.set(v, to);
            metric.track(&mut tools, v, to, work);
            if let Some(ref mut g) = grid {
                let before_ids: Vec<i32> = star_tris.iter().map(|&t| t as i32).collect();
                g.refresh(&s.work, &before_ids, &star_tris);
            }
            if length(sub(to, from)) > 1e-3 * target {
                touched.insert(v);
            }
        }
        work.spend(order.len() * 8 + 1)?;
        dirty = touched;
    }

    Ok(IsotropicStats {
        splits,
        collapses,
        flips,
        clearance_blocked,
        iterations: ran,
        normal_flips_prevented: prevented,
        field: metric.field.as_ref().map(|f| (f.constrained, f.roughness)),
    })
}

// ---- Tiling cleanup (Delaunay / cap / needle) ----------------------------------------------

struct TilingStats {
    flips: usize,
    collapses: usize,
    passes: usize,
    prevented: usize,
    clearance_blocked: usize,
    field: Option<(usize, f64)>,
}

#[inline]
fn corner_cos(p: Vec3, q: Vec3, r: Vec3) -> f64 {
    let u = sub(q, p);
    let v = sub(r, p);
    let l = length(u) * length(v);
    if l > 0.0 {
        dot(u, v) / l
    } else {
        1.0
    }
}

#[inline]
fn worst_cos(a: Vec3, b: Vec3, c: Vec3) -> f64 {
    corner_cos(a, b, c)
        .max(corner_cos(b, c, a))
        .max(corner_cos(c, a, b))
}

#[inline]
fn cot_corner(o: Vec3, x: Vec3, y: Vec3) -> f64 {
    let u = sub(x, o);
    let v = sub(y, o);
    let cr = length(cross(u, v));
    if cr > 0.0 {
        dot(u, v) / cr
    } else {
        f64::NEG_INFINITY
    }
}

fn run_tiling(
    s: &mut Setup,
    params: &RemeshJobParams,
    work: &mut WorkBudget,
) -> Result<TilingStats, KernelError> {
    let max_aspect = params.max_aspect.unwrap_or(5.0);
    let max_error = params.max_error.unwrap_or(f64::INFINITY);
    let iterations = params.iterations.unwrap_or(10);
    let mut tools = SurfaceTools::new(s);
    let mut metric = DirectionMetric::build(s, params.direction.as_ref());
    let scale = s.scale.max(1e-9);
    let mut grid = params
        .clearance
        .map(|cl| ClearanceState::build(s, cl, scale / 100.0));
    let mut clearance_blocked = 0usize;
    let feature_mask = s.feature_mask;
    let pin_mask = s.pin_mask;

    let turned = |before: Vec3, after: Vec3| -> bool {
        let la = length(after);
        la == 0.0 || dot(before, after) < REMESH_NORMAL_DOT * length(before) * la
    };

    let mut flips = 0usize;
    let mut collapses = 0usize;
    let mut prevented = 0usize;
    let mut passes = 0usize;

    for _pass in 0..iterations {
        passes += 1;
        let mut changed = 0usize;
        let tri_len = s.work.src.len();

        // 1. Delaunay / metric flips.
        for t in 0..tri_len {
            if !s.work.is_tri_alive(t) {
                continue;
            }
            let c3 = s.work.corners(t);
            for i in 0..3 {
                let a = c3[i];
                let b = c3[(i + 1) % 3];
                if a > b || (s.work.flag(a, b) & feature_mask) != 0 {
                    continue;
                }
                let Some((t1, t2)) = oriented_pair(&s.work, a, b) else {
                    continue;
                };
                let c = s.work.rotated(t1, a, b)[2];
                let d = s.work.rotated(t2, a, b)[2];
                if c == d || !s.work.edge_tris(c, d).is_empty() {
                    continue;
                }
                if s.work.valence(c) >= TILING_MAX_VALENCE
                    || s.work.valence(d) >= TILING_MAX_VALENCE
                {
                    continue;
                }
                let (pa, pb, pc, pd) = (s.work.p(a), s.work.p(b), s.work.p(c), s.work.p(d));
                let before = worst_cos(pa, pb, pc).max(worst_cos(pb, pa, pd));
                let after = worst_cos(pc, pa, pd).max(worst_cos(pd, pb, pc));
                let cap = corner_cos(pc, pa, pb).min(corner_cos(pd, pa, pb)) < CAP_COS;
                let delaunay = cot_corner(pc, pa, pb) + cot_corner(pd, pa, pb) < -1e-12
                    && after < before;
                let should_flip = if metric.active {
                    metric.flips(&s.work, a, b, c, d) || (cap && delaunay)
                } else {
                    delaunay
                };
                if !should_flip {
                    continue;
                }
                let n1 = s.work.normal(t1, None);
                let n2 = s.work.normal(t2, None);
                let f1 = cross(sub(pa, pc), sub(pd, pc));
                let f2 = cross(sub(pb, pd), sub(pc, pd));
                let c1 = [
                    pc[0] / 3.0 + pa[0] / 3.0 + pd[0] / 3.0,
                    pc[1] / 3.0 + pa[1] / 3.0 + pd[1] / 3.0,
                    pc[2] / 3.0 + pa[2] / 3.0 + pd[2] / 3.0,
                ];
                let c2 = [
                    pd[0] / 3.0 + pb[0] / 3.0 + pc[0] / 3.0,
                    pd[1] / 3.0 + pb[1] / 3.0 + pc[1] / 3.0,
                    pd[2] / 3.0 + pb[2] / 3.0 + pc[2] / 3.0,
                ];
                let geom_ok = !turned(n1, f1)
                    && !turned(n2, f1)
                    && !turned(n1, f2)
                    && !turned(n2, f2)
                    && tools.off_surface(c1, work) <= max_error
                    && tools.off_surface(c2, work) <= max_error;
                let clear_ok = if !geom_ok {
                    false
                } else if let Some(ref g) = grid {
                    let ok_c = g.allows(
                        &s.work,
                        &[t1 as i32, t2 as i32],
                        &[
                            ([c as i32, a as i32, d as i32], [pc, pa, pd]),
                            ([d as i32, b as i32, c as i32], [pd, pb, pc]),
                        ],
                    );
                    if !ok_c {
                        clearance_blocked += 1;
                    }
                    ok_c
                } else {
                    true
                };
                if !clear_ok {
                    prevented += 1;
                    continue;
                }
                s.work.flip(a, b);
                if let Some(ref mut g) = grid {
                    g.refresh(&s.work, &[t1 as i32, t2 as i32], &[t1, t2]);
                }
                flips += 1;
                changed += 1;
                break;
            }
        }
        work.spend(tri_len * 8 + 1)?;

        // 2. Needle collapses.
        let mut needles: Vec<(usize, f64)> = Vec::new();
        for t in 0..s.work.src.len() {
            if !s.work.is_tri_alive(t) {
                continue;
            }
            let c = s.work.corners(t);
            let aspect = triangle_aspect(s.work.p(c[0]), s.work.p(c[1]), s.work.p(c[2]));
            if aspect > max_aspect {
                needles.push((t, aspect));
            }
        }
        needles.sort_by(|x, y| y.1.total_cmp(&x.1).then_with(|| x.0.cmp(&y.0)));
        let needles_len = needles.len();
        for (t, _) in needles {
            if !s.work.is_tri_alive(t) {
                continue;
            }
            let c3 = s.work.corners(t);
            let mut best: Option<(usize, usize)> = None;
            let mut shortest = f64::INFINITY;
            for i in 0..3 {
                let a = c3[i];
                let b = c3[(i + 1) % 3];
                let l = s.work.edge_length(a, b);
                if l < shortest {
                    shortest = l;
                    best = Some((a, b));
                }
            }
            let Some((a, b)) = best else { continue };
            let Some(p) = plan_collapse(&s.work, feature_mask, pin_mask, a, b) else {
                prevented += 1;
                continue;
            };
            let pa = s.work.p(a);
            let pb = s.work.p(b);
            let mid = [(pa[0] + pb[0]) / 2.0, (pa[1] + pb[1]) / 2.0, (pa[2] + pb[2]) / 2.0];
            let bits = if s.work.vclass[p.keep] == 1 {
                s.work.vfeat[p.keep]
            } else {
                0
            };
            let position = if p.kind == CollapseKind::Keep {
                s.work.p(p.keep)
            } else {
                tools.project_as(bits, mid, work)
            };
            let mut star_set: BTreeSet<usize> = BTreeSet::new();
            for &x in &s.work.vt[p.keep] {
                star_set.insert(x);
            }
            for &x in &s.work.vt[p.remove] {
                star_set.insert(x);
            }
            let mut kept: Vec<([i32; 3], [Vec3; 3])> = Vec::new();
            for &x in &star_set {
                let c = s.work.corners(x);
                if (c[0] == p.keep || c[1] == p.keep || c[2] == p.keep)
                    && (c[0] == p.remove || c[1] == p.remove || c[2] == p.remove)
                {
                    continue;
                }
                let nc = [
                    if c[0] == p.remove { p.keep } else { c[0] },
                    if c[1] == p.remove { p.keep } else { c[1] },
                    if c[2] == p.remove { p.keep } else { c[2] },
                ];
                let pts = [
                    if nc[0] == p.keep { position } else { s.work.p(nc[0]) },
                    if nc[1] == p.keep { position } else { s.work.p(nc[1]) },
                    if nc[2] == p.keep { position } else { s.work.p(nc[2]) },
                ];
                kept.push(([nc[0] as i32, nc[1] as i32, nc[2] as i32], pts));
            }
            let mut merged = s.work.neighbour_set(p.keep);
            for x in s.work.neighbour_set(p.remove) {
                merged.insert(x);
            }
            merged.remove(&p.keep);
            merged.remove(&p.remove);
            let valid = merged.len() <= TILING_MAX_VALENCE
                && collapse_allowed(&s.work, s.scale, p, position, f64::INFINITY, REMESH_NORMAL_DOT)
                && kept.iter().all(|(_, pts)| {
                    let cen = [
                        pts[0][0] / 3.0 + pts[1][0] / 3.0 + pts[2][0] / 3.0,
                        pts[0][1] / 3.0 + pts[1][1] / 3.0 + pts[2][1] / 3.0,
                        pts[0][2] / 3.0 + pts[1][2] / 3.0 + pts[2][2] / 3.0,
                    ];
                    tools.off_surface(cen, work) <= max_error
                });
            let star_i32: Vec<i32> = star_set.iter().map(|&x| x as i32).collect();
            let clear_ok = if !valid {
                false
            } else if let Some(ref g) = grid {
                let ok_c = g.allows(&s.work, &star_i32, &kept);
                if !ok_c {
                    clearance_blocked += 1;
                }
                ok_c
            } else {
                true
            };
            if !clear_ok {
                prevented += 1;
                continue;
            }
            metric.track(&mut tools, p.keep, position, work);
            s.work.collapse(p.keep, p.remove, position);
            if let Some(ref mut g) = grid {
                g.refresh(&s.work, &star_i32, &s.work.vt[p.keep]);
            }
            collapses += 1;
            changed += 1;
        }
        work.spend(needles_len * 16 + 1)?;
        if changed == 0 {
            break;
        }
    }

    Ok(TilingStats {
        flips,
        collapses,
        passes,
        prevented,
        clearance_blocked,
        field: metric.field.as_ref().map(|f| (f.constrained, f.roughness)),
    })
}

// ---- Output assembly, corner transfer & metrics --------------------------------------------

fn transfer_corners(
    s: &Setup,
    out: &mut EditMesh,
    processed: &[(i32, i32, [i32; 3])],
    work: &mut WorkBudget,
) {
    let active_channels: Vec<CornerChannelKind> = CornerChannelKind::ALL
        .into_iter()
        .filter(|&k| s.mesh.channels[k as usize].is_some())
        .collect();
    if active_channels.is_empty() {
        return;
    }
    let fhw = s.mesh.face_high_water as usize;
    let mut parent: Vec<usize> = (0..fhw).collect();
    let find = |parent: &[usize], mut f: usize| -> usize {
        while parent[f] != f {
            f = parent[f];
        }
        f
    };
    for e in s.mesh.edges() {
        let f1 = s.mesh.h_face[(e * 2) as usize];
        let f2 = s.mesh.h_face[(e * 2 + 1) as usize];
        if f1 == NONE || f2 == NONE || s.selected[f1 as usize] != 1 || s.selected[f2 as usize] != 1
        {
            continue;
        }
        let h1 = e * 2;
        let h2 = e * 2 + 1;
        if corner_values_differ(s.mesh, h1, s.mesh.h_next[h2 as usize])
            || corner_values_differ(s.mesh, h2, s.mesh.h_next[h1 as usize])
        {
            continue;
        }
        let r1 = find(&parent, f1 as usize);
        let r2 = find(&parent, f2 as usize);
        if r1 != r2 {
            parent[r1.max(r2)] = r1.min(r2);
        }
    }
    let mut grid = PrimitiveGrid::new(s.mesh.pos.clone(), s.source_corners.clone(), None);
    for &(face, src, verts) in processed {
        let island = find(&parent, src as usize);
        let halves = out.face_halves(face);
        for (i, &h) in halves.iter().enumerate() {
            let p = out.position(verts[i]);
            let Some(hit) = grid.closest(
                p,
                |t| find(&parent, s.source_face[t] as usize) == island,
                |k| work.add_unchecked(k),
            ) else {
                continue;
            };
            let from = [
                s.source_halves[hit.index * 3],
                s.source_halves[hit.index * 3 + 1],
                s.source_halves[hit.index * 3 + 2],
            ];
            for &kind in &active_channels {
                let Some(v0) = s.mesh.corner(kind, from[0]) else { continue };
                let Some(v1) = s.mesh.corner(kind, from[1]) else { continue };
                let Some(v2) = s.mesh.corner(kind, from[2]) else { continue };
                let dim = kind.dim();
                let mut value = [0.0f32; 4];
                for d in 0..dim {
                    value[d] = (v0[d] as f64 * hit.weights[0]
                        + v1[d] as f64 * hit.weights[1]
                        + v2[d] as f64 * hit.weights[2]) as f32;
                }
                out.set_corner(kind, h, &value[..dim]);
            }
        }
    }
}

fn triangle_soup(mesh: &EditMesh, faces: &[i32]) -> Vec<i32> {
    let mut corners = Vec::new();
    for &f in faces {
        let vs = mesh.face_vertices(f);
        for i in 1..vs.len().saturating_sub(1) {
            corners.push(vs[0]);
            corners.push(vs[i]);
            corners.push(vs[i + 1]);
        }
    }
    corners
}

fn closed_mesh(mesh: &EditMesh) -> bool {
    if mesh.face_count() == 0 {
        return false;
    }
    for e in mesh.edges() {
        if mesh.is_boundary_edge(e) {
            return false;
        }
    }
    true
}

pub fn run_remesh_job(
    mesh: &EditMesh,
    params: &RemeshJobParams,
    work_budget: f64,
) -> Result<RemeshJobOutput, KernelError> {
    run_remesh_job_with_cancel(mesh, params, work_budget, None)
}

pub fn run_remesh_job_with_cancel(
    mesh: &EditMesh,
    params: &RemeshJobParams,
    work_budget: f64,
    cancel: Option<&dyn Fn() -> bool>,
) -> Result<RemeshJobOutput, KernelError> {
    if cancel.is_some_and(|f| f()) {
        return Err(KernelError::new(
            KernelErrorCode::Cancelled,
            "cancelled",
            "operation cancelled",
        ));
    }
    if work_budget.is_nan() {
        return Err(KernelError::invalid_value(
            "workBudget",
            "workBudget must be > 0 (finite or Infinity)",
        ));
    }
    if work_budget <= 0.0 {
        return Err(KernelError::precondition(
            "work-budget",
            format!("work:0:budget:{work_budget}"),
        ));
    }
    if let Some(me) = params.max_error {
        if me.is_nan() || me < 0.0 {
            return Err(KernelError::invalid_value(
                "maxError",
                "maxError must be >= 0 (or Infinity)",
            ));
        }
    }
    if let Some(cl) = params.clearance {
        if !cl.is_finite() || cl <= 0.0 {
            return Err(KernelError::invalid_value(
                "clearance",
                "clearance must be finite and > 0",
            ));
        }
    }
    if let Some(ma) = params.max_aspect {
        if !ma.is_finite() || ma <= 0.0 {
            return Err(KernelError::invalid_value(
                "maxAspect",
                "maxAspect must be finite and > 0",
            ));
        }
    }
    if params.operation == RemeshJobOp::Isotropic {
        if let Some(el) = params.target_edge_length {
            if !el.is_finite() || el <= 0.0 {
                return Err(KernelError::invalid_value(
                    "targetEdgeLength",
                    "targetEdgeLength must be finite and > 0",
                ));
            }
        }
        if let Some(sm) = params.smoothing {
            if !sm.is_finite() || !(0.0..=1.0).contains(&sm) {
                return Err(KernelError::invalid_value(
                    "smoothing",
                    "smoothing must be within [0, 1]",
                ));
            }
        }
    }
    let mut work = WorkBudget::new(work_budget, cancel);
    let mut s = setup(mesh, params);
    let triangles_before = s.work.triangles;

    let collapses;
    let mut blocked_collapses = None;
    let mut clearance_blocked = None;
    let mut last_collapse_error = None;
    let mut stopped_by_max_error = None;
    let mut blocked_breakdown = None;
    let mut splits = None;
    let mut flips = None;
    let mut iterations = None;
    let mut normal_flips_prevented = None;
    let mut passes = None;
    let mut prevented = None;
    let mut field_constrained = None;
    let mut field_roughness = None;

    match params.operation {
        RemeshJobOp::Simplify => {
            let r = run_simplify(&mut s, params, &mut work)?;
            collapses = Some(r.collapses);
            blocked_collapses = Some(r.blocked);
            if params.clearance.is_some() {
                clearance_blocked = Some(r.clearance_blocked);
            }
            last_collapse_error = Some(r.last_error);
            stopped_by_max_error = Some(r.stopped_by_max_error);
            blocked_breakdown = Some(r.breakdown);
        }
        RemeshJobOp::Tiling => {
            let r = run_tiling(&mut s, params, &mut work)?;
            flips = Some(r.flips);
            collapses = Some(r.collapses);
            passes = Some(r.passes);
            prevented = Some(r.prevented);
            if params.clearance.is_some() {
                clearance_blocked = Some(r.clearance_blocked);
            }
            if let Some((fc, fr)) = r.field {
                field_constrained = Some(fc);
                field_roughness = Some(fr);
            }
        }
        RemeshJobOp::Isotropic => {
            let r = run_isotropic(&mut s, params, &mut work)?;
            splits = Some(r.splits);
            collapses = Some(r.collapses);
            flips = Some(r.flips);
            iterations = Some(r.iterations);
            normal_flips_prevented = Some(r.normal_flips_prevented);
            if params.clearance.is_some() {
                clearance_blocked = Some(r.clearance_blocked);
            }
            if let Some((fc, fr)) = r.field {
                field_constrained = Some(fc);
                field_roughness = Some(fr);
            }
        }
    }
    let triangles_after = s.work.triangles;

    let mut out = EditMesh::new();
    out.label_names = mesh.label_names.clone();
    out.role_names = mesh.role_names.clone();
    out.material_names = mesh.material_names.clone();
    out.tag_names = mesh.tag_names.clone();
    out.reserve_tag_words(mesh.tag_words);

    let mut vertex_of: HashMap<usize, i32> = HashMap::new();
    let mut get_vertex = |v: usize, out: &mut EditMesh| -> Result<i32, KernelError> {
        if let Some(&mapped) = vertex_of.get(&v) {
            return Ok(mapped);
        }
        let p = s.work.p(v);
        let mapped = out.add_vertex(p[0], p[1], p[2])?;
        vertex_of.insert(v, mapped);
        Ok(mapped)
    };

    let active_channels: Vec<CornerChannelKind> = CornerChannelKind::ALL
        .into_iter()
        .filter(|&k| mesh.channels[k as usize].is_some())
        .collect();

    let mut source: Vec<i32> = Vec::new();
    let mut locations: Vec<Vec3> = Vec::new();

    for f in mesh.faces() {
        if s.selected[f as usize] == 1 {
            continue;
        }
        let halves = mesh.face_halves(f);
        let mut verts = Vec::with_capacity(halves.len());
        for &h in &halves {
            verts.push(get_vertex(mesh.h_vert[h as usize] as usize, &mut out)?);
        }
        let added = out.add_face(&verts, 0)?;
        mesh.copy_face_attributes_to(f, &mut out, added);
        let to_halves = out.face_halves(added);
        for (i, &h) in halves.iter().enumerate() {
            for &kind in &active_channels {
                if let Some(val) = mesh.corner(kind, h) {
                    out.set_corner(kind, to_halves[i], val);
                }
            }
        }
        let au = added as usize;
        if source.len() <= au {
            source.resize(au + 1, -1);
        }
        source[au] = f;
    }

    let mut processed: Vec<(i32, i32, [i32; 3])> = Vec::new();
    for t in 0..s.work.src.len() {
        if !s.work.is_tri_alive(t) {
            continue;
        }
        let c = s.work.corners(t);
        let v0 = get_vertex(c[0], &mut out)?;
        let v1 = get_vertex(c[1], &mut out)?;
        let v2 = get_vertex(c[2], &mut out)?;
        match out.add_face(&[v0, v1, v2], 0) {
            Ok(added) => {
                let src = s.work.src[t];
                mesh.copy_face_attributes_to(src, &mut out, added);
                let au = added as usize;
                if source.len() <= au {
                    source.resize(au + 1, -1);
                }
                source[au] = src;
                processed.push((added, src, [v0, v1, v2]));
            }
            Err(_) => {
                if locations.len() < 32 {
                    locations.push(out.position(v0));
                }
            }
        }
    }

    for e in mesh.edges() {
        let flags = mesh.e_flags[e as usize];
        if flags == 0 {
            continue;
        }
        let f1 = mesh.h_face[(e * 2) as usize];
        let f2 = mesh.h_face[(e * 2 + 1) as usize];
        let pass_through =
            (f1 != NONE && s.selected[f1 as usize] != 1) || (f2 != NONE && s.selected[f2 as usize] != 1);
        if !pass_through {
            continue;
        }
        let [a, b] = mesh.edge_vertices(e);
        if let (Some(&va), Some(&vb)) = (vertex_of.get(&(a as usize)), vertex_of.get(&(b as usize)))
        {
            let h = out.find_half(va, vb);
            if h != NONE {
                let eo = (h >> 1) as usize;
                out.e_flags[eo] = merge_flags(out.e_flags[eo], flags);
            }
        }
    }

    for (&key, &bits) in &s.work.flags {
        let intent = (if (bits & F_SHARP) != 0 {
            ((bits >> F_CREASE_SHIFT) as u8) & CREASE_BITS
        } else {
            0
        }) | (if (bits & F_SEAM) != 0 { EDGE_SEAM } else { 0 });
        if intent == 0 {
            continue;
        }
        let (a, b) = edge_ends(key);
        if !s.work.alive[a] || !s.work.alive[b] {
            continue;
        }
        if let (Some(&va), Some(&vb)) = (vertex_of.get(&a), vertex_of.get(&b)) {
            let h = out.find_half(va, vb);
            if h != NONE {
                let eo = (h >> 1) as usize;
                out.e_flags[eo] = merge_flags(out.e_flags[eo], intent);
            }
        }
    }

    transfer_corners(&s, &mut out, &processed, &mut work);
    work.check()?;

    let proc_faces: Vec<i32> = processed.iter().map(|&(f, _, _)| f).collect();
    let after_corners = triangle_soup(&out, &proc_faces);
    let (h_max, h_mean) = hausdorff(
        &mesh.pos,
        &s.source_corners,
        &out.pos,
        &after_corners,
        |k| work.add_unchecked(k),
    );
    work.check()?;

    let (volume_before, volume_after, volume_change) = if closed_mesh(mesh) && closed_mesh(&out) {
        let all_in = triangle_soup(mesh, &mesh.faces());
        let vb = soup_volume(&mesh.pos, &all_in);
        let all_out = triangle_soup(&out, &out.faces());
        let va = soup_volume(&out.pos, &all_out);
        let vc = if vb != 0.0 {
            (va - vb) / vb.abs()
        } else {
            0.0
        };
        (Some(vb), Some(va), Some(vc))
    } else {
        (None, None, None)
    };

    let (edge_length_mean, edge_length_min, edge_length_max, edges_in_range) =
        if params.operation == RemeshJobOp::Isotropic {
            let mut lengths = Vec::new();
            let mut seen: HashSet<i32> = HashSet::new();
            for &(face, _, _) in &processed {
                for h in out.face_halves(face) {
                    let e = h >> 1;
                    if !seen.insert(e) {
                        continue;
                    }
                    let [a, b] = out.edge_vertices(e);
                    lengths.push(length(sub(out.position(b), out.position(a))));
                }
            }
            let target = params.target_edge_length.unwrap_or(0.1);
            let denom = lengths.len().max(1) as f64;
            let mean = lengths.iter().sum::<f64>() / denom;
            let min = lengths.iter().copied().fold(
                lengths.first().copied().unwrap_or(0.0),
                f64::min,
            );
            let max = lengths.iter().copied().fold(
                lengths.first().copied().unwrap_or(0.0),
                f64::max,
            );
            let in_range = lengths
                .iter()
                .filter(|&&l| l >= (4.0 / 5.0) * target * 0.999 && l <= (4.0 / 3.0) * target * 1.001)
                .count() as f64
                / denom;
            (Some(mean), Some(min), Some(max), Some(in_range))
        } else {
            (None, None, None, None)
        };

    // Compact output mesh preserving exact provenance mapping.
    let live_faces = out.faces();
    let mut provenance = Vec::with_capacity(live_faces.len());
    for &f in &live_faces {
        provenance.push(source.get(f as usize).copied().unwrap_or(-1));
    }

    let (target_met, unmet_reason) = match params.operation {
        RemeshJobOp::Simplify => match params.target_faces {
            None => (true, UnmetTargetReason::None),
            Some(target) if triangles_after <= target => (true, UnmetTargetReason::None),
            Some(_) if stopped_by_max_error == Some(true) => (false, UnmetTargetReason::MaxError),
            Some(_) if clearance_blocked.unwrap_or(0) > 0 => (false, UnmetTargetReason::Clearance),
            Some(_) if blocked_breakdown.is_some_and(|b| b.has_any_constraint()) => {
                (false, UnmetTargetReason::FeatureConstraints)
            }
            Some(_)
                if blocked_breakdown.is_some_and(|b| {
                    b.max_aspect > 0 || b.max_valence > 0 || b.foldover > 0 || b.link_condition > 0
                }) =>
            {
                (false, UnmetTargetReason::QualityGuards)
            }
            Some(_) => (false, UnmetTargetReason::NoCollapsibleEdges),
        },
        RemeshJobOp::Isotropic => {
            let met = edges_in_range.is_none_or(|r| r >= 0.999);
            let reason = if met {
                UnmetTargetReason::None
            } else if clearance_blocked.unwrap_or(0) > 0 {
                UnmetTargetReason::Clearance
            } else if normal_flips_prevented.unwrap_or(0) > 0 {
                UnmetTargetReason::QualityGuards
            } else if iterations.unwrap_or(0) >= params.iterations.unwrap_or(1) {
                UnmetTargetReason::IterationCap
            } else {
                UnmetTargetReason::FeatureConstraints
            };
            (met, reason)
        }
        RemeshJobOp::Tiling => {
            if clearance_blocked.unwrap_or(0) > 0
                && flips.unwrap_or(0) == 0
                && collapses.unwrap_or(0) == 0
            {
                (false, UnmetTargetReason::Clearance)
            } else {
                (true, UnmetTargetReason::None)
            }
        }
    };

    Ok(RemeshJobOutput {
        mesh: out,
        provenance,
        locations,
        metrics: RemeshJobMetrics {
            triangles_before,
            triangles_after,
            collapses,
            blocked_collapses,
            clearance_blocked,
            last_collapse_error,
            stopped_by_max_error,
            target_met,
            unmet_reason,
            blocked_breakdown,
            splits,
            flips,
            iterations,
            normal_flips_prevented,
            passes,
            prevented,
            field_constrained,
            field_roughness,
            hausdorff: h_max,
            hausdorff_mean: h_mean,
            hausdorff_relative: h_max / s.scale,
            volume_before,
            volume_after,
            volume_change,
            edge_length_mean,
            edge_length_min,
            edge_length_max,
            edges_in_range,
        },
        work_spent: work.spent,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ops::primitives::{append_box, Attribution};

    #[test]
    fn remesh_isotropic_and_adaptive_handle_vertex_and_face_arena_holes() {
        let mut m = EditMesh::new();
        let first_box = append_box(
            &mut m,
            [1.0, 1.0, 1.0],
            [1, 1, 1],
            [-4.0, 0.0, 0.0],
            Attribution::default(),
        )
        .unwrap();
        let first_verts: Vec<i32> = (0..m.vertex_high_water).collect();
        let second_box = append_box(
            &mut m,
            [1.0, 1.0, 1.0],
            [2, 2, 2],
            [0.0, 0.0, 0.0],
            Attribution::default(),
        )
        .unwrap();
        for &f in &first_box {
            m.remove_face(f);
        }
        for &v in &first_verts {
            m.remove_vertex(v);
        }
        assert!((0..first_verts.len()).all(|v| !m.is_vertex_alive(v as i32)));
        assert!(!m.is_face_alive(first_box[0]));

        // Pass explicit faces including stale deleted face IDs and run adaptive isotropic remesh.
        let mut face_list = vec![first_box[0], -1, 9999];
        face_list.extend_from_slice(&second_box);

        let params = RemeshJobParams {
            operation: RemeshJobOp::Isotropic,
            faces: Some(face_list),
            constraints: RemeshJobConstraints {
                boundary: RemeshConstraintLevel::Slide,
                sharp: RemeshConstraintLevel::Slide,
                seam: RemeshConstraintLevel::Slide,
                material: RemeshConstraintLevel::Slide,
                label: RemeshConstraintLevel::Free,
            },
            quadric: RemeshQuadricKind::Volume,
            target_faces: None,
            max_error: None,
            clearance: None,
            max_aspect: None,
            max_valence: None,
            silhouette_eyes: Vec::new(),
            silhouette_weight: None,
            target_edge_length: Some(0.35),
            adaptive: Some((0.02, 0.15)),
            iterations: Some(2),
            smoothing: Some(0.2),
            direction: None,
        };
        let out = run_remesh_job(&m, &params, 1e8).unwrap();
        assert!(out.mesh.face_count() > 0);
        assert!(out.locations.is_empty());
        assert_eq!(out.provenance.len(), out.mesh.face_count());
        assert!(out
            .provenance
            .iter()
            .all(|&p| p >= 0 && m.is_face_alive(p)));
    }
}
