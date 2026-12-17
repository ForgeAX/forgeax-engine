//! Exact BSP-tree CSG boolean operator (`difference`, `union`, `intersection`)
//! matching `@forgeax/engine-modeling`'s `bsp.ts` + `boolean-ts.ts` semantics in native Rust.

use std::collections::{BTreeMap, HashMap, HashSet};

use crate::error::KernelError;
use crate::mesh::geom::{add, cross, dot, length, newell, normalize, scale, sub, Vec3};
use crate::mesh::rewrite::{merge_flags, triangulate_loop};
use crate::mesh::{EditMesh, EDGE_SHARP, NONE};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum BooleanOp {
    Union = 0,
    Difference = 1,
    Intersection = 2,
}

impl BooleanOp {
    pub fn from_u8(v: u8) -> Option<Self> {
        match v {
            0 => Some(Self::Union),
            1 => Some(Self::Difference),
            2 => Some(Self::Intersection),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy)]
struct Plane {
    n: Vec3,
    w: f64,
}

#[derive(Debug, Clone)]
struct Poly {
    points: Vec<Vec3>,
    plane: Plane,
    source: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PolyClass {
    In,
    Out,
    OnSame,
    OnOpposite,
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

const COPLANAR: u8 = 0;
const FRONT: u8 = 1;
const BACK: u8 = 2;
const SPANNING: u8 = 3;

fn plane_of(a: Vec3, b: Vec3, c: Vec3) -> Option<Plane> {
    let n_raw = cross(sub(b, a), sub(c, a));
    let l = length(n_raw);
    if l == 0.0 {
        return None;
    }
    let n = scale(n_raw, 1.0 / l);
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

struct SplitResult {
    front: Option<Poly>,
    back: Option<Poly>,
    coplanar: Option<Poly>,
    aligned: bool,
}

fn split_poly(plane: Plane, poly: Poly, eps: f64) -> SplitResult {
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
    match kind {
        COPLANAR => {
            let aligned = dot(plane.n, poly.plane.n) > 0.0;
            return SplitResult {
                front: None,
                back: None,
                coplanar: Some(poly),
                aligned,
            };
        }
        FRONT => {
            return SplitResult {
                front: Some(poly),
                back: None,
                coplanar: None,
                aligned: false,
            }
        }
        BACK => {
            return SplitResult {
                front: None,
                back: Some(poly),
                coplanar: None,
                aligned: false,
            }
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
            let v = add(vi, scale(sub(vj, vi), t));
            f.push(v);
            b.push(v);
        }
    }
    SplitResult {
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

fn bounds_of(polys: &[Poly]) -> Bounds {
    let mut min = [f64::INFINITY; 3];
    let mut max = [f64::NEG_INFINITY; 3];
    for poly in polys {
        for p in &poly.points {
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
        for p in &poly.points {
            if p[k] < lo {
                lo = p[k];
            }
            if p[k] > hi {
                hi = p[k];
            }
        }
        if lo > bounds.max[k] + eps || hi < bounds.min[k] - eps {
            return true;
        }
    }
    false
}

struct BspTree {
    nodes: Vec<BspNode>,
    root: Option<usize>,
    bounds: Bounds,
}

impl BspTree {
    fn build(polys: &[Poly], eps: f64) -> Self {
        let bounds = bounds_of(polys);
        let mut nodes: Vec<BspNode> = Vec::new();
        if polys.is_empty() {
            return Self {
                nodes,
                root: None,
                bounds,
            };
        }
        enum Attach {
            Root,
            Front(usize),
            Back(usize),
        }
        let mut stack: Vec<(Vec<Poly>, Attach)> = vec![(polys.to_vec(), Attach::Root)];
        let mut root = None;
        while let Some((list, attach)) = stack.pop() {
            if list.is_empty() {
                continue;
            }
            let plane = list[0].plane;
            let idx = nodes.len();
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
                let s = split_poly(plane, poly, eps);
                if let Some(fp) = s.front {
                    front.push(fp);
                }
                if let Some(bp) = s.back {
                    back.push(bp);
                }
            }
            if !front.is_empty() {
                stack.push((front, Attach::Front(idx)));
            }
            if !back.is_empty() {
                stack.push((back, Attach::Back(idx)));
            }
        }
        Self {
            nodes,
            root,
            bounds,
        }
    }

    fn classify(&self, polys: &[Poly], eps: f64) -> Vec<(Poly, PolyClass)> {
        let mut out = Vec::new();
        let Some(root_idx) = self.root else {
            for p in polys {
                out.push((p.clone(), PolyClass::Out));
            }
            return out;
        };
        for poly in polys {
            if disjoint(poly, self.bounds, eps) {
                out.push((poly.clone(), PolyClass::Out));
                continue;
            }
            self.classify_rec(poly.clone(), root_idx, eps, &mut out);
        }
        out
    }

    fn combine(front: PolyClass, back: PolyClass, aligned: bool) -> PolyClass {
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

    fn classify_rec(
        &self,
        poly: Poly,
        node_idx: usize,
        eps: f64,
        out: &mut Vec<(Poly, PolyClass)>,
    ) {
        let node = &self.nodes[node_idx];
        let s = split_poly(node.plane, poly, eps);
        if let Some(fp) = s.front {
            if let Some(fi) = node.front {
                self.classify_rec(fp, fi, eps, out);
            } else {
                out.push((fp, PolyClass::Out));
            }
        }
        if let Some(bp) = s.back {
            if let Some(bi) = node.back {
                self.classify_rec(bp, bi, eps, out);
            } else {
                out.push((bp, PolyClass::In));
            }
        }
        if let Some(cp) = s.coplanar {
            let mut front_res = Vec::new();
            if let Some(fi) = node.front {
                self.classify_rec(cp, fi, eps, &mut front_res);
            } else {
                front_res.push((cp, PolyClass::Out));
            }
            for (piece, f_cls) in front_res {
                let mut back_res = Vec::new();
                if let Some(bi) = node.back {
                    self.classify_rec(piece, bi, eps, &mut back_res);
                } else {
                    back_res.push((piece, PolyClass::In));
                }
                for (b_piece, b_cls) in back_res {
                    out.push((b_piece, Self::combine(f_cls, b_cls, s.aligned)));
                }
            }
        }
    }
}

struct SourceEdge {
    start: Vec3,
    end: Vec3,
    flags: u8,
}

struct SourceMeta {
    mat_name: String,
    label_name: String,
    role_name: String,
    flags: u8,
    tags: Vec<String>,
    edges: Vec<SourceEdge>,
}

fn mesh_to_components(mesh: &EditMesh, sources: &mut Vec<SourceMeta>, eps: f64) -> Vec<Vec<Poly>> {
    let faces = mesh.faces();
    if faces.is_empty() {
        return Vec::new();
    }
    // Edge-connected components
    let mut comp_of: HashMap<i32, usize> = HashMap::new();
    let mut comps: Vec<Vec<i32>> = Vec::new();
    for &seed in &faces {
        if comp_of.contains_key(&seed) {
            continue;
        }
        let cid = comps.len();
        let mut stack = vec![seed];
        let mut list = Vec::new();
        comp_of.insert(seed, cid);
        while let Some(f) = stack.pop() {
            list.push(f);
            for h in mesh.face_halves(f) {
                let g = mesh.h_face[(h ^ 1) as usize];
                if g != NONE && !comp_of.contains_key(&g) {
                    comp_of.insert(g, cid);
                    stack.push(g);
                }
            }
        }
        comps.push(list);
    }

    let mut out_comps = Vec::new();
    for comp in comps {
        let mut polys = Vec::new();
        for f in comp {
            let verts = mesh.face_vertices(f);
            if verts.len() < 3 {
                continue;
            }
            let mat_name = mesh
                .material_names
                .get(mesh.f_material[f as usize] as usize)
                .cloned()
                .unwrap_or_else(|| "Default".into());
            let label_name = mesh
                .label_names
                .get(mesh.f_label[f as usize] as usize)
                .cloned()
                .unwrap_or_default();
            let role_name = mesh
                .role_names
                .get(mesh.f_role[f as usize] as usize)
                .cloned()
                .unwrap_or_default();
            let mut tags = Vec::new();
            for (ti, tname) in mesh.tag_names.iter().enumerate() {
                if mesh.has_tag(f, ti as i32) {
                    tags.push(tname.clone());
                }
            }
            let src_idx = sources.len();
            sources.push(SourceMeta {
                mat_name,
                label_name,
                role_name,
                flags: mesh.f_flags[f as usize],
                tags,
                edges: mesh
                    .face_halves(f)
                    .into_iter()
                    .filter_map(|h| {
                        let flags = mesh.e_flags[(h >> 1) as usize];
                        (flags != 0).then(|| {
                            let [a, b] = mesh.edge_vertices(h >> 1);
                            SourceEdge {
                                start: mesh.position(a),
                                end: mesh.position(b),
                                flags,
                            }
                        })
                    })
                    .collect(),
            });
            let points: Vec<_> = verts.iter().map(|&v| mesh.position(v)).collect();
            if let Some(plane) = planar_plane(&points, eps).filter(|plane| {
                (0..points.len()).all(|i| {
                    let origin = points[i];
                    let edge = sub(points[(i + 1) % points.len()], origin);
                    let side = cross(plane.n, edge);
                    points
                        .iter()
                        .all(|&p| dot(side, sub(p, origin)) >= -eps * length(edge))
                })
            }) {
                // BSP can clip a convex face directly. Its artificial triangulation diagonals
                // otherwise become more vertices whenever a cutter crosses them.
                polys.push(Poly {
                    points,
                    plane,
                    source: src_idx,
                });
            } else if let Some(indices) = triangulate_loop(&points) {
                for tri in indices.chunks_exact(3) {
                    let [a, b, c] = [points[tri[0]], points[tri[1]], points[tri[2]]];
                    if let Some(plane) = plane_of(a, b, c) {
                        polys.push(Poly {
                            points: vec![a, b, c],
                            plane,
                            source: src_idx,
                        });
                    }
                }
            }
        }
        if !polys.is_empty() {
            out_comps.push(polys);
        }
    }
    out_comps
}

struct Welder {
    positions: Vec<Vec3>,
    parent: Vec<usize>,
    cells: HashMap<(i64, i64, i64), Vec<usize>>,
    eps: f64,
}

impl Welder {
    fn new(eps: f64) -> Self {
        Self {
            positions: Vec::new(),
            parent: Vec::new(),
            cells: HashMap::new(),
            eps,
        }
    }

    fn find(&mut self, mut x: usize) -> usize {
        let mut root = x;
        while self.parent[root] != root {
            root = self.parent[root];
        }
        while self.parent[x] != root {
            let nxt = self.parent[x];
            self.parent[x] = root;
            x = nxt;
        }
        root
    }

    fn add(&mut self, p: Vec3) -> usize {
        let size = (self.eps * 4.0).max(1e-9);
        let ix = (p[0] / size).floor() as i64;
        let iy = (p[1] / size).floor() as i64;
        let iz = (p[2] / size).floor() as i64;
        let id = self.positions.len();
        self.positions.push(p);
        self.parent.push(id);
        let eps2 = self.eps * self.eps;
        for dx in -1..=1 {
            for dy in -1..=1 {
                for dz in -1..=1 {
                    if let Some(list) = self.cells.get(&(ix + dx, iy + dy, iz + dz)).cloned() {
                        for other in list {
                            let q = self.positions[other];
                            let d0 = q[0] - p[0];
                            let d1 = q[1] - p[1];
                            let d2 = q[2] - p[2];
                            if d0 * d0 + d1 * d1 + d2 * d2 <= eps2 {
                                let ra = self.find(other);
                                let rb = self.find(id);
                                if ra != rb {
                                    self.parent[ra.max(rb)] = ra.min(rb);
                                }
                            }
                        }
                    }
                }
            }
        }
        self.cells.entry((ix, iy, iz)).or_default().push(id);
        id
    }
}

fn segment_insertions(loops: &[Vec<usize>], positions: &[Vec3], eps: f64) -> Vec<Vec<usize>> {
    // Collect all vertices that lie on any open (T-junction) edge
    let mut directed: HashSet<(usize, usize)> = HashSet::new();
    for lp in loops {
        for i in 0..lp.len() {
            directed.insert((lp[i], lp[(i + 1) % lp.len()]));
        }
    }
    let mut open_verts: HashSet<usize> = HashSet::new();
    let mut open_edges: HashSet<(usize, usize)> = HashSet::new();
    for &(a, b) in &directed {
        if !directed.contains(&(b, a)) {
            open_verts.insert(a);
            open_verts.insert(b);
            open_edges.insert((a, b));
        }
    }
    if open_edges.is_empty() {
        return loops.to_vec();
    }
    let candidates: Vec<usize> = open_verts.into_iter().collect();
    let eps2 = eps * eps;
    let mut edge_splits: HashMap<(usize, usize), Vec<(f64, usize)>> = HashMap::new();

    for &(a, b) in &open_edges {
        let pa = positions[a];
        let pb = positions[b];
        let ab = sub(pb, pa);
        let l2 = dot(ab, ab);
        if l2 <= eps2 {
            continue;
        }
        let min_x = pa[0].min(pb[0]) - eps;
        let max_x = pa[0].max(pb[0]) + eps;
        let min_y = pa[1].min(pb[1]) - eps;
        let max_y = pa[1].max(pb[1]) + eps;
        let min_z = pa[2].min(pb[2]) - eps;
        let max_z = pa[2].max(pb[2]) + eps;

        let mut ins = Vec::new();
        for &v in &candidates {
            if v == a || v == b {
                continue;
            }
            let pv = positions[v];
            if pv[0] < min_x
                || pv[0] > max_x
                || pv[1] < min_y
                || pv[1] > max_y
                || pv[2] < min_z
                || pv[2] > max_z
            {
                continue;
            }
            let t = dot(sub(pv, pa), ab) / l2;
            if t <= 1e-6 || t >= 1.0 - 1e-6 {
                continue;
            }
            let proj = add(pa, scale(ab, t));
            let d = sub(pv, proj);
            if dot(d, d) <= eps2 {
                ins.push((t, v));
            }
        }
        if !ins.is_empty() {
            ins.sort_by(|x, y| x.0.total_cmp(&y.0));
            edge_splits.insert((a, b), ins);
        }
    }

    if edge_splits.is_empty() {
        return loops.to_vec();
    }
    loops
        .iter()
        .map(|lp| {
            let mut out = Vec::with_capacity(lp.len() + 2);
            for i in 0..lp.len() {
                let a = lp[i];
                let b = lp[(i + 1) % lp.len()];
                out.push(a);
                if let Some(ins) = edge_splits.get(&(a, b)) {
                    for &(_, v) in ins {
                        if out.last().copied() != Some(v) {
                            out.push(v);
                        }
                    }
                }
            }
            out
        })
        .collect()
}

fn planar_plane(points: &[Vec3], eps: f64) -> Option<Plane> {
    let normal = newell(points);
    let magnitude = length(normal);
    if magnitude <= eps * eps {
        return None;
    }
    let n = scale(normal, 1.0 / magnitude);
    let w = dot(n, points[0]);
    points
        .iter()
        .all(|&p| (dot(n, p) - w).abs() <= eps)
        .then_some(Plane { n, w })
}

/// Cancel shared half-edges and trace the oriented boundaries of a planar face region.
fn region_boundaries<'a>(
    fragments: impl IntoIterator<Item = &'a [usize]>,
) -> Option<Vec<Vec<usize>>> {
    let mut edges = HashSet::new();
    for lp in fragments {
        for (&a, &b) in lp.iter().zip(lp.iter().cycle().skip(1)).take(lp.len()) {
            if !edges.remove(&(b, a)) && !edges.insert((a, b)) {
                return None;
            }
        }
    }
    let mut next = BTreeMap::new();
    for (a, b) in edges {
        if next.insert(a, b).is_some() {
            return None;
        }
    }
    let mut loops = Vec::new();
    while let Some((&start, _)) = next.first_key_value() {
        let mut boundary = Vec::new();
        let mut vertex = start;
        while let Some(following) = next.remove(&vertex) {
            boundary.push(vertex);
            vertex = following;
        }
        if vertex != start || boundary.len() < 3 {
            return None;
        }
        loops.push(boundary);
    }
    Some(loops)
}

fn polygon_points(lp: &[usize], positions: &[Vec3]) -> Vec<Vec3> {
    lp.iter().map(|&v| positions[v]).collect()
}

/// One shared plane cuts every fragment that crosses it. Both sides of a split edge
/// reference the same new vertex so internal edges still cancel exactly.
fn split_band(
    fragments: Vec<Vec<usize>>,
    axis: Vec3,
    offset: f64,
    positions: &mut Vec<Vec3>,
    eps: f64,
) -> (Vec<Vec<usize>>, Vec<Vec<usize>>) {
    let mut lower = Vec::new();
    let mut upper = Vec::new();
    let mut inserted = HashMap::new();
    for lp in fragments {
        let distances: Vec<_> = lp
            .iter()
            .map(|&v| dot(positions[v], axis) - offset)
            .collect();
        if !distances.iter().any(|&d| d > eps) {
            lower.push(lp);
            continue;
        }
        if !distances.iter().any(|&d| d < -eps) {
            upper.push(lp);
            continue;
        }
        let mut below = Vec::new();
        let mut above = Vec::new();
        for i in 0..lp.len() {
            let j = (i + 1) % lp.len();
            let [a, b] = [lp[i], lp[j]];
            let [da, db] = [distances[i], distances[j]];
            if da <= eps {
                below.push(a);
            }
            if da >= -eps {
                above.push(a);
            }
            if (da > eps && db < -eps) || (da < -eps && db > eps) {
                let x = *inserted.entry((a.min(b), a.max(b))).or_insert_with(|| {
                    let p = add(
                        positions[a],
                        scale(sub(positions[b], positions[a]), da / (da - db)),
                    );
                    let x = positions.len();
                    positions.push(p);
                    x
                });
                below.push(x);
                above.push(x);
            }
        }
        lower.push(below);
        upper.push(above);
    }
    (lower, upper)
}

/// Split a source region along its long axis through every inner loop. This keeps
/// the bore and replaces the unrelated BSP fragments with hole-free editable faces.
fn rebuild_source_region(
    fragments: &[usize],
    loops: &[Vec<usize>],
    positions: &mut Vec<Vec3>,
    eps: f64,
) -> Option<Vec<Vec<usize>>> {
    let plane = planar_plane(&polygon_points(&loops[fragments[0]], positions), eps)?;
    if fragments
        .iter()
        .flat_map(|&i| &loops[i])
        .any(|&v| (dot(positions[v], plane.n) - plane.w).abs() > eps)
    {
        return None;
    }
    let boundaries = region_boundaries(fragments.iter().map(|&i| loops[i].as_slice()))?;
    let is_inner = |lp: &[usize], positions: &[Vec3]| {
        dot(newell(&polygon_points(lp, positions)), plane.n) < 0.0
    };
    if !boundaries.iter().any(|lp| is_inner(lp, positions)) {
        return boundaries
            .iter()
            .all(|lp| triangulate_loop(&polygon_points(lp, positions)).is_some())
            .then_some(boundaries);
    }
    let basis = [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]];
    let seed = (0..3)
        .min_by(|&a, &b| plane.n[a].abs().total_cmp(&plane.n[b].abs()))
        .unwrap();
    let x = normalize(sub(basis[seed], scale(plane.n, plane.n[seed])));
    let y = cross(plane.n, x);
    let projection_range = |axis: Vec3, vertices: &mut dyn Iterator<Item = &usize>| {
        vertices.fold([f64::INFINITY, f64::NEG_INFINITY], |[lo, hi], &v| {
            let t = dot(positions[v], axis);
            [lo.min(t), hi.max(t)]
        })
    };
    let [xmin, xmax] = projection_range(x, &mut boundaries.iter().flatten());
    let [ymin, ymax] = projection_range(y, &mut boundaries.iter().flatten());
    let across = if xmax - xmin >= ymax - ymin { y } else { x };
    let mut spans: Vec<_> = boundaries
        .iter()
        .filter(|lp| is_inner(lp, positions))
        .map(|lp| projection_range(across, &mut lp.iter()))
        .collect();
    spans.sort_unstable_by(|a, b| a[0].total_cmp(&b[0]).then(a[1].total_cmp(&b[1])));
    let mut cuts = Vec::new();
    for [lo, hi] in spans {
        if !cuts.iter().any(|&cut| cut > lo + eps && cut < hi - eps) {
            cuts.push(lo + (hi - lo) * 0.5);
        }
    }
    cuts.sort_unstable_by(f64::total_cmp);
    let mut out = Vec::new();
    let mut pending: Vec<_> = fragments.iter().map(|&i| loops[i].clone()).collect();
    for cut in cuts {
        let (below, above) = split_band(pending, across, cut, positions, eps);
        out.extend(region_boundaries(below.iter().map(Vec::as_slice))?);
        pending = above;
    }
    out.extend(region_boundaries(pending.iter().map(Vec::as_slice))?);
    if out.is_empty()
        || out.iter().any(|lp| {
            is_inner(lp, positions) || triangulate_loop(&polygon_points(lp, positions)).is_none()
        })
    {
        return None;
    }
    Some(out)
}

fn on_source_edge(point: Vec3, edge: &SourceEdge, eps: f64) -> bool {
    let axis = sub(edge.end, edge.start);
    let length = length(axis);
    if length <= eps {
        return false;
    }
    let axis = scale(axis, 1.0 / length);
    let delta = sub(point, edge.start);
    let t = dot(delta, axis);
    let perpendicular = cross(delta, axis);
    t >= -eps && t <= length + eps && dot(perpendicular, perpendicular) <= eps * eps
}

fn remove_straight_vertices(
    loops: &mut [Vec<usize>],
    source_ids: &[usize],
    sources: &[SourceMeta],
    positions: &[Vec3],
    eps: f64,
) {
    let mut must_keep = vec![false; positions.len()];
    for (lp, &source) in loops.iter().zip(source_ids) {
        for (i, &v) in lp.iter().enumerate() {
            let prev = positions[lp[(i + lp.len() - 1) % lp.len()]];
            let next = positions[lp[(i + 1) % lp.len()]];
            let incoming = sub(positions[v], prev);
            let outgoing = sub(next, positions[v]);
            // A seam vertex can disappear only if every incident face can bypass it.
            if lp.len() == 3
                || dot(incoming, outgoing) <= 0.0
                || length(cross(incoming, outgoing)) > eps * length(sub(next, prev))
                || sources[source].edges.iter().any(|e| {
                    length(sub(positions[v], e.start)) <= eps
                        || length(sub(positions[v], e.end)) <= eps
                })
            {
                must_keep[v] = true;
            }
        }
    }
    for lp in loops {
        lp.retain(|&v| must_keep[v]);
    }
}

/// Execute CSG boolean (`Union`, `Difference`, `Intersection`) between `target` and `tool`,
/// replacing `target` in place with the welded, manifold result mesh.
pub fn boolean_op(
    target: &mut EditMesh,
    tool: &EditMesh,
    op: BooleanOp,
    eps: f64,
) -> Result<usize, KernelError> {
    *target = boolean_mesh(target, tool, op, eps)?;
    Ok(target.face_count())
}

/// Execute CSG boolean (`Union`, `Difference`, `Intersection`) between `target` and `tool`,
/// returning the welded, manifold result mesh without mutating `target`.
pub fn boolean_mesh(
    target: &EditMesh,
    tool: &EditMesh,
    op: BooleanOp,
    eps: f64,
) -> Result<EditMesh, KernelError> {
    let mut sources: Vec<SourceMeta> = Vec::new();
    let a_comps = mesh_to_components(target, &mut sources, eps);
    let target_sources = sources.len();
    let b_comps = mesh_to_components(tool, &mut sources, eps);
    if a_comps.is_empty() || b_comps.is_empty() {
        return Err(KernelError::precondition(
            "boolean",
            "both operands must be non-empty",
        ));
    }

    let a_all: Vec<Poly> = a_comps.into_iter().flatten().collect();
    let target_tree = BspTree::build(&a_all, eps);
    let tool_trees: Vec<(Vec<Poly>, BspTree)> = b_comps
        .into_iter()
        .map(|polys| {
            let tree = BspTree::build(&polys, eps);
            (polys, tree)
        })
        .collect();

    let mut out_polys: Vec<Poly> = Vec::new();
    let mut pending: Vec<Poly> = a_all;
    for (_, t_tree) in &tool_trees {
        let classified = t_tree.classify(&pending, eps);
        let mut next = Vec::new();
        for (poly, cls) in classified {
            match op {
                BooleanOp::Union => {
                    if matches!(cls, PolyClass::Out | PolyClass::OnSame) {
                        next.push(poly);
                    }
                }
                BooleanOp::Difference => {
                    if matches!(cls, PolyClass::Out | PolyClass::OnOpposite) {
                        next.push(poly);
                    }
                }
                BooleanOp::Intersection => {
                    if matches!(cls, PolyClass::In | PolyClass::OnSame) {
                        out_polys.push(poly);
                    } else if matches!(cls, PolyClass::Out | PolyClass::OnOpposite) {
                        next.push(poly);
                    }
                }
            }
        }
        pending = next;
    }
    if op != BooleanOp::Intersection {
        out_polys.extend(pending);
    }

    for (i, (t_polys, _)) in tool_trees.iter().enumerate() {
        let mut polys: Vec<Poly> = target_tree
            .classify(t_polys, eps)
            .into_iter()
            .filter_map(|(p, cls)| {
                let keep = match op {
                    BooleanOp::Union => cls == PolyClass::Out,
                    BooleanOp::Difference | BooleanOp::Intersection => cls == PolyClass::In,
                };
                if keep {
                    Some(p)
                } else {
                    None
                }
            })
            .collect();
        for (j, (_, other_tree)) in tool_trees.iter().enumerate() {
            if j == i || polys.is_empty() {
                continue;
            }
            polys = other_tree
                .classify(&polys, eps)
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
            out_polys.push(if op == BooleanOp::Difference {
                flip_poly(poly)
            } else {
                poly
            });
        }
    }

    // Weld vertices and resolve T-junctions
    let mut welder = Welder::new(eps);
    let mut raw_ids: Vec<(Vec<usize>, usize)> = Vec::with_capacity(out_polys.len());
    for poly in &out_polys {
        let ids: Vec<usize> = poly.points.iter().map(|&p| welder.add(p)).collect();
        raw_ids.push((ids, poly.source));
    }
    let mut dense_map: HashMap<usize, usize> = HashMap::new();
    let mut positions: Vec<Vec3> = Vec::new();
    let mut raw_to_dense = vec![0usize; welder.positions.len()];
    for i in 0..welder.positions.len() {
        let r = welder.find(i);
        let d = *dense_map.entry(r).or_insert_with(|| {
            let idx = positions.len();
            positions.push(welder.positions[r]);
            idx
        });
        raw_to_dense[i] = d;
    }

    let mut clean_loops: Vec<Vec<usize>> = Vec::new();
    let mut clean_srcs: Vec<usize> = Vec::new();
    let min_area = eps * eps;
    for (ids, src) in raw_ids {
        let mut lp: Vec<usize> = Vec::with_capacity(ids.len());
        for raw in ids {
            let v = raw_to_dense[raw];
            if lp.last().copied() != Some(v) {
                lp.push(v);
            }
        }
        while lp.len() > 1 && lp.first() == lp.last() {
            lp.pop();
        }
        if lp.len() < 3 {
            continue;
        }
        let uniq: HashSet<usize> = lp.iter().copied().collect();
        if uniq.len() != lp.len() {
            continue;
        }
        let pts: Vec<Vec3> = lp.iter().map(|&v| positions[v]).collect();
        let area = 0.5 * length(newell(&pts));
        if area <= min_area {
            continue;
        }
        clean_loops.push(lp);
        clean_srcs.push(src);
    }

    // Insert T-junction vertices along open seam edges
    let welded_loops = segment_insertions(&clean_loops, &positions, eps * 4.0);
    let welded_vertices = positions.len();
    let mut fragments_by_source = vec![Vec::new(); sources.len()];
    for (face, &source) in clean_srcs.iter().enumerate() {
        fragments_by_source[source].push(face);
    }
    let mut replacements = vec![None; sources.len()];
    for (source, fragments) in fragments_by_source
        .iter()
        .enumerate()
        .filter(|(_, group)| group.len() > 1)
    {
        let start = positions.len();
        replacements[source] = rebuild_source_region(fragments, &welded_loops, &mut positions, eps);
        if replacements[source].is_none() {
            positions.truncate(start);
        }
    }
    let mut fixed_loops = Vec::new();
    let mut fixed_sources = Vec::new();
    for (face, (lp, source)) in welded_loops.into_iter().zip(clean_srcs).enumerate() {
        if let Some(replacement) = &mut replacements[source] {
            if face == fragments_by_source[source][0] {
                fixed_sources.extend(std::iter::repeat_n(source, replacement.len()));
                fixed_loops.append(replacement);
            }
        } else {
            fixed_loops.push(lp);
            fixed_sources.push(source);
        }
    }
    if positions.len() != welded_vertices {
        // Adjacent source regions may independently cut the same edge at the same
        // point. Weld their band endpoints before propagating splits to neighbours.
        let mut weld = Welder::new(eps);
        for &point in &positions {
            weld.add(point);
        }
        for lp in &mut fixed_loops {
            for v in lp.iter_mut() {
                *v = weld.find(*v);
            }
            lp.dedup();
            if lp.first() == lp.last() {
                lp.pop();
            }
        }
        fixed_loops = segment_insertions(&fixed_loops, &positions, eps * 4.0);
    }
    remove_straight_vertices(&mut fixed_loops, &fixed_sources, &sources, &positions, eps);

    // Rebuild EditMesh cleanly preserving material slots, tags, labels, roles
    let mut next_mesh = EditMesh::new();
    // Preserve existing target name-table ordering first so slot indices stay synchronized
    for name in &target.material_names {
        next_mesh.name_index_material(name);
    }
    for name in &target.tag_names {
        next_mesh.tag_index(name, true);
    }
    for name in target.label_names.iter().skip(1) {
        next_mesh.name_index_label(name);
    }
    for name in target.role_names.iter().skip(1) {
        next_mesh.name_index_role(name);
    }

    let mut used_v: HashMap<usize, i32> = HashMap::new();
    let mut output_sources = Vec::new();
    let mut normals = Vec::new();
    for (lp, src_idx) in fixed_loops.into_iter().zip(fixed_sources) {
        if lp.len() < 3 {
            continue;
        }
        let mut v_ids = Vec::with_capacity(lp.len());
        for v in lp {
            let nv = match used_v.get(&v) {
                Some(&id) => id,
                None => {
                    let p = positions[v];
                    let id = next_mesh.add_vertex(p[0], p[1], p[2])?;
                    used_v.insert(v, id);
                    id
                }
            };
            if v_ids.last().copied() != Some(nv) {
                v_ids.push(nv);
            }
        }
        while v_ids.len() > 1 && v_ids.first() == v_ids.last() {
            v_ids.pop();
        }
        if v_ids.len() < 3 {
            continue;
        }
        let meta = &sources[src_idx];
        let mat = next_mesh.name_index_material(&meta.mat_name);
        let face = next_mesh.add_face(&v_ids, mat)?;
        next_mesh.f_flags[face as usize] = meta.flags;
        if !meta.label_name.is_empty() {
            next_mesh.f_label[face as usize] = next_mesh.name_index_label(&meta.label_name);
            next_mesh.f_role[face as usize] = next_mesh.name_index_role(&meta.role_name);
        }
        for tag in &meta.tags {
            let index = next_mesh.tag_index(tag, true);
            next_mesh.add_tag(face, index);
        }
        output_sources.push(src_idx);
        normals.push(crate::mesh::geom::face_normal(&next_mesh, face));
    }

    if output_sources.is_empty() {
        return Err(KernelError::degenerate(
            "boolean",
            "boolean operation produced an empty mesh",
        ));
    }
    const CREASE_COS: f64 = 0.9999;
    for edge in next_mesh.edges() {
        let [a, b] = next_mesh.edge_vertices(edge);
        let [a, b] = [next_mesh.position(a), next_mesh.position(b)];
        let [left, right] = [
            next_mesh.h_face[edge as usize * 2],
            next_mesh.h_face[edge as usize * 2 + 1],
        ];
        let mut flags = 0;
        for face in [left, right].into_iter().filter(|&f| f != NONE) {
            for source_edge in &sources[output_sources[face as usize]].edges {
                if on_source_edge(a, source_edge, eps * 4.0)
                    && on_source_edge(b, source_edge, eps * 4.0)
                {
                    flags = merge_flags(flags, source_edge.flags);
                }
            }
        }
        if left != NONE && right != NONE {
            let (left, right) = (left as usize, right as usize);
            if (output_sources[left] < target_sources) != (output_sources[right] < target_sources)
                && dot(normals[left], normals[right]) <= CREASE_COS
            {
                flags = merge_flags(flags, EDGE_SHARP);
            }
        }
        next_mesh.e_flags[edge as usize] = flags;
    }
    Ok(next_mesh)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ops::primitives::{append_box, Attribution};

    fn box_mesh(size: Vec3, center: Vec3, name: &str) -> EditMesh {
        let mut mesh = EditMesh::new();
        let attr = Attribution {
            material: mesh.name_index_material(name),
            label: mesh.name_index_label(name),
            tag: mesh.tag_index(name, true),
        };
        append_box(&mut mesh, size, [1; 3], center, attr).unwrap();
        mesh
    }

    fn assert_solid(mesh: &EditMesh, expected_volume: f64) -> usize {
        let mut triangles = 0;
        let mut volume = 0.0;
        for face in mesh.faces() {
            for h in mesh.face_halves(face) {
                assert_ne!(
                    mesh.h_face[(h ^ 1) as usize],
                    NONE,
                    "open edge on face {face}"
                );
            }
            let name = mesh.label_names[mesh.f_label[face as usize] as usize].as_str();
            assert!(!name.is_empty());
            assert_eq!(
                mesh.material_names[mesh.f_material[face as usize] as usize],
                name
            );
            assert!(mesh.has_tag(
                face,
                mesh.tag_names.iter().position(|tag| tag == name).unwrap() as i32
            ));
            let points: Vec<_> = mesh
                .face_vertices(face)
                .iter()
                .map(|&v| mesh.position(v))
                .collect();
            for tri in triangulate_loop(&points).unwrap().chunks_exact(3) {
                let [a, b, c] = [points[tri[0]], points[tri[1]], points[tri[2]]];
                assert!(length(cross(sub(b, a), sub(c, a))) > 1e-12);
                volume += dot(a, cross(b, c)) / 6.0;
                triangles += 1;
            }
        }
        assert!(
            (volume - expected_volume).abs() < 1e-9,
            "signed volume {volume}"
        );
        triangles
    }

    #[test]
    fn box_booleans_have_no_bsp_only_export_triangles() {
        for (op, volume, budget) in [
            (BooleanOp::Union, 1.252, 36),
            (BooleanOp::Difference, 0.58, 20),
            (BooleanOp::Intersection, 0.42, 12),
        ] {
            let mut target = box_mesh([1.0; 3], [0.0; 3], "body");
            let tool = box_mesh([0.7, 0.8, 1.2], [0.25, 0.2, 0.0], "tool");
            boolean_op(&mut target, &tool, op, 1e-7).unwrap();
            let triangles = assert_solid(&target, volume);
            assert!(
                triangles <= budget,
                "{op:?} exported {triangles} > {budget} triangles"
            );
        }
    }

    #[test]
    fn bore_mouths_keep_folded_rims_and_drop_partition_only_triangles() {
        use crate::ops::cut::hole_cut;
        let mut mesh = box_mesh([1.0, 0.4, 1.0], [0.0; 3], "body");
        let top = mesh
            .faces()
            .into_iter()
            .find(|&f| crate::mesh::geom::face_normal(&mesh, f)[1] > 0.99)
            .unwrap();
        let attr = Attribution {
            material: mesh.name_index_material("bore"),
            label: mesh.name_index_label("bore"),
            tag: mesh.tag_index("bore", true),
        };
        hole_cut(&mut mesh, top, &[[0.0; 2]], 0.2, 0.1, 12, attr, 1e-5).unwrap();
        let triangles = assert_solid(&mesh, 0.397);
        assert!(
            triangles <= 68,
            "blind bore exported {triangles} > 68 triangles"
        );
        let rims: Vec<_> = mesh
            .edges()
            .into_iter()
            .filter(|&e| {
                let [a, b] = [mesh.h_face[2 * e as usize], mesh.h_face[2 * e as usize + 1]];
                mesh.f_material[a as usize] != mesh.f_material[b as usize]
            })
            .collect();
        assert!(rims.len() >= 12);
        assert!(rims
            .iter()
            .all(|&e| mesh.e_flags[e as usize] & crate::mesh::EDGE_SHARP != 0));
    }

    #[test]
    fn cut_leaves_a_through_hole_when_a_source_face_has_two_boundaries() {
        let mut target = box_mesh([1.0; 3], [0.0; 3], "body");
        let tool = box_mesh([0.4, 0.4, 2.0], [0.0; 3], "tool");
        boolean_op(&mut target, &tool, BooleanOp::Difference, 1e-7).unwrap();
        assert_solid(&target, 0.84);
    }
}
