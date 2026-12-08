//! Exact B-Rep shape assembly (`ShapeAssembler`) and deduplicated entity copier (`Copier`),
//! matching `@forgeax/engine-modeling`'s `src/brep/assembler.ts` and `src/brep/copier.ts`.

use std::collections::BTreeMap;

use crate::brep::curves::{curve_point, pcurve_for, pcurve_point, shift_pcurve};
use crate::brep::faces::{coedge_ends, coedge_green, UV_TOL};
use crate::brep::ops::{bump_vertex_calls, bump_vertex_probes};
use crate::brep::surfaces::{surface_domain, SurfaceDomain};
use crate::brep::tolerance::{resolve_tolerance_model, ToleranceOptions};
use crate::brep::types::{
    brep_fail, BrepDetailCode, BrepShape, Coedge, Curve, Edge, Face, Frame, Loop, PCurve, Shell,
    Surface, Vertex, DEGENERATE_CURVE,
};
use crate::brep::validate::validate;
use crate::brep::vec::{cross3, dist3, dot3, len3, sub3, unit3, P2, P3};
use crate::ops::bevel_full::BevelError;

const CELL_OFFSETS: [i64; 3] = [0, -1, 1];

#[inline]
fn near(a: P2, b: P2) -> bool {
    (a[0] - b[0]).abs() <= UV_TOL && (a[1] - b[1]).abs() <= UV_TOL
}

#[inline]
fn js_round(x: f64) -> f64 {
    (x + 0.5).floor()
}

/// One edge of a loop, in loop order. A degenerate edge (a pole or apex) cannot derive its
/// pcurve and carries the `(u, v)` displacement `span` of the loop's traversal across it.
#[derive(Debug, Clone, PartialEq)]
pub struct LoopEdge {
    pub edge: usize,
    pub span: Option<P2>,
    /// An explicit parameter-space trim; required on a NURBS face, otherwise the closed form is derived.
    pub pcurve: Option<PCurve>,
}

impl LoopEdge {
    #[inline]
    pub fn new(edge: usize) -> Self {
        Self {
            edge,
            span: None,
            pcurve: None,
        }
    }

    #[inline]
    pub fn with_span(edge: usize, span: P2) -> Self {
        Self {
            edge,
            span: Some(span),
            pcurve: None,
        }
    }

    #[inline]
    pub fn with_pcurve(edge: usize, pcurve: PCurve) -> Self {
        Self {
            edge,
            span: None,
            pcurve: Some(pcurve),
        }
    }
}

/// Collects entities by index, derives the pcurve of each use in closed form, unwraps periodic
/// parameters along each loop, and returns a validated [`BrepShape`].
#[derive(Debug, Clone)]
pub struct ShapeAssembler {
    pub tol: f64,
    pub max_tol: f64,
    vertices: Vec<Vertex>,
    buckets: BTreeMap<(i64, i64, i64), Vec<usize>>,
    curves: Vec<Curve>,
    surfaces: Vec<Surface>,
    edges: Vec<Edge>,
    lines: BTreeMap<(usize, usize), usize>,
    coedges: Vec<Coedge>,
    loops: Vec<Loop>,
    faces: Vec<Face>,
    shells: Vec<Shell>,
}

impl ShapeAssembler {
    /// Construct an assembler with validated tolerance model for bounding diagonal `diag`.
    pub fn create(diag: f64, options: ToleranceOptions) -> Result<Self, BevelError> {
        let model = resolve_tolerance_model(diag, options)?;
        Ok(Self {
            tol: model.tol,
            max_tol: model.max_tol,
            vertices: Vec::new(),
            buckets: BTreeMap::new(),
            curves: Vec::new(),
            surfaces: Vec::new(),
            edges: Vec::new(),
            lines: BTreeMap::new(),
            coedges: Vec::new(),
            loops: Vec::new(),
            faces: Vec::new(),
            shells: Vec::new(),
        })
    }

    pub fn surface(&mut self, s: Surface) -> usize {
        self.surfaces.push(s);
        self.surfaces.len() - 1
    }

    pub fn curve(&mut self, c: Curve) -> usize {
        self.curves.push(c);
        self.curves.len() - 1
    }

    /// Find an existing vertex within `self.tol` (exact match wins immediately; ties break to the
    /// highest vertex index matching `assembler.ts`) or insert a new vertex.
    pub fn vertex(&mut self, p: P3) -> usize {
        bump_vertex_calls(1);
        let mut best: Option<usize> = None;
        let mut best_distance = self.tol;
        let cx = (p[0] / self.tol).floor() as i64;
        let cy = (p[1] / self.tol).floor() as i64;
        let cz = (p[2] / self.tol).floor() as i64;
        // The containing cell comes first. An exact match cannot have another stored vertex
        // at the same location; the index tie-breaker below handles all other equidistant pairs.
        for dx in CELL_OFFSETS {
            for dy in CELL_OFFSETS {
                for dz in CELL_OFFSETS {
                    let Some(bucket) = self.buckets.get(&(cx + dx, cy + dy, cz + dz)) else {
                        continue;
                    };
                    for &i in bucket {
                        bump_vertex_probes(1);
                        let d = dist3(self.vertices[i].p, p);
                        if d == 0.0 {
                            return i;
                        }
                        if d < best_distance
                            || (d == best_distance && best.is_none_or(|b| i > b))
                        {
                            best = Some(i);
                            best_distance = d;
                        }
                    }
                }
            }
        }
        if let Some(idx) = best {
            return idx;
        }
        let idx = self.vertices.len();
        self.vertices.push(Vertex { p, tol: self.tol });
        self.buckets.entry((cx, cy, cz)).or_default().push(idx);
        idx
    }

    /// An edge over `[t0, t1]` of a curve; the end vertices are created or found at the curve ends.
    pub fn edge(&mut self, curve: usize, t0: f64, t1: f64) -> usize {
        let p0 = curve_point(&self.curves[curve], t0);
        let p1 = curve_point(&self.curves[curve], t1);
        let v0 = self.vertex(p0);
        let v1 = self.vertex(p1);
        self.edges.push(Edge {
            curve: curve as i32,
            t0,
            t1,
            v0,
            v1,
            tol: self.tol,
        });
        self.edges.len() - 1
    }

    /// One straight edge per welded vertex pair, shared by all its incident faces.
    pub fn line(&mut self, a: P3, b: P3) -> LoopEdge {
        let va = self.vertex(a);
        let vb = self.vertex(b);
        let key = if va < vb { (va, vb) } else { (vb, va) };
        if let Some(&edge) = self.lines.get(&key) {
            return LoopEdge::new(edge);
        }
        let delta = sub3(b, a);
        let length = len3(delta);
        let d: P3 = if length == 0.0 {
            delta
        } else {
            [delta[0] / length, delta[1] / length, delta[2] / length]
        };
        let curve = self.curve(Curve::Line { o: a, d });
        let edge = self.edge(curve, 0.0, length);
        self.lines.insert(key, edge);
        LoopEdge::new(edge)
    }

    /// A pole or apex: one vertex, no curve, `t` in `[0, 1]`.
    pub fn degenerate_edge(&mut self, vertex: usize) -> usize {
        self.edges.push(Edge {
            curve: DEGENERATE_CURVE,
            t0: 0.0,
            t1: 1.0,
            v0: vertex,
            v1: vertex,
            tol: self.tol,
        });
        self.edges.len() - 1
    }

    /// Add a loop on `surface` from its edges in order. Each edge direction is found by searching
    /// for the assignment that is head-to-tail in 3D and in `(u, v)` (periods are unwrapped),
    /// closes exactly, and has the signed `(u, v)` area the loop kind requires.
    pub fn add_loop(
        &mut self,
        surface: usize,
        edges: &[LoopEdge],
        outer: bool,
    ) -> Result<usize, BevelError> {
        let domain = surface_domain(&self.surfaces[surface]);
        // Indexed by use position: a periodic seam used twice may carry a different pcurve per use.
        let mut natural: Vec<Option<PCurve>> = Vec::with_capacity(edges.len());
        for spec in edges {
            let edge = self.edges[spec.edge];
            if edge.curve < 0 {
                natural.push(None);
                continue;
            }
            if let Some(pc) = &spec.pcurve {
                natural.push(Some(pc.clone()));
                continue;
            }
            let derived = pcurve_for(
                &self.surfaces[surface],
                &self.curves[edge.curve as usize],
                edge.t0,
                edge.t1,
            )?;
            natural.push(Some(derived));
        }

        let Some(first) = edges.first() else {
            return brep_fail(
                BrepDetailCode::BadArgument,
                "a loop starting with a regular edge",
                Some(&format!("\"surface\":{surface}")),
            );
        };
        if self.edges[first.edge].curve < 0 {
            return brep_fail(
                BrepDetailCode::BadArgument,
                "a loop starting with a regular edge",
                Some(&format!("\"surface\":{surface}")),
            );
        }

        let forward: Vec<usize> = (0..edges.len()).collect();
        let mut found = self.search(&domain, &natural, edges, &forward, outer);
        if found.is_none() && edges.iter().all(|e| e.span.is_none()) {
            let reversed: Vec<usize> = (0..edges.len()).rev().collect();
            found = self.search(&domain, &natural, edges, &reversed, outer);
        }
        let Some(coedges) = found else {
            return brep_fail(
                BrepDetailCode::LoopOpen,
                "edges that chain head to tail and close in (u, v)",
                Some(&format!("\"surface\":{surface},\"edge\":{}", first.edge)),
            );
        };
        let normalized = self.normalize_period(&domain, coedges);
        let mut created = Vec::with_capacity(normalized.len());
        for c in normalized {
            self.coedges.push(c);
            created.push(self.coedges.len() - 1);
        }
        self.loops.push(Loop {
            coedges: created,
            outer,
        });
        Ok(self.loops.len() - 1)
    }

    /// Shift a periodic loop by whole periods so its smallest `(u, v)` lies in `[0, period)`.
    fn normalize_period(&self, domain: &SurfaceDomain, coedges: Vec<Coedge>) -> Vec<Coedge> {
        let mut min_u = f64::INFINITY;
        let mut min_v = f64::INFINITY;
        for c in &coedges {
            let start = coedge_ends(&self.edges[c.edge], c).start;
            if start[0] < min_u {
                min_u = start[0];
            }
            if start[1] < min_v {
                min_v = start[1];
            }
        }
        let du = if domain.u_period > 0.0 {
            -((min_u + UV_TOL) / domain.u_period).floor() * domain.u_period
        } else {
            0.0
        };
        let dv = if domain.v_period > 0.0 {
            -((min_v + UV_TOL) / domain.v_period).floor() * domain.v_period
        } else {
            0.0
        };
        if du == 0.0 && dv == 0.0 {
            return coedges;
        }
        coedges
            .into_iter()
            .map(|c| Coedge {
                edge: c.edge,
                reversed: c.reversed,
                pcurve: shift_pcurve(&c.pcurve, du, dv),
            })
            .collect()
    }

    fn search(
        &self,
        domain: &SurfaceDomain,
        natural: &[Option<PCurve>],
        edges: &[LoopEdge],
        order: &[usize],
        outer: bool,
    ) -> Option<Vec<Coedge>> {
        let n = order.len();
        let mut acc: Vec<Coedge> = Vec::with_capacity(n);
        let mut tried: Vec<u8> = vec![0; n + 1];
        let mut start_uv: Option<P2> = None;
        let mut k: usize = 0;

        loop {
            if k == n {
                if let Some(closed) = self.closed_loop(&acc, start_uv?, outer) {
                    return Some(closed);
                }
                k -= 1;
                acc.pop();
                continue;
            }
            let idx = order[k];
            let spec = &edges[idx];
            let edge = self.edges[spec.edge];
            let (prev_end, prev_vertex) = match acc.last() {
                None => (None, None),
                Some(last) => {
                    let le = self.edges[last.edge];
                    (
                        Some(coedge_ends(&le, last).end),
                        Some(if last.reversed { le.v0 } else { le.v1 }),
                    )
                }
            };
            let option_count: u8 = if edge.curve < 0 { 1 } else { 2 };
            let mut advanced = false;

            while tried[k] < option_count {
                let reversed = tried[k] == 1;
                tried[k] += 1;
                let start_vertex = if reversed { edge.v1 } else { edge.v0 };
                if prev_vertex.is_some_and(|pv| start_vertex != pv) {
                    continue;
                }
                let pcurve = if edge.curve < 0 {
                    match (spec.span, prev_end) {
                        (Some(span), Some(pe)) => PCurve::Line { o: pe, d: span },
                        _ => {
                            tried[k] = option_count;
                            break;
                        }
                    }
                } else {
                    let mut pc = natural[idx].as_ref()?.clone();
                    if let Some(pe) = prev_end {
                        let ts = if reversed { edge.t1 } else { edge.t0 };
                        let s0 = pcurve_point(&pc, ts);
                        let du = if domain.u_period > 0.0 {
                            js_round((pe[0] - s0[0]) / domain.u_period) * domain.u_period
                        } else {
                            0.0
                        };
                        let dv = if domain.v_period > 0.0 {
                            js_round((pe[1] - s0[1]) / domain.v_period) * domain.v_period
                        } else {
                            0.0
                        };
                        pc = shift_pcurve(&pc, du, dv);
                        if !near(pcurve_point(&pc, ts), pe) {
                            continue;
                        }
                    }
                    pc
                };
                let coedge = Coedge {
                    edge: spec.edge,
                    reversed,
                    pcurve,
                };
                if k == 0 {
                    start_uv = Some(coedge_ends(&edge, &coedge).start);
                }
                acc.push(coedge);
                k += 1;
                tried[k] = 0;
                advanced = true;
                break;
            }

            if !advanced {
                if k == 0 {
                    return None;
                }
                k -= 1;
                acc.pop();
            }
        }
    }

    fn closed_loop(&self, acc: &[Coedge], start_uv: P2, outer: bool) -> Option<Vec<Coedge>> {
        let head = acc.first()?;
        let last = acc.last()?;
        let e = self.edges[last.edge];
        let h = self.edges[head.edge];
        let end_v = if last.reversed { e.v0 } else { e.v1 };
        let start_v = if head.reversed { h.v1 } else { h.v0 };
        let end = coedge_ends(&e, last).end;
        if end_v != start_v || !near(end, start_uv) {
            return None;
        }
        let mut area = 0.0;
        for c in acc {
            area += coedge_green(&self.edges[c.edge], c);
        }
        if (outer && area > 0.0) || (!outer && area < 0.0) {
            Some(acc.to_vec())
        } else {
            None
        }
    }

    pub fn face(
        &mut self,
        surface: usize,
        loops: Vec<usize>,
        reversed: bool,
        label: impl Into<String>,
        role: impl Into<String>,
    ) -> usize {
        self.faces.push(Face {
            surface,
            loops,
            reversed,
            label: label.into(),
            role: role.into(),
        });
        self.faces.len() - 1
    }

    /// Form a face from its ordered outer boundary and holes.
    pub fn bounded_face<L: AsRef<[LoopEdge]>>(
        &mut self,
        surface: usize,
        loops: &[L],
        reversed: bool,
        label: impl Into<String>,
        role: impl Into<String>,
    ) -> Result<usize, BevelError> {
        let mut ids = Vec::with_capacity(loops.len());
        for (i, edges) in loops.iter().enumerate() {
            let lp = self.add_loop(surface, edges.as_ref(), i == 0)?;
            ids.push(lp);
        }
        Ok(self.face(surface, ids, reversed, label, role))
    }

    /// Orient a straight polygon about its requested outward normal before constructing its plane.
    pub fn planar_face(
        &mut self,
        points: &[P3],
        normal: P3,
        label: impl Into<String>,
    ) -> Result<usize, BevelError> {
        if points.len() < 3 {
            return brep_fail(
                BrepDetailCode::BadArgument,
                "a polygon of at least 3 points",
                None,
            );
        }
        let o = points[0];
        let x = unit3(sub3(points[1], o));
        let z = unit3(normal);
        let y = cross3(z, x);
        let mut last_x = 0.0;
        let mut last_y = 0.0;
        let mut area = 0.0;
        for &p in points {
            let v = sub3(p, o);
            let px = dot3(v, x);
            let py = dot3(v, y);
            area += last_x * py - px * last_y;
            last_x = px;
            last_y = py;
        }
        let surface = self.surface(Surface::Plane {
            frame: Frame { o, x, y, z },
        });
        let n = points.len();
        let mut edges = Vec::with_capacity(n);
        for i in 0..n {
            let next = (i + 1) % n;
            let a = points[if area > 0.0 { i } else { n - 1 - i }];
            let b = points[if area > 0.0 { next } else { n - 1 - next }];
            edges.push(self.line(a, b));
        }
        let lp = self.add_loop(surface, &edges, true)?;
        Ok(self.face(surface, vec![lp], false, label, ""))
    }

    pub fn shell(&mut self, faces: Vec<usize>) {
        self.shells.push(Shell { faces });
    }

    /// Freeze into a [`BrepShape`] and validate; the first validation issue becomes the error.
    pub fn finish(self) -> Result<BrepShape, BevelError> {
        let shape = BrepShape {
            tol: self.tol,
            max_tol: self.max_tol,
            vertices: self.vertices,
            curves: self.curves,
            surfaces: self.surfaces,
            edges: self.edges,
            coedges: self.coedges,
            loops: self.loops,
            faces: self.faces,
            shells: self.shells,
        };
        let report = validate(&shape);
        if let Some(first) = report.issues.first() {
            return Err(first.to_error());
        }
        Ok(shape)
    }
}

/// Carries one input solid's surfaces, curves, and edges into an output [`ShapeAssembler`],
/// once each (matching `src/brep/copier.ts`).
///
/// Methods take `&mut ShapeAssembler` explicitly so two or more `Copier` instances (e.g., both
/// operands of a Boolean operation) can emit into the same output assembler simultaneously.
#[derive(Debug, Clone)]
pub struct Copier<'a> {
    surfaces: BTreeMap<usize, usize>,
    curves: BTreeMap<usize, usize>,
    edges: BTreeMap<usize, usize>,
    src: &'a BrepShape,
}

impl<'a> Copier<'a> {
    pub fn new(src: &'a BrepShape) -> Self {
        Self {
            surfaces: BTreeMap::new(),
            curves: BTreeMap::new(),
            edges: BTreeMap::new(),
            src,
        }
    }

    pub fn surface(&mut self, asm: &mut ShapeAssembler, s: usize) -> usize {
        if let Some(&known) = self.surfaces.get(&s) {
            return known;
        }
        let id = asm.surface(self.src.surfaces[s].clone());
        self.surfaces.insert(s, id);
        id
    }

    /// Makes this solid's edge `src` reuse an already copied output edge, for coincident bore circles.
    pub fn alias(&mut self, src: usize, out: usize) {
        self.edges.insert(src, out);
    }

    pub fn edge(&mut self, asm: &mut ShapeAssembler, e: usize) -> usize {
        if let Some(&known) = self.edges.get(&e) {
            return known;
        }
        let ed = self.src.edges[e];
        let id = if ed.curve < 0 {
            let p = self.src.vertices.get(ed.v0).map_or([0.0, 0.0, 0.0], |v| v.p);
            let v = asm.vertex(p);
            asm.degenerate_edge(v)
        } else {
            let c_idx = ed.curve as usize;
            let cid = match self.curves.get(&c_idx) {
                Some(&id) => id,
                None => {
                    let id = asm.curve(self.src.curves[c_idx].clone());
                    self.curves.insert(c_idx, id);
                    id
                }
            };
            asm.edge(cid, ed.t0, ed.t1)
        };
        self.edges.insert(e, id);
        id
    }

    pub fn loop_edges(
        &mut self,
        asm: &mut ShapeAssembler,
        loop_idx: usize,
        preserve_trims: bool,
    ) -> Vec<LoopEdge> {
        let Some(lp) = self.src.loops.get(loop_idx) else {
            return Vec::new();
        };
        lp.coedges
            .iter()
            .map(|&c| {
                let co = &self.src.coedges[c];
                let edge = self.edge(asm, co.edge);
                if preserve_trims {
                    LoopEdge::with_pcurve(edge, co.pcurve.clone())
                } else {
                    LoopEdge::new(edge)
                }
            })
            .collect()
    }

    /// Carry an entire unchanged boundary and its face provenance through a Boolean operation.
    pub fn face(
        &mut self,
        asm: &mut ShapeAssembler,
        input: &Face,
        reversed: bool,
        preserve_trims: bool,
    ) -> Result<usize, BevelError> {
        let surface = self.surface(asm, input.surface);
        let mut loops = Vec::with_capacity(input.loops.len());
        for &l in &input.loops {
            let edges = self.loop_edges(asm, l, preserve_trims);
            let outer = self.src.loops.get(l).is_none_or(|lp| lp.outer);
            let loop_id = asm.add_loop(surface, &edges, outer)?;
            loops.push(loop_id);
        }
        Ok(asm.face(
            surface,
            loops,
            reversed,
            input.label.clone(),
            input.role.clone(),
        ))
    }

    /// Mean of the directed boundary start points, preserving the loop and coedge order.
    pub fn boundary_center(&self, face: &Face) -> Option<P3> {
        let mut x = 0.0;
        let mut y = 0.0;
        let mut z = 0.0;
        let mut count: usize = 0;
        for &l in &face.loops {
            let Some(lp) = self.src.loops.get(l) else {
                continue;
            };
            for &ci in &lp.coedges {
                let co = &self.src.coedges[ci];
                let edge = self.src.edges.get(co.edge);
                let vi = edge.map_or(0, |e| if co.reversed { e.v1 } else { e.v0 });
                if let Some(v) = self.src.vertices.get(vi) {
                    x += v.p[0];
                    y += v.p[1];
                    z += v.p[2];
                }
                count += 1;
            }
        }
        if count == 0 {
            None
        } else {
            let n = count as f64;
            Some([x / n, y / n, z / n])
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::brep::build::{build_box, build_cylinder, build_sphere, BoxOptions, CylinderOptions, SphereOptions};
    use crate::brep::measure::measure;
    use crate::brep::ops::count_ops;

    #[test]
    fn vertex_welding_dedups_within_tol_and_breaks_ties_deterministically() {
        let mut asm = ShapeAssembler::create(1.0, ToleranceOptions::default()).unwrap();
        let (ids, counts) = count_ops(|| {
            let v0 = asm.vertex([0.0, 0.0, 0.0]);
            let v1 = asm.vertex([0.0, 0.0, 0.0]); // exact hit
            let v2 = asm.vertex([5e-7, 0.0, 0.0]); // within tol = 1e-6
            let v3 = asm.vertex([1.0, 0.0, 0.0]); // distinct cell
            (v0, v1, v2, v3)
        });
        assert_eq!(ids, (0, 0, 0, 1));
        assert_eq!(counts.vertex_calls, 4);
        assert!(counts.vertex_probes >= 2);
    }

    #[test]
    fn planar_face_builds_valid_tetrahedron() {
        let mut asm = ShapeAssembler::create(2.0, ToleranceOptions::default()).unwrap();
        let a = [0.0, 0.0, 0.0];
        let b = [1.0, 0.0, 0.0];
        let c = [0.0, 1.0, 0.0];
        let d = [0.0, 0.0, 1.0];
        // Intentionally pass mixed windings — planar_face orients each loop against its normal.
        let f0 = asm.planar_face(&[a, b, c], [0.0, 0.0, -1.0], "bot").unwrap();
        let f1 = asm.planar_face(&[a, d, b], [0.0, -1.0, 0.0], "front").unwrap();
        let f2 = asm.planar_face(&[a, c, d], [-1.0, 0.0, 0.0], "left").unwrap();
        let f3 = asm.planar_face(&[b, c, d], [1.0, 1.0, 1.0], "hyp").unwrap();
        asm.shell(vec![f0, f1, f2, f3]);
        let shape = asm.finish().unwrap();
        assert!(validate(&shape).ok);
        let m = measure(&shape).unwrap();
        assert!((m.volume - 1.0 / 6.0).abs() < 1e-12);
    }

    #[test]
    fn copier_clones_box_cylinder_and_sphere_preserving_geometry_and_dedup() {
        // Box copy
        let src_box = build_box(&BoxOptions {
            size: [2.0, 3.0, 4.0],
            label: Some("crate".into()),
            role: Some("body".into()),
            ..Default::default()
        })
        .unwrap();
        let mut asm = ShapeAssembler::create(6.0, ToleranceOptions::default()).unwrap();
        let mut copier = Copier::new(&src_box);
        let mut faces = Vec::new();
        for f in &src_box.faces {
            faces.push(copier.face(&mut asm, f, f.reversed, false).unwrap());
        }
        asm.shell(faces);
        let copied_box = asm.finish().unwrap();
        assert!(validate(&copied_box).ok);
        assert_eq!(copied_box.vertices.len(), src_box.vertices.len());
        assert_eq!(copied_box.edges.len(), src_box.edges.len());
        assert_eq!(copied_box.faces.len(), src_box.faces.len());
        assert_eq!(copied_box.faces[0].label, "crate.px");
        assert_eq!(copied_box.faces[0].role, "body");
        let m0 = measure(&src_box).unwrap();
        let m1 = measure(&copied_box).unwrap();
        assert!((m0.area - m1.area).abs() < 1e-12);
        assert!((m0.volume - m1.volume).abs() < 1e-12);

        // Boundary center of +x face of centered [2, 3, 4] box is [1, 0, 0].
        let center = copier.boundary_center(&src_box.faces[0]).unwrap();
        assert!((center[0] - 1.0).abs() < 1e-12);
        assert!(center[1].abs() < 1e-12);
        assert!(center[2].abs() < 1e-12);

        // Cylinder copy (periodic seam + caps)
        let src_cyl = build_cylinder(&CylinderOptions {
            radius: 1.5,
            height: 3.0,
            ..Default::default()
        })
        .unwrap();
        let mut asm_cyl = ShapeAssembler::create(5.0, ToleranceOptions::default()).unwrap();
        let mut c_cyl = Copier::new(&src_cyl);
        let mut cyl_faces = Vec::new();
        for f in &src_cyl.faces {
            cyl_faces.push(c_cyl.face(&mut asm_cyl, f, f.reversed, false).unwrap());
        }
        asm_cyl.shell(cyl_faces);
        let copied_cyl = asm_cyl.finish().unwrap();
        assert!(validate(&copied_cyl).ok);
        assert!((measure(&copied_cyl).unwrap().volume - measure(&src_cyl).unwrap().volume).abs() < 1e-10);

        // Aliasing test + degenerate edge copy (sphere)
        let src_sp = build_sphere(&SphereOptions {
            radius: 2.0,
            ..Default::default()
        })
        .unwrap();
        let mut asm_sp = ShapeAssembler::create(4.0, ToleranceOptions::default()).unwrap();
        let mut c_sp = Copier::new(&src_sp);
        let e0 = c_sp.edge(&mut asm_sp, 0);
        let e0_again = c_sp.edge(&mut asm_sp, 0);
        assert_eq!(e0, e0_again);
        let degen = c_sp.edge(&mut asm_sp, 1);
        c_sp.alias(2, degen);
        assert_eq!(c_sp.edge(&mut asm_sp, 2), degen);
    }

    #[test]
    fn copier_supports_two_independent_copiers_into_one_assembler() {
        let a = build_box(&BoxOptions {
            size: [1.0, 1.0, 1.0],
            label: Some("a".into()),
            ..Default::default()
        })
        .unwrap();
        let b = build_box(&BoxOptions {
            size: [1.0, 1.0, 1.0],
            frame: Some(Frame {
                o: [5.0, 0.0, 0.0],
                x: [1.0, 0.0, 0.0],
                y: [0.0, 1.0, 0.0],
                z: [0.0, 0.0, 1.0],
            }),
            label: Some("b".into()),
            ..Default::default()
        })
        .unwrap();

        let mut asm = ShapeAssembler::create(8.0, ToleranceOptions::default()).unwrap();
        let mut ca = Copier::new(&a);
        let mut cb = Copier::new(&b);
        let fa: Vec<usize> = a
            .faces
            .iter()
            .map(|f| ca.face(&mut asm, f, f.reversed, false).unwrap())
            .collect();
        let fb: Vec<usize> = b
            .faces
            .iter()
            .map(|f| cb.face(&mut asm, f, f.reversed, false).unwrap())
            .collect();
        asm.shell(fa);
        asm.shell(fb);
        let combined = asm.finish().unwrap();
        assert!(validate(&combined).ok);
        assert_eq!(combined.shells.len(), 2);
        assert!((measure(&combined).unwrap().volume - 2.0).abs() < 1e-12);
    }

    #[test]
    fn loop_rejects_empty_and_open_loops_with_structured_errors() {
        let mut asm = ShapeAssembler::create(1.0, ToleranceOptions::default()).unwrap();
        let s = asm.surface(Surface::Plane {
            frame: Frame {
                o: [0.0, 0.0, 0.0],
                x: [1.0, 0.0, 0.0],
                y: [0.0, 1.0, 0.0],
                z: [0.0, 0.0, 1.0],
            },
        });
        let err_empty = asm.add_loop(s, &[], true).unwrap_err();
        assert_eq!(err_empty.code, "model-invalid-argument");
        assert!(err_empty.detail_json.contains("\"brep\":\"brep-bad-argument\""));

        let e0 = asm.line([0.0, 0.0, 0.0], [1.0, 0.0, 0.0]);
        let e1 = asm.line([1.0, 0.0, 0.0], [1.0, 1.0, 0.0]);
        let err_open = asm.add_loop(s, &[e0, e1], true).unwrap_err();
        assert_eq!(err_open.code, "model-precondition");
        assert!(err_open.detail_json.contains("\"brep\":\"brep-loop-open\""));
    }
}
