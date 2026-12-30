//! Full-contract BSP CSG boolean job (`union`, `difference`, `intersection`, `split`),
//! cavity fault validation, band-settled polygon splitting, and seam-closing soup assembly.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use crate::error::KernelError;
use crate::mesh::geom::{cross, dot, length, newell, sub, Vec3};
use crate::mesh::rewrite::triangulate_loop;
use crate::mesh::{EditMesh, NONE};

pub const BOOLEAN_MAX_LOCATIONS: usize = 32;

const COPLANAR: u8 = 0;
const FRONT: u8 = 1;
const BACK: u8 = 2;
const SPANNING: u8 = 3;

const SNAP: f64 = 4.0;
const DEEP: f64 = 0.1;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum BooleanJobOp {
    Union = 0,
    Difference = 1,
    Intersection = 2,
    Split = 3,
}

impl BooleanJobOp {
    pub fn from_u8(v: u8) -> Option<Self> {
        match v {
            0 => Some(Self::Union),
            1 => Some(Self::Difference),
            2 => Some(Self::Intersection),
            3 => Some(Self::Split),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy)]
pub struct Plane {
    pub n: Vec3,
    pub w: f64,
}

#[derive(Debug, Clone)]
pub struct Poly {
    pub points: Vec<Vec3>,
    pub plane: Plane,
    pub source: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum PolyClass {
    In = 0,
    Out = 1,
    OnSame = 2,
    OnOpposite = 3,
}

#[derive(Debug, Clone, Copy)]
struct Bounds {
    min: Vec3,
    max: Vec3,
}

struct BspNode {
    plane: Plane,
    front: Option<usize>,
    back: Option<usize>,
}

struct BspTree {
    nodes: Vec<BspNode>,
    root: Option<usize>,
}

pub struct SplitPolyResult {
    pub front: Option<Poly>,
    pub back: Option<Poly>,
    pub coplanar: Option<Poly>,
    pub aligned: bool,
}

#[derive(Clone, Copy)]
struct SourceEntry {
    operand: u8,
    face: i32,
    triangle: i32,
}

#[inline]
fn spend_work(spent: &mut f64, budget: f64, units: usize) -> Result<(), KernelError> {
    *spent += units as f64;
    if *spent > budget {
        return Err(KernelError::precondition(
            "work-budget",
            format!("work:{}:budget:{budget}", *spent as u64),
        ));
    }
    Ok(())
}

#[inline]
fn point_bits(p: Vec3) -> (u64, u64, u64) {
    let norm = |x: f64| if x == 0.0 { 0.0f64.to_bits() } else { x.to_bits() };
    (norm(p[0]), norm(p[1]), norm(p[2]))
}

pub fn plane_of(a: Vec3, b: Vec3, c: Vec3) -> Option<Plane> {
    let n_raw = cross(sub(b, a), sub(c, a));
    let l = length(n_raw);
    if l == 0.0 {
        return None;
    }
    let n = [n_raw[0] / l, n_raw[1] / l, n_raw[2] / l];
    Some(Plane { n, w: dot(n, a) })
}

fn flip_poly(mut p: Poly) -> Poly {
    p.points.reverse();
    p.plane = Plane {
        n: [-p.plane.n[0], -p.plane.n[1], -p.plane.n[2]],
        w: -p.plane.w,
    };
    p
}

fn settle_band(
    points: &[Vec3],
    types: &mut [u8],
    distances: &[f64],
    eps: f64,
    mut kind: u8,
) -> u8 {
    let count = points.len();
    let snap = SNAP * eps;
    for i in 0..count {
        if types[i] != COPLANAR {
            continue;
        }
        let di = distances[i];
        if di == 0.0 || di.abs() > DEEP * eps {
            continue;
        }
        let side = if di > 0.0 { FRONT } else { BACK };
        let clear = if side == FRONT { BACK } else { FRONT };
        for j in [(i + 1) % count, (i + count - 1) % count] {
            if types[j] != clear {
                continue;
            }
            let dj = distances[j];
            let edge_len = length(sub(points[j], points[i]));
            if (di.abs() / (di.abs() + dj.abs())) * edge_len <= snap {
                continue;
            }
            types[i] = side;
            kind |= side;
            break;
        }
    }
    kind
}

pub fn split_poly_band(plane: Plane, poly: Poly, eps: f64, settle: bool) -> SplitPolyResult {
    let n = poly.points.len();
    let mut types = Vec::with_capacity(n);
    let mut dists = Vec::with_capacity(n);
    let mut kind = 0u8;
    for &p in &poly.points {
        let t = dot(plane.n, p) - plane.w;
        let ty = if t < -eps {
            BACK
        } else if t > eps {
            FRONT
        } else {
            COPLANAR
        };
        kind |= ty;
        types.push(ty);
        dists.push(t);
    }
    if settle && kind != COPLANAR {
        kind = settle_band(&poly.points, &mut types, &dists, eps, kind);
    }
    match kind {
        COPLANAR => {
            let aligned = dot(plane.n, poly.plane.n) > 0.0;
            return SplitPolyResult {
                front: None,
                back: None,
                coplanar: Some(poly),
                aligned,
            };
        }
        FRONT => {
            return SplitPolyResult {
                front: Some(poly),
                back: None,
                coplanar: None,
                aligned: false,
            };
        }
        BACK => {
            return SplitPolyResult {
                front: None,
                back: Some(poly),
                coplanar: None,
                aligned: false,
            };
        }
        _ => {}
    }

    let mut f = Vec::with_capacity(n + 1);
    let mut b = Vec::with_capacity(n + 1);
    for i in 0..n {
        let j = (i + 1) % n;
        let ti = types[i];
        let tj = types[j];
        let vi = poly.points[i];
        let vj = poly.points[j];
        if ti != BACK {
            f.push(vi);
        }
        if ti != FRONT {
            b.push(vi);
        }
        if (ti | tj) == SPANNING {
            let di = dists[i];
            let dj = dists[j];
            let t = di / (di - dj);
            let v = [
                vi[0] + (vj[0] - vi[0]) * t,
                vi[1] + (vj[1] - vi[1]) * t,
                vi[2] + (vj[2] - vi[2]) * t,
            ];
            f.push(v);
            b.push(v);
        }
    }
    SplitPolyResult {
        front: if f.len() >= 3 {
            Some(Poly {
                points: f,
                plane: poly.plane,
                source: poly.source,
            })
        } else {
            None
        },
        back: if b.len() >= 3 {
            Some(Poly {
                points: b,
                plane: poly.plane,
                source: poly.source,
            })
        } else {
            None
        },
        coplanar: None,
        aligned: false,
    }
}

#[inline]
fn behind(plane: Plane, p: Vec3, eps: f64) -> bool {
    dot(plane.n, p) - plane.w <= eps
}

#[inline]
fn within(plane: Plane, p: Vec3, eps: f64) -> bool {
    (dot(plane.n, p) - plane.w).abs() <= eps
}

fn convex_chain(
    polys: &[Poly],
    eps: f64,
    spent: f64,
    budget: f64,
) -> Option<(BspTree, usize, usize)> {
    let mut seen: HashSet<(u64, u64, u64)> = HashSet::new();
    let mut points: Vec<Vec3> = Vec::new();
    for poly in polys {
        for &p in &poly.points {
            if seen.insert(point_bits(p)) {
                points.push(p);
            }
        }
    }
    for poly in polys {
        for &p in &points {
            if !behind(poly.plane, p, eps) {
                return None;
            }
        }
    }
    let mut planes: Vec<Plane> = Vec::new();
    let mut work_cost = 0usize;
    for poly in polys {
        let mut at = 0usize;
        while at < planes.len() && !poly.points.iter().all(|&p| within(planes[at], p, eps)) {
            at += 1;
        }
        if at == planes.len() {
            planes.push(poly.plane);
        }
        work_cost += at + 1;
    }
    work_cost = work_cost.saturating_sub(planes.len());
    if spent + (work_cost as f64) > budget {
        return None;
    }
    let mut nodes = Vec::with_capacity(planes.len());
    for (i, &plane) in planes.iter().enumerate() {
        nodes.push(BspNode {
            plane,
            front: None,
            back: if i + 1 < planes.len() {
                Some(i + 1)
            } else {
                None
            },
        });
    }
    let root = if nodes.is_empty() { None } else { Some(0) };
    let count = nodes.len();
    Some((BspTree { nodes, root }, count, work_cost))
}

fn build_tree(
    polys: &[Poly],
    eps: f64,
    settle: bool,
    spent: &mut f64,
    budget: f64,
) -> Result<(BspTree, usize), KernelError> {
    if let Some((tree, count, cost)) = convex_chain(polys, eps, *spent, budget) {
        spend_work(spent, budget, cost)?;
        return Ok((tree, count));
    }
    let mut nodes: Vec<BspNode> = Vec::new();
    let mut root: Option<usize> = None;
    enum Attach {
        Root,
        Front(usize),
        Back(usize),
    }
    let mut stack: Vec<(Vec<Poly>, Attach)> = Vec::new();
    if !polys.is_empty() {
        stack.push((polys.to_vec(), Attach::Root));
    }
    while let Some((list, attach)) = stack.pop() {
        let idx = nodes.len();
        let plane = list[0].plane;
        nodes.push(BspNode {
            plane,
            front: None,
            back: None,
        });
        match attach {
            Attach::Root => root = Some(idx),
            Attach::Front(p) => nodes[p].front = Some(idx),
            Attach::Back(p) => nodes[p].back = Some(idx),
        }
        let mut front = Vec::new();
        let mut back = Vec::new();
        for poly in list.into_iter().skip(1) {
            spend_work(spent, budget, 1)?;
            let sp = split_poly_band(plane, poly, eps, settle);
            if let Some(f) = sp.front {
                front.push(f);
            }
            if let Some(b) = sp.back {
                back.push(b);
            }
        }
        if !front.is_empty() {
            stack.push((front, Attach::Front(idx)));
        }
        if !back.is_empty() {
            stack.push((back, Attach::Back(idx)));
        }
    }
    let count = nodes.len();
    Ok((BspTree { nodes, root }, count))
}

fn bounds_of(polys: &[Poly]) -> Bounds {
    let mut min = [f64::INFINITY; 3];
    let mut max = [f64::NEG_INFINITY; 3];
    for poly in polys {
        for &p in &poly.points {
            for k in 0..3 {
                if p[k] < min[k] {
                    min[k] = p[k];
                }
                if p[k] > max[k] {
                    max[k] = p[k];
                }
            }
        }
    }
    Bounds { min, max }
}

fn disjoint(poly: &Poly, bounds: Bounds, eps: f64) -> bool {
    for k in 0..3 {
        let mut lo = f64::INFINITY;
        let mut hi = f64::NEG_INFINITY;
        for &p in &poly.points {
            lo = lo.min(p[k]);
            hi = hi.max(p[k]);
        }
        if lo > bounds.max[k] + eps || hi < bounds.min[k] - eps {
            return true;
        }
    }
    false
}

fn combine_class(front: PolyClass, back: PolyClass, aligned: bool) -> PolyClass {
    if matches!(front, PolyClass::OnSame | PolyClass::OnOpposite) {
        return front;
    }
    if matches!(back, PolyClass::OnSame | PolyClass::OnOpposite) {
        return back;
    }
    if front == back {
        return front;
    }
    let solid_along_plane = front == PolyClass::Out;
    if solid_along_plane == aligned {
        PolyClass::OnSame
    } else {
        PolyClass::OnOpposite
    }
}

#[derive(Clone)]
enum Cont {
    Done,
    Back {
        node: usize,
        aligned: bool,
        next: Box<Cont>,
    },
    Combine {
        front: PolyClass,
        aligned: bool,
        next: Box<Cont>,
    },
}

fn classify(
    polys: &[Poly],
    tree: &BspTree,
    bounds: Bounds,
    eps: f64,
    settle: bool,
    spent: &mut f64,
    budget: f64,
) -> Result<Vec<(Poly, PolyClass)>, KernelError> {
    let mut out = Vec::with_capacity(polys.len());
    let Some(root) = tree.root else {
        for p in polys {
            out.push((p.clone(), PolyClass::Out));
        }
        return Ok(out);
    };
    let mut stack: Vec<(Poly, usize, Cont)> = Vec::new();
    let emit = |poly: Poly,
                mut label: PolyClass,
                mut next: Cont,
                out: &mut Vec<(Poly, PolyClass)>,
                stack: &mut Vec<(Poly, usize, Cont)>| {
        loop {
            match next {
                Cont::Done => {
                    out.push((poly, label));
                    return;
                }
                Cont::Back {
                    node,
                    aligned,
                    next: rest,
                } => {
                    let after = Cont::Combine {
                        front: label,
                        aligned,
                        next: rest,
                    };
                    if let Some(back_idx) = tree.nodes[node].back {
                        stack.push((poly, back_idx, after));
                        return;
                    }
                    label = PolyClass::In;
                    next = after;
                }
                Cont::Combine {
                    front,
                    aligned,
                    next: rest,
                } => {
                    label = combine_class(front, label, aligned);
                    next = *rest;
                }
            }
        }
    };

    for poly in polys {
        if disjoint(poly, bounds, eps) {
            out.push((poly.clone(), PolyClass::Out));
            continue;
        }
        stack.push((poly.clone(), root, Cont::Done));
        while let Some((piece, node_idx, next)) = stack.pop() {
            spend_work(spent, budget, 1)?;
            let node = &tree.nodes[node_idx];
            let sp = split_poly_band(node.plane, piece, eps, settle);
            if let Some(f) = sp.front {
                if let Some(fi) = node.front {
                    stack.push((f, fi, next.clone()));
                } else {
                    emit(f, PolyClass::Out, next.clone(), &mut out, &mut stack);
                }
            }
            if let Some(b) = sp.back {
                if let Some(bi) = node.back {
                    stack.push((b, bi, next.clone()));
                } else {
                    emit(b, PolyClass::In, next.clone(), &mut out, &mut stack);
                }
            }
            if let Some(c) = sp.coplanar {
                let after = Cont::Back {
                    node: node_idx,
                    aligned: sp.aligned,
                    next: Box::new(next),
                };
                if let Some(fi) = node.front {
                    stack.push((c, fi, after));
                } else {
                    emit(c, PolyClass::Out, after, &mut out, &mut stack);
                }
            }
        }
    }
    Ok(out)
}

// ---- Operand preparation & Cavity analysis ----

struct Solid {
    polys: Vec<Poly>,
    tree: BspTree,
    bounds: Bounds,
}

struct Operand {
    components: Vec<Vec<Poly>>,
    originals: HashSet<(u64, u64, u64)>,
}

fn prepare_operand(
    mesh: &EditMesh,
    operand: u8,
    sources: &mut Vec<SourceEntry>,
) -> Result<Operand, KernelError> {
    let faces = mesh.faces();
    let fhw = mesh.face_high_water.max(0) as usize;
    let mut parent: Vec<usize> = (0..fhw).collect();
    let find = |parent: &mut [usize], mut x: usize| -> usize {
        let mut r = x;
        while parent[r] != r {
            r = parent[r];
        }
        while parent[x] != r {
            let next = parent[x];
            parent[x] = r;
            x = next;
        }
        r
    };
    for &f in &faces {
        for h in mesh.face_halves(f) {
            let g = mesh.h_face[(h ^ 1) as usize];
            if g == NONE {
                continue;
            }
            let a = find(&mut parent, f as usize);
            let b = find(&mut parent, g as usize);
            if a != b {
                parent[a.max(b)] = a.min(b);
            }
        }
    }

    let mut originals = HashSet::new();
    let mut by_root: BTreeMap<usize, Vec<Poly>> = BTreeMap::new();
    for &f in &faces {
        let halves = mesh.face_halves(f);
        let pts: Vec<Vec3> = halves
            .iter()
            .map(|&h| mesh.position(mesh.h_vert[h as usize]))
            .collect();
        for &p in &pts {
            originals.insert(point_bits(p));
        }
        let Some(indices) = triangulate_loop(&pts) else {
            return Err(KernelError::degenerate(
                "operand-face",
                format!("{operand}:{f}"),
            ));
        };
        let root = find(&mut parent, f as usize);
        let list = by_root.entry(root).or_default();
        for (tri_idx, tri) in indices.chunks_exact(3).enumerate() {
            let p0 = pts[tri[0]];
            let p1 = pts[tri[1]];
            let p2 = pts[tri[2]];
            let Some(plane) = plane_of(p0, p1, p2) else {
                continue;
            };
            list.push(Poly {
                points: vec![p0, p1, p2],
                plane,
                source: sources.len(),
            });
            sources.push(SourceEntry {
                operand,
                face: f,
                triangle: tri_idx as i32,
            });
        }
    }
    let components: Vec<Vec<Poly>> = by_root
        .into_values()
        .filter(|list| !list.is_empty())
        .collect();
    Ok(Operand {
        components,
        originals,
    })
}

fn signed_volume(polys: &[Poly]) -> f64 {
    let mut sum = 0.0;
    for poly in polys {
        let a = poly.points[0];
        let b = poly.points[1];
        let c = poly.points[2];
        sum += a[0] * (b[1] * c[2] - b[2] * c[1])
            - a[1] * (b[0] * c[2] - b[2] * c[0])
            + a[2] * (b[0] * c[1] - b[1] * c[0]);
    }
    sum
}

fn solid_of(
    polys: Vec<Poly>,
    eps: f64,
    settle: bool,
    spent: &mut f64,
    budget: f64,
    tree_nodes: &mut usize,
) -> Result<Solid, KernelError> {
    let (tree, count) = build_tree(&polys, eps, settle, spent, budget)?;
    *tree_nodes += count;
    let bounds = bounds_of(&polys);
    Ok(Solid {
        polys,
        tree,
        bounds,
    })
}

fn inside_of(
    solid: &Solid,
    polys: &[Poly],
    eps: f64,
    settle: bool,
    spent: &mut f64,
    budget: f64,
) -> Result<Option<PolyClass>, KernelError> {
    let mut inside = None;
    for poly in polys {
        let p = poly.points[0];
        let probe = Poly {
            points: vec![p, p, p],
            plane: poly.plane,
            source: poly.source,
        };
        let found = classify(&[probe], &solid.tree, solid.bounds, eps, settle, spent, budget)?;
        let cls = found[0].1;
        inside = Some(cls);
        if matches!(cls, PolyClass::In | PolyClass::Out) {
            break;
        }
    }
    Ok(inside)
}

fn corner_classes(
    solid: &Solid,
    polys: &[Poly],
    eps: f64,
    settle: bool,
    spent: &mut f64,
    budget: f64,
) -> Result<HashSet<PolyClass>, KernelError> {
    let mut seen: HashSet<(u64, u64, u64)> = HashSet::new();
    let mut classes = HashSet::new();
    for poly in polys {
        let mut centre = [0.0; 3];
        for &q in &poly.points {
            centre[0] += q[0];
            centre[1] += q[1];
            centre[2] += q[2];
        }
        let denom = poly.points.len() as f64;
        let c = [centre[0] / denom, centre[1] / denom, centre[2] / denom];
        for &p in poly.points.iter().chain(std::iter::once(&c)) {
            if !seen.insert(point_bits(p)) {
                continue;
            }
            let probe = Poly {
                points: vec![p, p, p],
                plane: poly.plane,
                source: poly.source,
            };
            let found = classify(&[probe], &solid.tree, solid.bounds, eps, settle, spent, budget)?;
            classes.insert(found[0].1);
        }
    }
    Ok(classes)
}

struct CavityOwners {
    owner: Vec<i32>,
    touching: Vec<bool>,
    volumes: Vec<f64>,
    shells: Vec<(usize, Solid)>,
}

fn own_cavities(
    components: &[Vec<Poly>],
    eps: f64,
    settle: bool,
    spent: &mut f64,
    budget: f64,
    tree_nodes: &mut usize,
) -> Result<CavityOwners, KernelError> {
    let volumes: Vec<f64> = components.iter().map(|c| signed_volume(c)).collect();
    let any_neg = volumes.iter().any(|&v| v < 0.0);
    let mut shells: Vec<(usize, Solid)> = Vec::new();
    let mut owner: Vec<i32> = (0..components.len()).map(|i| i as i32).collect();
    let mut touching = vec![false; components.len()];
    if any_neg {
        for (idx, polys) in components.iter().enumerate() {
            if volumes[idx] < 0.0 {
                continue;
            }
            let solid = solid_of(polys.clone(), eps, settle, spent, budget, tree_nodes)?;
            shells.push((idx, solid));
        }
        for (idx, polys) in components.iter().enumerate() {
            if volumes[idx] >= 0.0 {
                continue;
            }
            let mut found = -1i32;
            for (shell_idx, solid) in &shells {
                if found >= 0 && volumes[*shell_idx].abs() > volumes[found as usize].abs() {
                    continue;
                }
                let cls = inside_of(solid, polys, eps, settle, spent, budget)?;
                if cls == Some(PolyClass::In) {
                    found = *shell_idx as i32;
                } else if cls != Some(PolyClass::Out) {
                    touching[idx] = true;
                }
            }
            owner[idx] = found;
        }
    }
    Ok(CavityOwners {
        owner,
        touching,
        volumes,
        shells,
    })
}

fn group_cavities(
    components: &[Vec<Poly>],
    eps: f64,
    settle: bool,
    spent: &mut f64,
    budget: f64,
    tree_nodes: &mut usize,
) -> Result<Vec<Vec<Poly>>, KernelError> {
    let owned = own_cavities(components, eps, settle, spent, budget, tree_nodes)?;
    if owned.volumes.iter().all(|&v| v >= 0.0) {
        return Ok(components.to_vec());
    }
    let mut groups: BTreeMap<usize, Vec<Poly>> = BTreeMap::new();
    for (idx, polys) in components.iter().enumerate() {
        if owned.volumes[idx] >= 0.0 {
            groups.insert(idx, polys.clone());
        }
    }
    let mut orphans: Vec<Vec<Poly>> = Vec::new();
    for (idx, polys) in components.iter().enumerate() {
        if owned.volumes[idx] >= 0.0 {
            continue;
        }
        let target = owned.owner[idx];
        if target < 0 {
            orphans.push(polys.clone());
        } else if let Some(g) = groups.get_mut(&(target as usize)) {
            g.extend(polys.iter().cloned());
        }
    }
    let mut out: Vec<Vec<Poly>> = groups.into_values().collect();
    out.extend(orphans);
    Ok(out)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum CavityFaultKind {
    Flat = 0,
    Touching = 1,
    Orphan = 2,
    Crossing = 3,
    Nested = 4,
}

pub struct CavityFault {
    pub kind: CavityFaultKind,
    pub component: usize,
    pub polygons: usize,
}

pub fn cavity_fault(
    mesh: &EditMesh,
    eps: f64,
    work_budget: f64,
) -> Result<Option<CavityFault>, KernelError> {
    let mut sources = Vec::new();
    let prepared = prepare_operand(mesh, 0, &mut sources)?;
    let components = prepared.components;
    let mut spent = 0.0f64;
    let mut tree_nodes = 0usize;
    let volumes: Vec<f64> = components.iter().map(|c| signed_volume(c)).collect();
    if let Some((i, _)) = volumes.iter().enumerate().find(|(_, &v)| v == 0.0) {
        return Ok(Some(CavityFault {
            kind: CavityFaultKind::Flat,
            component: i,
            polygons: components[i].len(),
        }));
    }
    let owned = own_cavities(&components, eps, false, &mut spent, work_budget, &mut tree_nodes)?;
    let cavities: Vec<usize> = volumes
        .iter()
        .enumerate()
        .filter(|(_, &v)| v < 0.0)
        .map(|(i, _)| i)
        .collect();
    if let Some(&i) = cavities.iter().find(|&&i| owned.touching[i]) {
        return Ok(Some(CavityFault {
            kind: CavityFaultKind::Touching,
            component: i,
            polygons: components[i].len(),
        }));
    }
    if let Some(&i) = cavities.iter().find(|&&i| owned.owner[i] < 0) {
        return Ok(Some(CavityFault {
            kind: CavityFaultKind::Orphan,
            component: i,
            polygons: components[i].len(),
        }));
    }
    for &i in &cavities {
        let owner_idx = owned.owner[i] as usize;
        let (_, shell) = owned.shells.iter().find(|(s, _)| *s == owner_idx).unwrap();
        let classes = corner_classes(shell, &components[i], eps, false, &mut spent, work_budget)?;
        if classes.contains(&PolyClass::Out) {
            return Ok(Some(CavityFault {
                kind: CavityFaultKind::Crossing,
                component: i,
                polygons: components[i].len(),
            }));
        }
    }
    for &j in &cavities {
        let flipped: Vec<Poly> = components[j].iter().cloned().map(flip_poly).collect();
        let room = solid_of(flipped, eps, false, &mut spent, work_budget, &mut tree_nodes)?;
        for &i in &cavities {
            if i == j {
                continue;
            }
            let classes = corner_classes(&room, &components[i], eps, false, &mut spent, work_budget)?;
            if owned.owner[i] == owned.owner[j]
                && classes.contains(&PolyClass::In)
                && classes.contains(&PolyClass::Out)
            {
                return Ok(Some(CavityFault {
                    kind: CavityFaultKind::Crossing,
                    component: i,
                    polygons: components[i].len(),
                }));
            }
            let within = inside_of(&room, &components[i], eps, false, &mut spent, work_budget)?;
            if within != Some(PolyClass::In) {
                continue;
            }
            let owner_idx = owned.owner[i] as usize;
            let shell = inside_of(&room, &components[owner_idx], eps, false, &mut spent, work_budget)?;
            if shell != Some(PolyClass::In) {
                return Ok(Some(CavityFault {
                    kind: CavityFaultKind::Nested,
                    component: i,
                    polygons: components[i].len(),
                }));
            }
        }
    }
    Ok(None)
}

// ---- Welder, Segment Insertions, CloseSoup, Assemble ----

#[inline]
fn cell_key(ix: i64, iy: i64, iz: i64) -> i64 {
    ix.wrapping_mul(73_856_093) ^ iy.wrapping_mul(19_349_663) ^ iz.wrapping_mul(83_492_791)
}

struct Welder {
    positions: Vec<Vec3>,
    parent: Vec<usize>,
    cells: HashMap<i64, Vec<usize>>,
    ids: HashMap<(u64, u64, u64), usize>,
    merged: usize,
    eps: f64,
}

impl Welder {
    fn new(eps: f64) -> Self {
        Self {
            positions: Vec::new(),
            parent: Vec::new(),
            cells: HashMap::new(),
            ids: HashMap::new(),
            merged: 0,
            eps,
        }
    }

    fn find(&mut self, mut x: usize) -> usize {
        let mut r = x;
        while self.parent[r] != r {
            r = self.parent[r];
        }
        while self.parent[x] != r {
            let next = self.parent[x];
            self.parent[x] = r;
            x = next;
        }
        r
    }

    fn add(&mut self, p: Vec3) {
        let bits = point_bits(p);
        if self.ids.contains_key(&bits) {
            return;
        }
        let size = self.eps * 4.0;
        let ix = (p[0] / size).floor() as i64;
        let iy = (p[1] / size).floor() as i64;
        let iz = (p[2] / size).floor() as i64;
        let id = self.positions.len();
        self.positions.push(p);
        self.parent.push(id);
        self.ids.insert(bits, id);
        let eps2 = self.eps * self.eps;
        for dx in -1i64..=1 {
            for dy in -1i64..=1 {
                for dz in -1i64..=1 {
                    let key = cell_key(ix.wrapping_add(dx), iy.wrapping_add(dy), iz.wrapping_add(dz));
                    if let Some(bucket) = self.cells.get(&key) {
                        let cands: Vec<usize> = bucket.clone();
                        for other in cands {
                            let q = self.positions[other];
                            let d0 = q[0] - p[0];
                            let d1 = q[1] - p[1];
                            let d2 = q[2] - p[2];
                            if d0 * d0 + d1 * d1 + d2 * d2 > eps2 {
                                continue;
                            }
                            let ra = self.find(other);
                            let rb = self.find(id);
                            if ra != rb {
                                self.merged += 1;
                                self.parent[ra.max(rb)] = ra.min(rb);
                            }
                        }
                    }
                }
            }
        }
        self.cells.entry(cell_key(ix, iy, iz)).or_default().push(id);
    }

    fn resolve(&mut self) -> (HashMap<(u64, u64, u64), usize>, Vec<Vec3>) {
        let mut dense: HashMap<usize, usize> = HashMap::new();
        let mut out_pos = Vec::new();
        for i in 0..self.positions.len() {
            let root = self.find(i);
            dense.entry(root).or_insert_with(|| {
                let idx = out_pos.len();
                out_pos.push(self.positions[root]);
                idx
            });
        }
        let mut out_ids = HashMap::with_capacity(self.ids.len());
        let entries: Vec<((u64, u64, u64), usize)> = self.ids.iter().map(|(&k, &v)| (k, v)).collect();
        for (bits, raw) in entries {
            let root = self.find(raw);
            out_ids.insert(bits, dense[&root]);
        }
        (out_ids, out_pos)
    }
}

fn vertices_on_segment(
    a: usize,
    b: usize,
    positions: &[Vec3],
    sorted: &[usize],
    eps: f64,
) -> Vec<(usize, f64)> {
    let p = positions[a];
    let q = positions[b];
    let d = sub(q, p);
    let len2 = dot(d, d);
    if len2 <= 4.0 * eps * eps {
        return Vec::new();
    }
    let len = len2.sqrt();
    let lo = p[0].min(q[0]) - eps;
    let hi = p[0].max(q[0]) + eps;
    let mut first = 0usize;
    let mut last = sorted.len();
    while first < last {
        let mid = (first + last) >> 1;
        if positions[sorted[mid]][0] < lo {
            first = mid + 1;
        } else {
            last = mid;
        }
    }
    let eps2 = eps * eps;
    let mut hits: Vec<(usize, f64)> = Vec::new();
    for &v in &sorted[first..] {
        let w = positions[v];
        if w[0] > hi {
            break;
        }
        if v == a || v == b {
            continue;
        }
        let r = sub(w, p);
        let s = dot(r, d) / len2;
        if s * len <= eps || (1.0 - s) * len <= eps {
            continue;
        }
        let e = [r[0] - d[0] * s, r[1] - d[1] * s, r[2] - d[2] * s];
        if dot(e, e) > eps2 {
            continue;
        }
        hits.push((v, s));
    }
    hits.sort_by(|x, y| x.1.total_cmp(&y.1).then_with(|| x.0.cmp(&y.0)));
    hits
}

fn segment_insertions(
    input: Vec<Vec<usize>>,
    positions: &[Vec3],
    eps: f64,
) -> (Vec<Vec<usize>>, usize) {
    let mut loops = input;
    let mut inserted = 0usize;
    for _pass in 0..8 {
        let mut directed: HashSet<(usize, usize)> = HashSet::new();
        for lp in &loops {
            for i in 0..lp.len() {
                directed.insert((lp[i], lp[(i + 1) % lp.len()]));
            }
        }
        let mut open: BTreeSet<usize> = BTreeSet::new();
        for lp in &loops {
            for i in 0..lp.len() {
                let a = lp[i];
                let b = lp[(i + 1) % lp.len()];
                if !directed.contains(&(b, a)) {
                    open.insert(a);
                    open.insert(b);
                }
            }
        }
        if open.is_empty() {
            break;
        }
        let mut sorted: Vec<usize> = open.into_iter().collect();
        sorted.sort_by(|&x, &y| {
            positions[x][0]
                .total_cmp(&positions[y][0])
                .then_with(|| x.cmp(&y))
        });
        let mut changed = 0usize;
        let mut next_loops = Vec::with_capacity(loops.len());
        for lp in &loops {
            let mut out = Vec::with_capacity(lp.len());
            for i in 0..lp.len() {
                let a = lp[i];
                let b = lp[(i + 1) % lp.len()];
                out.push(a);
                if directed.contains(&(b, a)) {
                    continue;
                }
                for (v, _) in vertices_on_segment(a, b, positions, &sorted, eps) {
                    if lp.contains(&v) || out.contains(&v) {
                        continue;
                    }
                    out.push(v);
                    changed += 1;
                }
            }
            next_loops.push(out);
        }
        loops = next_loops;
        inserted += changed;
        if changed == 0 {
            break;
        }
    }
    (loops, inserted)
}

fn clean_loops(
    input: &[Vec<usize>],
    sources: &[usize],
    positions: &[Vec3],
    parent: &mut [usize],
    eps: f64,
) -> (Vec<(Vec<usize>, usize)>, usize) {
    let find = |parent: &mut [usize], mut x: usize| -> usize {
        let mut r = x;
        while parent[r] != r {
            r = parent[r];
        }
        while parent[x] != r {
            let next = parent[x];
            parent[x] = r;
            x = next;
        }
        r
    };
    let mut slivers = 0usize;
    let mut loops = Vec::with_capacity(input.len());
    let eps2 = eps * eps;
    for (i, ids) in input.iter().enumerate() {
        let mut lp: Vec<usize> = Vec::with_capacity(ids.len());
        for &raw in ids {
            let id = find(parent, raw);
            if lp.last().copied() != Some(id) {
                lp.push(id);
            }
        }
        while lp.len() > 1 && lp.first() == lp.last() {
            lp.pop();
        }
        if lp.len() < 3 {
            slivers += 1;
            continue;
        }
        let uniq: HashSet<usize> = lp.iter().copied().collect();
        if uniq.len() != lp.len() {
            slivers += 1;
            continue;
        }
        let pts: Vec<Vec3> = lp.iter().map(|&v| positions[v]).collect();
        let area = length(newell(&pts)) * 0.5;
        if area <= eps2 {
            slivers += 1;
            continue;
        }
        loops.push((lp, sources[i]));
    }
    (loops, slivers)
}

fn open_edges_of(loops: &[(Vec<usize>, usize)]) -> Vec<(usize, usize)> {
    let mut directed: HashSet<(usize, usize)> = HashSet::new();
    for (lp, _) in loops {
        for i in 0..lp.len() {
            directed.insert((lp[i], lp[(i + 1) % lp.len()]));
        }
    }
    let mut open = Vec::new();
    for (lp, _) in loops {
        for i in 0..lp.len() {
            let a = lp[i];
            let b = lp[(i + 1) % lp.len()];
            if !directed.contains(&(b, a)) {
                open.push((a, b));
            }
        }
    }
    open
}

pub struct CloseSoupResult {
    pub loops: Vec<(Vec<usize>, usize)>,
    pub slivers: usize,
    pub inserted: usize,
    pub collapsed: usize,
}

fn duplicate_edges_of(loops: &[(Vec<usize>, usize)]) -> HashSet<(usize, usize)> {
    let mut seen: HashSet<(usize, usize)> = HashSet::new();
    let mut dups: HashSet<(usize, usize)> = HashSet::new();
    for (lp, _) in loops {
        for i in 0..lp.len() {
            let e = (lp[i], lp[(i + 1) % lp.len()]);
            if !seen.insert(e) {
                dups.insert(e);
            }
        }
    }
    dups
}

fn point_on_open_segment(p: Vec3, a: Vec3, b: Vec3, eps: f64) -> bool {
    let d = sub(b, a);
    let len2 = dot(d, d);
    if len2 <= 0.0 {
        return false;
    }
    let r = sub(p, a);
    let s = dot(r, d) / len2;
    if s <= 0.0 || s >= 1.0 {
        return false;
    }
    let e = [r[0] - d[0] * s, r[1] - d[1] * s, r[2] - d[2] * s];
    dot(e, e) <= eps * eps
}

/// Remove hairpin spike corners introduced on grazing coplanar splits when the spike
/// causes a duplicate directed edge and the opposite corner lies strictly on the spike's
/// adjacent segment within `eps`. Leaves already-manifold loops untouched.
fn trim_duplicate_hairpins(
    mut loops: Vec<(Vec<usize>, usize)>,
    positions: &[Vec3],
    eps: f64,
) -> (Vec<(Vec<usize>, usize)>, usize) {
    let eps2 = eps * eps;
    let mut trimmed = 0usize;
    for _pass in 0..4 {
        let mut counts: HashMap<(usize, usize), usize> = HashMap::new();
        for (lp, _) in &loops {
            for i in 0..lp.len() {
                *counts.entry((lp[i], lp[(i + 1) % lp.len()])).or_insert(0) += 1;
            }
        }
        if counts.values().all(|&c| c <= 1) {
            break;
        }
        let mut changed = false;
        for (lp, _) in &mut loops {
            let n = lp.len();
            if n < 4 {
                continue;
            }
            for i in 0..n {
                let prev = lp[(i + n - 1) % n];
                let cur = lp[i];
                let next = lp[(i + 1) % n];
                if counts.get(&(prev, cur)).copied().unwrap_or(0) < 2
                    && counts.get(&(cur, next)).copied().unwrap_or(0) < 2
                {
                    continue;
                }
                if counts.contains_key(&(prev, next)) {
                    continue;
                }
                let p_prev = positions[prev];
                let p_cur = positions[cur];
                let p_next = positions[next];
                let is_hairpin = point_on_open_segment(p_prev, p_cur, p_next, eps)
                    || point_on_open_segment(p_next, p_cur, p_prev, eps);
                if !is_hairpin {
                    continue;
                }
                let candidate: Vec<usize> = lp
                    .iter()
                    .enumerate()
                    .filter(|&(k, _)| k != i)
                    .map(|(_, &v)| v)
                    .collect();
                let pts: Vec<Vec3> = candidate.iter().map(|&v| positions[v]).collect();
                if length(newell(&pts)) * 0.5 <= eps2 {
                    continue;
                }
                *lp = candidate;
                trimmed += 1;
                changed = true;
                break;
            }
            if changed {
                break;
            }
        }
        if !changed {
            break;
        }
    }
    (loops, trimmed)
}

pub fn close_soup(
    ids: &[Vec<usize>],
    sources: &[usize],
    positions: &[Vec3],
    eps: f64,
) -> CloseSoupResult {
    let parent: Vec<usize> = (0..positions.len()).collect();
    let find = |parent: &mut [usize], mut x: usize| -> usize {
        let mut r = x;
        while parent[r] != r {
            r = parent[r];
        }
        while parent[x] != r {
            let next = parent[x];
            parent[x] = r;
            x = next;
        }
        r
    };
    let mut best_loops: Vec<(Vec<usize>, usize)> = Vec::new();
    let mut best_slivers = 0usize;
    let mut best_inserted = 0usize;
    let mut best_collapsed = 0usize;
    let mut best_open = usize::MAX;
    let mut best_dup = usize::MAX;
    let mut base_parent: Option<Vec<usize>> = None;

    for &radius in &[0.0, eps * 4.0, eps * 16.0] {
        let mut iter_parent = if let Some(ref bp) = base_parent {
            bp.clone()
        } else {
            parent.clone()
        };
        let mut iter_collapsed = 0usize;
        if radius > 0.0 {
            let open = open_edges_of(&best_loops);
            if open.is_empty() {
                break;
            }
            let mut seam_set: BTreeSet<usize> = BTreeSet::new();
            for (a, b) in open {
                seam_set.insert(a);
                seam_set.insert(b);
            }
            let mut seam: Vec<usize> = seam_set.into_iter().collect();
            seam.sort_by(|&x, &y| {
                positions[x][0]
                    .total_cmp(&positions[y][0])
                    .then_with(|| x.cmp(&y))
            });
            let r2 = radius * radius;
            for i in 0..seam.len() {
                let a = seam[i];
                let p = positions[a];
                for &b in &seam[(i + 1)..] {
                    let q = positions[b];
                    let d0 = q[0] - p[0];
                    if d0 > radius {
                        break;
                    }
                    let d1 = q[1] - p[1];
                    let d2 = q[2] - p[2];
                    if d0 * d0 + d1 * d1 + d2 * d2 > r2 {
                        continue;
                    }
                    let ra = find(&mut iter_parent, a);
                    let rb = find(&mut iter_parent, b);
                    if ra != rb {
                        iter_parent[ra.max(rb)] = ra.min(rb);
                        iter_collapsed += 1;
                    }
                }
            }
        }
        let (cleaned, sl) = clean_loops(ids, sources, positions, &mut iter_parent, eps);
        let raw_loops: Vec<Vec<usize>> = cleaned.iter().map(|(l, _)| l.clone()).collect();
        let (seg_loops, ins) = segment_insertions(raw_loops, positions, eps);
        let joined: Vec<(Vec<usize>, usize)> = seg_loops
            .into_iter()
            .zip(cleaned.into_iter().map(|(_, s)| s))
            .collect();
        let (cur_loops, _) = trim_duplicate_hairpins(joined, positions, eps);
        let cur_open = open_edges_of(&cur_loops).len();
        let cur_dup = duplicate_edges_of(&cur_loops).len();
        if radius == 0.0 {
            base_parent = Some(iter_parent);
            best_loops = cur_loops;
            best_slivers = sl;
            best_inserted = ins;
            best_collapsed = 0;
            best_open = cur_open;
            best_dup = cur_dup;
            if best_open == 0 && best_dup == 0 {
                break;
            }
        } else if (cur_open, cur_dup) < (best_open, best_dup) {
            // Keep the best strictly improved seam closure so larger weld radii never worsen openings.
            base_parent = Some(iter_parent);
            best_loops = cur_loops;
            best_slivers = sl;
            best_inserted = ins;
            best_collapsed += iter_collapsed;
            best_open = cur_open;
            best_dup = cur_dup;
            if best_open == 0 && best_dup == 0 {
                break;
            }
        }
    }

    CloseSoupResult {
        loops: best_loops,
        slivers: best_slivers,
        inserted: best_inserted,
        collapsed: best_collapsed,
    }
}

#[derive(Clone, Copy)]
pub struct BooleanLocation {
    /// 0 = open-edge, 1 = non-manifold-edge
    pub reason: u8,
    pub output: u8,
    pub position: Vec3,
}

pub struct BooleanOutputMetrics {
    pub tree_nodes: usize,
    pub fragments: usize,
    pub faces: usize,
    pub welded: usize,
    pub slivers: usize,
    pub collapsed: usize,
    pub t_junctions: usize,
    pub non_manifold: usize,
    pub open_edges: usize,
    pub attempts: usize,
}

pub struct BooleanOutputMesh {
    pub mesh: EditMesh,
    /// Per face in `mesh.faces()` order: `(operand, face, triangle)`
    pub provenance: Vec<(u8, i32, i32)>,
    pub metrics: BooleanOutputMetrics,
    pub locations: Vec<BooleanLocation>,
}

pub struct BooleanJobReport {
    pub outputs: Vec<BooleanOutputMesh>,
    pub input_triangles: usize,
    pub tool_components: usize,
    pub work_spent: f64,
}

fn evaluate_single(
    a: &Operand,
    b: &Operand,
    op: BooleanJobOp,
    eps: f64,
    settle: bool,
    spent: &mut f64,
    budget: f64,
) -> Result<(Vec<Poly>, usize, usize), KernelError> {
    let mut tree_nodes = 0usize;
    let a_flat: Vec<Poly> = a.components.iter().flatten().cloned().collect();
    let target = solid_of(a_flat, eps, settle, spent, budget, &mut tree_nodes)?;
    let shells = group_cavities(&b.components, eps, settle, spent, budget, &mut tree_nodes)?;
    let mut tools: Vec<Solid> = Vec::with_capacity(shells.len());
    for comp in shells {
        tools.push(solid_of(comp, eps, settle, spent, budget, &mut tree_nodes)?);
    }

    let mut out: Vec<Poly> = Vec::new();
    let mut pending: Vec<Poly> = target.polys.clone();
    for tool in &tools {
        let classified = classify(
            &pending,
            &tool.tree,
            tool.bounds,
            eps,
            settle,
            spent,
            budget,
        )?;
        let mut next = Vec::new();
        for (poly, cls) in classified {
            match op {
                BooleanJobOp::Union => {
                    if matches!(cls, PolyClass::Out | PolyClass::OnSame) {
                        next.push(poly);
                    }
                }
                BooleanJobOp::Difference => {
                    if matches!(cls, PolyClass::Out | PolyClass::OnOpposite) {
                        next.push(poly);
                    }
                }
                BooleanJobOp::Intersection => {
                    if matches!(cls, PolyClass::In | PolyClass::OnSame) {
                        out.push(poly);
                    } else if matches!(cls, PolyClass::Out | PolyClass::OnOpposite) {
                        next.push(poly);
                    }
                }
                BooleanJobOp::Split => unreachable!(),
            }
        }
        pending = next;
    }
    if op != BooleanJobOp::Intersection {
        out.extend(pending);
    }

    for (i, tool) in tools.iter().enumerate() {
        let mut polys: Vec<Poly> = classify(
            &tool.polys,
            &target.tree,
            target.bounds,
            eps,
            settle,
            spent,
            budget,
        )?
        .into_iter()
        .filter_map(|(p, cls)| {
            let keep = match op {
                BooleanJobOp::Union => cls == PolyClass::Out,
                BooleanJobOp::Difference | BooleanJobOp::Intersection => cls == PolyClass::In,
                BooleanJobOp::Split => unreachable!(),
            };
            keep.then_some(p)
        })
        .collect();
        for (j, other) in tools.iter().enumerate() {
            if j == i || polys.is_empty() {
                continue;
            }
            polys = classify(&polys, &other.tree, other.bounds, eps, settle, spent, budget)?
                .into_iter()
                .filter_map(|(p, cls)| {
                    if cls == PolyClass::Out || (cls == PolyClass::OnSame && i < j) {
                        Some(p)
                    } else {
                        None
                    }
                })
                .collect();
        }
        for poly in polys {
            out.push(if op == BooleanJobOp::Difference {
                flip_poly(poly)
            } else {
                poly
            });
        }
    }
    let fragments = out.len();
    Ok((out, tree_nodes, fragments))
}

fn midpoint(a: Vec3, b: Vec3) -> Vec3 {
    [(a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5, (a[2] + b[2]) * 0.5]
}

fn assemble(
    polys: &[Poly],
    originals: &HashSet<(u64, u64, u64)>,
    sources: &[SourceEntry],
    eps: f64,
    output_idx: u8,
) -> Result<BooleanOutputMesh, KernelError> {
    let mut welder = Welder::new(eps);
    for poly in polys {
        for &p in &poly.points {
            if originals.contains(&point_bits(p)) {
                welder.add(p);
            }
        }
    }
    for poly in polys {
        for &p in &poly.points {
            welder.add(p);
        }
    }
    let welded_count = welder.merged;
    let (id_map, positions) = welder.resolve();
    let ids: Vec<Vec<usize>> = polys
        .iter()
        .map(|poly| poly.points.iter().map(|&p| id_map[&point_bits(p)]).collect())
        .collect();
    let src_ids: Vec<usize> = polys.iter().map(|p| p.source).collect();
    let closed = close_soup(&ids, &src_ids, &positions, eps);

    let mut mesh = EditMesh::new();
    for &p in &positions {
        mesh.add_vertex(p[0], p[1], p[2])?;
    }
    let mut face_source: HashMap<i32, usize> = HashMap::new();
    let mut locations: Vec<BooleanLocation> = Vec::new();
    let mut non_manifold = 0usize;
    for (lp, src_i) in &closed.loops {
        let lp_i32: Vec<i32> = lp.iter().map(|&v| v as i32).collect();
        match mesh.add_face(&lp_i32, 0) {
            Ok(fid) => {
                face_source.insert(fid, *src_i);
            }
            Err(_err) => {
                non_manifold += 1;
                if locations.len() < BOOLEAN_MAX_LOCATIONS {
                    locations.push(BooleanLocation {
                        reason: 1,
                        output: output_idx,
                        position: midpoint(positions[lp[0]], positions[lp[1]]),
                    });
                }
            }
        }
    }
    let live_faces = mesh.faces();
    let mut provenance = Vec::with_capacity(live_faces.len());
    for &f in &live_faces {
        let s = sources[face_source[&f]];
        provenance.push((s.operand, s.face, s.triangle));
    }
    let mut open_edges = 0usize;
    for e in mesh.edges() {
        if !mesh.is_boundary_edge(e) {
            continue;
        }
        open_edges += 1;
        if locations.len() < BOOLEAN_MAX_LOCATIONS {
            let [a, b] = mesh.edge_vertices(e);
            locations.push(BooleanLocation {
                reason: 0,
                output: output_idx,
                position: midpoint(mesh.position(a), mesh.position(b)),
            });
        }
    }
    Ok(BooleanOutputMesh {
        mesh,
        provenance,
        metrics: BooleanOutputMetrics {
            tree_nodes: 0,
            fragments: 0,
            faces: live_faces.len(),
            welded: welded_count,
            slivers: closed.slivers,
            collapsed: closed.collapsed,
            t_junctions: closed.inserted,
            non_manifold,
            open_edges,
            attempts: 0,
        },
        locations,
    })
}

// Try progressively finer tolerances (down to 1/16384, gated by eps_floor) before widening
// to 4.0 so slivered thin shells resolve cleanly without collapsing adjacent strips.
const ATTEMPTS: [(f64, bool); 13] = [
    (1.0, true),
    (0.25, true),
    (0.0625, true),
    (0.015625, true),
    (0.00390625, true),
    (0.0009765625, true),
    (0.000244140625, true),
    (0.00006103515625, true),
    (4.0, true),
    (1.0, false),
    (0.25, false),
    (0.0625, false),
    (4.0, false),
];

pub fn run_boolean_job(
    mesh_a: &EditMesh,
    mesh_b: &EditMesh,
    op: BooleanJobOp,
    eps: f64,
    work_budget: f64,
) -> Result<BooleanJobReport, KernelError> {
    if !eps.is_finite() || eps <= 0.0 {
        return Err(KernelError::invalid_value(
            "tolerance",
            "tolerance is a positive number",
        ));
    }
    let mut sources: Vec<SourceEntry> = Vec::new();
    let a = prepare_operand(mesh_a, 0, &mut sources)?;
    let b = prepare_operand(mesh_b, 1, &mut sources)?;
    let mut originals = a.originals.clone();
    originals.extend(b.originals.iter().copied());
    let max_coord = a
        .components
        .iter()
        .chain(b.components.iter())
        .flatten()
        .flat_map(|poly| poly.points.iter())
        .flatten()
        .map(|c| c.abs())
        .fold(1.0f64, f64::max);
    let eps_floor = max_coord * 1e-12;

    let ops: Vec<BooleanJobOp> = if op == BooleanJobOp::Split {
        vec![BooleanJobOp::Difference, BooleanJobOp::Intersection]
    } else {
        vec![op]
    };
    let mut spent = 0.0f64;
    let mut outputs = Vec::with_capacity(ops.len());
    for (idx, sub_op) in ops.into_iter().enumerate() {
        let mut best: Option<BooleanOutputMesh> = None;
        let mut attempts = 0usize;
        for &(scale_f, settle) in &ATTEMPTS {
            let scaled_eps = eps * scale_f;
            if scaled_eps < eps_floor {
                continue;
            }
            attempts += 1;
            let (polys, tree_nodes, fragments) =
                evaluate_single(&a, &b, sub_op, scaled_eps, settle, &mut spent, work_budget)?;
            let mut assembled = assemble(&polys, &originals, &sources, scaled_eps, idx as u8)?;
            assembled.metrics.tree_nodes = tree_nodes;
            assembled.metrics.fragments = fragments;
            assembled.metrics.attempts = attempts;
            let clean = assembled.metrics.open_edges == 0 && assembled.metrics.non_manifold == 0;
            let is_better = match &best {
                None => true,
                Some(prev) => {
                    let cur_key = (
                        assembled.metrics.open_edges + assembled.metrics.non_manifold,
                        assembled.metrics.collapsed,
                        assembled.metrics.slivers,
                    );
                    let prev_key = (
                        prev.metrics.open_edges + prev.metrics.non_manifold,
                        prev.metrics.collapsed,
                        prev.metrics.slivers,
                    );
                    cur_key < prev_key
                }
            };
            if is_better {
                best = Some(assembled);
            }
            if clean {
                break;
            }
        }
        outputs.push(best.unwrap());
    }

    Ok(BooleanJobReport {
        outputs,
        input_triangles: sources.len(),
        tool_components: b.components.len(),
        work_spent: spent,
    })
}
