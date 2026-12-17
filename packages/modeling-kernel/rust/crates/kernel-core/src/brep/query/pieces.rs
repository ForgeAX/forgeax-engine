//! Bounded geometric pieces (probe points, analytic & NURBS face patches, edge arcs)
//! with control-hull OBBs, stationarity cones, subdivision, and Newton polishing,
//! matching `@forgeax/engine-modeling`'s `src/brep/query/pieces.ts`.
//!
//! Uses a concrete [`PieceKind`] enum with zero boxed closures.

use std::sync::Arc;

use crate::brep::curves::curve_point;
use crate::brep::query::obb::{obb_of_points, ortho_frame, Obb};
use crate::brep::query::trim_index::TrimIndex;
use crate::brep::surfaces::{surface_inverse, surface_normal, surface_point};
use crate::brep::types::{BrepShape, Curve, Surface};
use crate::brep::vec::{dist3, dot3, len3, sub3, HALF_PI, P2, P3};
use crate::dmath::{cos, sin};
use crate::nurbs::algebra::{split_curve, surface_split};
use crate::nurbs::basis::{domain as curve_domain, surface_domain as nurbs_domain};
use crate::nurbs::eval::{curve_derivatives, surface_derivatives};
use crate::nurbs::types::{NurbsCurve, NurbsSurface, SurfaceDirection};

pub const MAX_DEPTH: usize = 64;
pub const ARC_PER_CHORD: f64 = 1.1107;

/// Sentinel vertex id for an unowned probe point (matching TS `{ kind: 'vertex', id: -1, point }`).
pub const PROBE_VERTEX_ID: i32 = -1;

/// Where a query result touches a [`BrepShape`]: a face at `(u, v)`, an edge at parameter `t`,
/// or a vertex (with `id == -1` for an unowned probe point).
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Foot {
    Face {
        id: usize,
        u: f64,
        v: f64,
        point: P3,
    },
    Edge {
        id: usize,
        t: f64,
        point: P3,
    },
    Vertex {
        id: i32,
        point: P3,
    },
}

impl Foot {
    #[inline]
    pub const fn point(&self) -> P3 {
        match *self {
            Self::Face { point, .. } | Self::Edge { point, .. } | Self::Vertex { point, .. } => {
                point
            }
        }
    }

    #[inline]
    pub const fn vertex_index(&self) -> Option<usize> {
        match *self {
            Self::Vertex { id, .. } if id >= 0 => Some(id as usize),
            _ => None,
        }
    }
}

/// Whether stationarity constrains the connecting vector to be parallel to a face normal
/// or perpendicular to an edge tangent.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StationarityKind {
    Normal,
    Tangent,
}

/// What a stationary (locally closest) configuration requires of the connecting direction `w`:
/// on a face `w` is parallel to the normal, on an edge `w` is perpendicular to the tangent. `spread`
/// bounds how far `dir` turns anywhere in the piece; `None` means the piece is never excluded.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Stationarity {
    pub kind: StationarityKind,
    pub dir: P3,
    pub spread: f64,
}

/// Concrete geometric payload for [`Piece`], avoiding boxed closures.
#[derive(Debug, Clone)]
pub enum PieceKind {
    Point {
        owner: Option<Foot>,
    },
    AnalyticFace {
        face_id: usize,
        surface: Arc<Surface>,
        trim: Arc<TrimIndex>,
        rect: [f64; 4],
        lu: f64,
        lv: f64,
        uc: f64,
        vc: f64,
    },
    NurbsFace {
        face_id: usize,
        /// `Surface::Nurbs` wrapping the whole surface so `surface_point`/`surface_normal` count ops.
        whole: Arc<Surface>,
        part: Box<NurbsSurface>,
        trim: Arc<TrimIndex>,
        rect: [f64; 4],
        lu: f64,
        lv: f64,
        uc: f64,
        vc: f64,
    },
    CurveArc {
        edge_id: usize,
        curve: Arc<Curve>,
        part: Option<Box<NurbsCurve>>,
        t0: f64,
        t1: f64,
        tm: f64,
    },
}

/// One bounded part of a face, an edge, or a probe point. `bound` holds every point of the part
/// (a control-hull box, so it tightens quadratically under [`Piece::split`]); `point` is an actual
/// point of the part and is a usable upper bound only when `valid` (inside the face's trim).
#[derive(Debug, Clone)]
pub struct Piece {
    pub bound: Obb,
    pub depth: usize,
    pub point: P3,
    pub valid: bool,
    /// Radius of a ball around `point` that holds the whole piece.
    pub radius: f64,
    pub stationarity: Option<Stationarity>,
    pub kind: PieceKind,
}

impl Piece {
    /// Subdivide this piece into child pieces, or `None` when unsplittable or at [`MAX_DEPTH`].
    pub fn split(&self) -> Option<Vec<Piece>> {
        match &self.kind {
            PieceKind::Point { .. } => None,
            PieceKind::AnalyticFace {
                face_id,
                surface,
                trim,
                rect,
                lu,
                lv,
                uc,
                vc,
            } => {
                if self.depth >= MAX_DEPTH {
                    return None;
                }
                let [u0, u1, v0, v1] = *rect;
                let kids: [[f64; 4]; 2] = if *lu >= *lv {
                    [[u0, *uc, v0, v1], [*uc, u1, v0, v1]]
                } else {
                    [[u0, u1, v0, *vc], [u0, u1, *vc, v1]]
                };
                let mut out = Vec::with_capacity(2);
                for r in kids {
                    if trim.may_touch([r[0], r[2]], [r[1], r[3]]) {
                        out.push(analytic_face(
                            *face_id,
                            Arc::clone(surface),
                            Arc::clone(trim),
                            r,
                            self.depth + 1,
                        ));
                    }
                }
                Some(out)
            }
            PieceKind::NurbsFace {
                face_id,
                whole,
                part,
                trim,
                rect,
                lu,
                lv,
                uc,
                vc,
            } => {
                if self.depth >= MAX_DEPTH {
                    return None;
                }
                let [u0, u1, v0, v1] = *rect;
                let (dir, mid, rects) = if *lu >= *lv {
                    (
                        SurfaceDirection::U,
                        *uc,
                        [[u0, *uc, v0, v1], [*uc, u1, v0, v1]],
                    )
                } else {
                    (
                        SurfaceDirection::V,
                        *vc,
                        [[u0, u1, v0, *vc], [u0, u1, *vc, v1]],
                    )
                };
                let (left, right) = surface_split(part, dir, mid).ok()?;
                let parts = [left, right];
                let mut out = Vec::with_capacity(2);
                for (r, sub) in rects.into_iter().zip(parts.into_iter()) {
                    if trim.may_touch([r[0], r[2]], [r[1], r[3]]) {
                        out.push(nurbs_face(
                            *face_id,
                            Arc::clone(whole),
                            sub,
                            Arc::clone(trim),
                            r,
                            self.depth + 1,
                        ));
                    }
                }
                Some(out)
            }
            PieceKind::CurveArc {
                edge_id,
                curve,
                part,
                t0,
                t1,
                tm,
            } => {
                if self.depth >= MAX_DEPTH {
                    return None;
                }
                match part {
                    None => Some(vec![
                        curve_arc(*edge_id, Arc::clone(curve), None, *t0, *tm, self.depth + 1),
                        curve_arc(*edge_id, Arc::clone(curve), None, *tm, *t1, self.depth + 1),
                    ]),
                    Some(nc) => {
                        let (left, right) = split_curve(nc, *tm).ok()?;
                        Some(vec![
                            curve_arc(
                                *edge_id,
                                Arc::clone(curve),
                                Some(left),
                                *t0,
                                *tm,
                                self.depth + 1,
                            ),
                            curve_arc(
                                *edge_id,
                                Arc::clone(curve),
                                Some(right),
                                *tm,
                                *t1,
                                self.depth + 1,
                            ),
                        ])
                    }
                }
            }
        }
    }

    /// Representative foot for this piece.
    pub fn foot(&self) -> Foot {
        match &self.kind {
            PieceKind::Point { owner } => owner.unwrap_or(Foot::Vertex {
                id: PROBE_VERTEX_ID,
                point: self.point,
            }),
            PieceKind::AnalyticFace {
                face_id, uc, vc, ..
            }
            | PieceKind::NurbsFace {
                face_id, uc, vc, ..
            } => Foot::Face {
                id: *face_id,
                u: *uc,
                v: *vc,
                point: self.point,
            },
            PieceKind::CurveArc { edge_id, tm, .. } => Foot::Edge {
                id: *edge_id,
                t: *tm,
                point: self.point,
            },
        }
    }

    /// Nearest point of this part to `p` by closed-form inverse or Newton from the centre;
    /// `None` when unsplittable/point or outside the trim.
    pub fn polish(&self, p: P3) -> Option<(P3, Foot)> {
        match &self.kind {
            PieceKind::Point { .. } => None,
            PieceKind::AnalyticFace {
                face_id,
                surface,
                trim,
                ..
            } => {
                let q = surface_inverse(surface, p);
                if !trim.contains(q.u, q.v) {
                    return None;
                }
                let foot_pt = surface_point(surface, q.u, q.v);
                Some((
                    foot_pt,
                    Foot::Face {
                        id: *face_id,
                        u: q.u,
                        v: q.v,
                        point: foot_pt,
                    },
                ))
            }
            PieceKind::NurbsFace {
                face_id,
                whole,
                trim,
                rect,
                uc,
                vc,
                ..
            } => {
                let Surface::Nurbs(ns) = whole.as_ref() else {
                    return None;
                };
                let (u, v) = newton_surface(whole, ns, p, *rect, *uc, *vc);
                if !trim.contains(u, v) {
                    return None;
                }
                let foot_pt = surface_point(whole, u, v);
                Some((
                    foot_pt,
                    Foot::Face {
                        id: *face_id,
                        u,
                        v,
                        point: foot_pt,
                    },
                ))
            }
            PieceKind::CurveArc {
                edge_id,
                curve,
                t0,
                t1,
                tm,
                ..
            } => {
                let t = newton_curve(curve, p, *t0, *t1, *tm);
                let foot_pt = curve_point(curve, t);
                Some((
                    foot_pt,
                    Foot::Edge {
                        id: *edge_id,
                        t,
                        point: foot_pt,
                    },
                ))
            }
        }
    }
}

// ---- control-net helpers --------------------------------------------------------------------

fn hull_bound(net: &[Vec<P3>]) -> Obb {
    let rows = net.len();
    let cols = net[0].len();
    let first = net[0][0];
    let mut a: P3 = [0.0, 0.0, 0.0];
    let mut b: P3 = [0.0, 0.0, 0.0];
    for j in 0..cols {
        let d = sub3(net[rows - 1][j], net[0][j]);
        if len3(d) > len3(a) {
            a = d;
        }
    }
    for row in net {
        let d = sub3(row[cols - 1], row[0]);
        if len3(d) > len3(b) {
            b = d;
        }
    }
    obb_of_points(ortho_frame(a, b), first, net.iter().flatten().copied())
}

/// Distance from `p` to the farthest corner of the box: a ball around `p` that holds the box.
#[inline]
fn bound_radius(b: &Obb, p: P3) -> f64 {
    let d = len3(sub3(p, b.c));
    d + len3(b.r)
}

/// Control points of the unit-circle quadratic rational arc from `a` to `b` (`b - a < pi`).
fn arc3(a: f64, b: f64) -> [P2; 3] {
    let k = 1.0 / cos((b - a) * 0.5);
    let m = (a + b) * 0.5;
    [
        [cos(a), sin(a)],
        [k * cos(m), k * sin(m)],
        [cos(b), sin(b)],
    ]
}

/// `[lo, hi]` cut into equal chunks of at most `span`.
fn chunks(lo: f64, hi: f64, span: f64) -> Vec<[f64; 2]> {
    let n = (((hi - lo) / span - 1e-12).ceil() as isize).max(1) as usize;
    let mut out = Vec::with_capacity(n);
    for i in 0..n {
        out.push([
            lo + ((hi - lo) * (i as f64)) / (n as f64),
            lo + ((hi - lo) * ((i + 1) as f64)) / (n as f64),
        ]);
    }
    out
}

// ---- probe point ----------------------------------------------------------------------------

/// Build a zero-extent point piece (optionally attributed to a vertex/foot owner).
pub fn point_piece(point: P3, owner: Option<Foot>) -> Piece {
    Piece {
        bound: Obb {
            c: point,
            e: [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]],
            r: [0.0, 0.0, 0.0],
        },
        depth: 0,
        point,
        valid: true,
        radius: 0.0,
        stationarity: None,
        kind: PieceKind::Point { owner },
    }
}

// ---- analytic and NURBS faces ---------------------------------------------------------------

fn face_net(s: &Surface, rect: [f64; 4]) -> Vec<Vec<P3>> {
    let [u0, u1, v0, v1] = rect;
    let f = s.frame().expect("analytic surface has frame");
    let at = |a: P2, rho: f64, z: f64| -> P3 {
        [
            f.o[0] + rho * (a[0] * f.x[0] + a[1] * f.y[0]) + z * f.z[0],
            f.o[1] + rho * (a[0] * f.x[1] + a[1] * f.y[1]) + z * f.z[1],
            f.o[2] + rho * (a[0] * f.x[2] + a[1] * f.y[2]) + z * f.z[2],
        ]
    };
    match s {
        Surface::Plane { .. } => [u0, u1]
            .iter()
            .map(|&u| {
                [v0, v1]
                    .iter()
                    .map(|&v| {
                        [
                            f.o[0] + u * f.x[0] + v * f.y[0],
                            f.o[1] + u * f.x[1] + v * f.y[1],
                            f.o[2] + u * f.x[2] + v * f.y[2],
                        ]
                    })
                    .collect()
            })
            .collect(),
        Surface::Cylinder { radius, .. } => {
            let a_pts = arc3(u0, u1);
            a_pts
                .iter()
                .map(|&a| [v0, v1].iter().map(|&v| at(a, *radius, v)).collect())
                .collect()
        }
        Surface::Cone {
            radius, half_angle, ..
        } => {
            let a_pts = arc3(u0, u1);
            let sa = sin(*half_angle);
            let ca = cos(*half_angle);
            a_pts
                .iter()
                .map(|&a| {
                    [v0, v1]
                        .iter()
                        .map(|&v| at(a, *radius + v * sa, v * ca))
                        .collect()
                })
                .collect()
        }
        Surface::Sphere { radius, .. } => {
            let a_pts = arc3(u0, u1);
            let b_pts = arc3(v0, v1);
            a_pts
                .iter()
                .map(|&a| {
                    b_pts
                        .iter()
                        .map(|&b| at(a, *radius * b[0], *radius * b[1]))
                        .collect()
                })
                .collect()
        }
        Surface::Torus { major, minor, .. } => {
            let a_pts = arc3(u0, u1);
            let b_pts = arc3(v0, v1);
            a_pts
                .iter()
                .map(|&a| {
                    b_pts
                        .iter()
                        .map(|&b| at(a, *major + *minor * b[0], *minor * b[1]))
                        .collect()
                })
                .collect()
        }
        Surface::Nurbs(_) => unreachable!("face_net called on NURBS surface"),
    }
}

/// Control-polygon lengths along each parameter direction choose the next split.
fn net_spans(net: &[Vec<P3>]) -> (f64, f64) {
    let rows = net.len();
    let cols = net[0].len();
    let mut lu = 0.0;
    let mut lv = 0.0;
    for i in 0..(rows - 1) {
        let mut span = 0.0_f64;
        for j in 0..cols {
            let d = dist3(net[i][j], net[i + 1][j]);
            if d > span {
                span = d;
            }
        }
        lu += span;
    }
    for j in 0..(cols - 1) {
        let mut span = 0.0_f64;
        for row in net {
            let d = dist3(row[j], row[j + 1]);
            if d > span {
                span = d;
            }
        }
        lv += span;
    }
    (lu, lv)
}

/// Largest principal curvature over the rect, or `f64::INFINITY` near a cone apex.
fn max_curvature(s: &Surface, rect: [f64; 4]) -> f64 {
    let [_, _, v0, v1] = rect;
    match s {
        Surface::Plane { .. } => 0.0,
        Surface::Cylinder { radius, .. } | Surface::Sphere { radius, .. } => 1.0 / *radius,
        Surface::Torus { major, minor, .. } => (1.0 / *minor).max(1.0 / (*major - *minor)),
        Surface::Cone {
            radius, half_angle, ..
        } => {
            let sa = sin(*half_angle);
            let r0 = *radius + v0 * sa;
            let r1 = *radius + v1 * sa;
            let rho = r0.abs().min(r1.abs());
            let crossing = r0 * r1 <= 0.0;
            if crossing || rho == 0.0 {
                f64::INFINITY
            } else {
                cos(*half_angle) / rho
            }
        }
        Surface::Nurbs(_) => f64::INFINITY,
    }
}

fn analytic_face(
    face_id: usize,
    surface: Arc<Surface>,
    trim: Arc<TrimIndex>,
    rect: [f64; 4],
    depth: usize,
) -> Piece {
    let net = face_net(&surface, rect);
    let (lu, lv) = net_spans(&net);
    let uc = (rect[0] + rect[1]) * 0.5;
    let vc = (rect[2] + rect[3]) * 0.5;
    let point = surface_point(&surface, uc, vc);
    let bound = hull_bound(&net);
    let radius = bound_radius(&bound, point);
    let valid = trim.contains(uc, vc);
    let dir = surface_normal(&surface, uc, vc);
    let spread = max_curvature(&surface, rect) * ARC_PER_CHORD * (lu + lv);
    Piece {
        bound,
        depth,
        point,
        valid,
        radius,
        stationarity: Some(Stationarity {
            kind: StationarityKind::Normal,
            dir,
            spread,
        }),
        kind: PieceKind::AnalyticFace {
            face_id,
            surface,
            trim,
            rect,
            lu,
            lv,
            uc,
            vc,
        },
    }
}

fn nurbs_net(s: &NurbsSurface) -> Vec<Vec<P3>> {
    let mut rows = Vec::with_capacity(s.nu);
    for i in 0..s.nu {
        let mut row = Vec::with_capacity(s.nv);
        for j in 0..s.nv {
            row.push(s.point_at(i, j));
        }
        rows.push(row);
    }
    rows
}

/// Newton on the squared distance to `p` over one parameter rectangle; returns the best `(u, v)` seen.
fn newton_surface(
    whole_surface: &Surface,
    s: &NurbsSurface,
    p: P3,
    rect: [f64; 4],
    mut u: f64,
    mut v: f64,
) -> (f64, f64) {
    let dist2 = |a: f64, b: f64| -> f64 {
        let q = surface_point(whole_surface, a, b);
        let d = sub3(q, p);
        dot3(d, d)
    };
    let mut cur = dist2(u, v);
    for _ in 0..40 {
        let d = surface_derivatives(s, u, v, 2);
        let s_pt = d[0][0];
        let su = d[1][0];
        let sv = d[0][1];
        let r = sub3(s_pt, p);
        let f = dot3(su, r);
        let g = dot3(sv, r);
        let a = dot3(su, su) + dot3(d[2][0], r);
        let b = dot3(su, sv) + dot3(d[1][1], r);
        let c = dot3(sv, sv) + dot3(d[0][2], r);
        let det = a * c - b * b;
        let (mut du, mut dv) = if det.abs() > 0.0 && det > 0.0 && a > 0.0 {
            (-(c * f - b * g) / det, -(a * g - b * f) / det)
        } else {
            let su2 = dot3(su, su);
            let sv2 = dot3(sv, sv);
            (
                -f / if su2 != 0.0 && !su2.is_nan() { su2 } else { 1.0 },
                -g / if sv2 != 0.0 && !sv2.is_nan() { sv2 } else { 1.0 },
            )
        };
        let mut moved = false;
        for _ in 0..24 {
            let nu = (u + du).clamp(rect[0], rect[1]);
            let nv = (v + dv).clamp(rect[2], rect[3]);
            let nd = dist2(nu, nv);
            if nd <= cur {
                moved = nu != u || nv != v;
                u = nu;
                v = nv;
                cur = nd;
                break;
            }
            du *= 0.5;
            dv *= 0.5;
        }
        if !moved {
            break;
        }
    }
    (u, v)
}

fn nurbs_face(
    face_id: usize,
    whole: Arc<Surface>,
    part: NurbsSurface,
    trim: Arc<TrimIndex>,
    rect: [f64; 4],
    depth: usize,
) -> Piece {
    let net = nurbs_net(&part);
    let (lu, lv) = net_spans(&net);
    let uc = (rect[0] + rect[1]) * 0.5;
    let vc = (rect[2] + rect[3]) * 0.5;
    let point = surface_point(&whole, uc, vc);
    let bound = hull_bound(&net);
    let normal = surface_normal(&whole, uc, vc);
    let radius = bound_radius(&bound, point);
    let valid = trim.contains(uc, vc);
    Piece {
        bound,
        depth,
        point,
        valid,
        radius,
        stationarity: Some(Stationarity {
            kind: StationarityKind::Normal,
            dir: normal,
            spread: f64::INFINITY,
        }),
        kind: PieceKind::NurbsFace {
            face_id,
            whole,
            part: Box::new(part),
            trim,
            rect,
            lu,
            lv,
            uc,
            vc,
        },
    }
}

/// Root pieces covering one face. Analytic faces start as a grid of quarter-turn patches,
/// so every arc net stays a proper quadratic arc.
pub fn face_roots(shape: &BrepShape, f: usize, trim: Arc<TrimIndex>) -> Vec<Piece> {
    let s = &shape.surfaces[shape.faces[f].surface];
    if let Surface::Nurbs(ns) = s {
        let ((u0, u1), (v0, v1)) = nurbs_domain(ns);
        return if trim.may_touch([u0, v0], [u1, v1]) {
            let whole = Arc::new(s.clone());
            vec![nurbs_face(
                f,
                whole,
                ns.clone(),
                trim,
                [u0, u1, v0, v1],
                0,
            )]
        } else {
            Vec::new()
        };
    }
    let v_lo = if matches!(s, Surface::Sphere { .. }) {
        trim.lo[1].max(-HALF_PI)
    } else {
        trim.lo[1]
    };
    let v_hi = if matches!(s, Surface::Sphere { .. }) {
        trim.hi[1].min(HALF_PI)
    } else {
        trim.hi[1]
    };
    let us = if matches!(s, Surface::Plane { .. }) {
        vec![[trim.lo[0], trim.hi[0]]]
    } else {
        chunks(trim.lo[0], trim.hi[0], HALF_PI)
    };
    let vs = if matches!(s, Surface::Sphere { .. } | Surface::Torus { .. }) {
        chunks(v_lo, v_hi, HALF_PI)
    } else {
        vec![[v_lo, v_hi]]
    };
    let surf = Arc::new(s.clone());
    let mut out = Vec::new();
    for [a, b] in us {
        for &[c, d] in &vs {
            if trim.may_touch([a, c], [b, d]) {
                out.push(analytic_face(
                    f,
                    Arc::clone(&surf),
                    Arc::clone(&trim),
                    [a, b, c, d],
                    0,
                ));
            }
        }
    }
    out
}

// ---- edges ----------------------------------------------------------------------------------

fn curve_d(c: &Curve, t: f64) -> [P3; 3] {
    match c {
        Curve::Line { d, .. } => [curve_point(c, t), *d, [0.0, 0.0, 0.0]],
        Curve::Circle { frame: f, radius } => {
            let ct = cos(t);
            let st = sin(t);
            let mk = |x: f64, y: f64| -> P3 {
                [
                    *radius * (x * f.x[0] + y * f.y[0]),
                    *radius * (x * f.x[1] + y * f.y[1]),
                    *radius * (x * f.x[2] + y * f.y[2]),
                ]
            };
            [curve_point(c, t), mk(-st, ct), mk(-ct, -st)]
        }
        Curve::Ellipse { frame: f, a, b } => {
            let ct = cos(t);
            let st = sin(t);
            let mk = |x: f64, y: f64| -> P3 {
                [
                    *a * x * f.x[0] + *b * y * f.y[0],
                    *a * x * f.x[1] + *b * y * f.y[1],
                    *a * x * f.x[2] + *b * y * f.y[2],
                ]
            };
            [curve_point(c, t), mk(-st, ct), mk(-ct, -st)]
        }
        Curve::Nurbs(nc) => {
            let d = curve_derivatives(nc, t, 2);
            [d[0], d[1], d[2]]
        }
    }
}

#[inline]
fn dot3_sq(v: P3) -> f64 {
    dot3(v, v)
}

/// Newton on the squared distance from `p` to the curve over `[lo, hi]`, damped so it never gets worse.
fn newton_curve(c: &Curve, p: P3, lo: f64, hi: f64, mut t: f64) -> f64 {
    let mut cur = dot3_sq(sub3(curve_point(c, t), p));
    for _ in 0..60 {
        let [pt, d1, d2] = curve_d(c, t);
        let r = sub3(pt, p);
        let f = dot3(r, d1);
        let fp = dot3(d1, d1) + dot3(r, d2);
        let mut dt = if fp > 0.0 {
            -f / fp
        } else {
            let d12 = dot3(d1, d1);
            -f / if d12 != 0.0 && !d12.is_nan() { d12 } else { 1.0 }
        };
        let mut moved = false;
        for _ in 0..24 {
            let nt = (t + dt).clamp(lo, hi);
            let nd = dot3_sq(sub3(curve_point(c, nt), p));
            if nd <= cur {
                moved = nt != t;
                t = nt;
                cur = nd;
                break;
            }
            dt *= 0.5;
        }
        if !moved {
            break;
        }
    }
    t
}

fn arc_net(c: &Curve, t0: f64, t1: f64) -> Vec<P3> {
    match c {
        Curve::Line { .. } => vec![curve_point(c, t0), curve_point(c, t1)],
        Curve::Nurbs(_) => Vec::new(),
        Curve::Circle { frame: f, radius } => arc3(t0, t1)
            .iter()
            .map(|&a| {
                [
                    f.o[0] + *radius * (a[0] * f.x[0] + a[1] * f.y[0]),
                    f.o[1] + *radius * (a[0] * f.x[1] + a[1] * f.y[1]),
                    f.o[2] + *radius * (a[0] * f.x[2] + a[1] * f.y[2]),
                ]
            })
            .collect(),
        Curve::Ellipse { frame: f, a: ra, b: rb } => arc3(t0, t1)
            .iter()
            .map(|&a| {
                [
                    f.o[0] + *ra * a[0] * f.x[0] + *rb * a[1] * f.y[0],
                    f.o[1] + *ra * a[0] * f.x[1] + *rb * a[1] * f.y[1],
                    f.o[2] + *ra * a[0] * f.x[2] + *rb * a[1] * f.y[2],
                ]
            })
            .collect(),
    }
}

fn polyline_bound(points: &[P3]) -> Obb {
    let a = sub3(points[points.len() - 1], points[0]);
    obb_of_points(ortho_frame(a, [0.0, 0.0, 0.0]), points[0], points.iter().copied())
}

fn curve_curvature(c: &Curve) -> f64 {
    match c {
        Curve::Line { .. } => 0.0,
        Curve::Circle { radius, .. } => 1.0 / *radius,
        Curve::Ellipse { a, b, .. } => {
            let mn = a.min(*b);
            a.max(*b) / (mn * mn)
        }
        Curve::Nurbs(_) => f64::INFINITY,
    }
}

fn curve_arc(
    edge_id: usize,
    curve: Arc<Curve>,
    part: Option<NurbsCurve>,
    t0: f64,
    t1: f64,
    depth: usize,
) -> Piece {
    let tm = (t0 + t1) * 0.5;
    let point = curve_point(&curve, tm);
    let bound = match &part {
        Some(nc) => polyline_bound(&nc.points),
        None => {
            let pts = arc_net(&curve, t0, t1);
            polyline_bound(&pts)
        }
    };
    let chord = dist3(curve_point(&curve, t0), curve_point(&curve, t1));
    let analytic = !matches!(curve.as_ref(), Curve::Nurbs(_));
    let stationarity = if analytic {
        let tangent = curve_d(&curve, tm)[1];
        let tangent_length = len3(tangent);
        if tangent_length > 0.0 {
            Some(Stationarity {
                kind: StationarityKind::Tangent,
                dir: [
                    tangent[0] / tangent_length,
                    tangent[1] / tangent_length,
                    tangent[2] / tangent_length,
                ],
                spread: curve_curvature(&curve)
                    * ARC_PER_CHORD
                    * chord.max(2.0 * (bound.r[0] + bound.r[1] + bound.r[2])),
            })
        } else {
            None
        }
    } else {
        None
    };
    let radius = bound_radius(&bound, point);
    Piece {
        bound,
        depth,
        point,
        valid: true,
        radius,
        stationarity,
        kind: PieceKind::CurveArc {
            edge_id,
            curve,
            part: part.map(Box::new),
            t0,
            t1,
            tm,
        },
    }
}

fn nurbs_part(c: &NurbsCurve, t0: f64, t1: f64) -> Option<NurbsCurve> {
    let (d0, d1) = curve_domain(c);
    let mut part = c.clone();
    if t0 > d0 {
        let (_, after) = split_curve(&part, t0).ok()?;
        part = after;
    }
    if t1 < d1 {
        let (before, _) = split_curve(&part, t1).ok()?;
        part = before;
    }
    Some(part)
}

/// Arcs covering one edge; a degenerate edge is its vertex.
pub fn edge_roots(shape: &BrepShape, e: usize) -> Vec<Piece> {
    let edge = &shape.edges[e];
    if edge.curve < 0 {
        let p = shape.vertices[edge.v0].p;
        return vec![point_piece(
            p,
            Some(Foot::Vertex {
                id: edge.v0 as i32,
                point: p,
            }),
        )];
    }
    let c = &shape.curves[edge.curve as usize];
    let curve = Arc::new(c.clone());
    match c {
        Curve::Line { .. } => vec![curve_arc(e, curve, None, edge.t0, edge.t1, 0)],
        Curve::Nurbs(nc) => match nurbs_part(nc, edge.t0, edge.t1) {
            Some(part) => vec![curve_arc(e, curve, Some(part), edge.t0, edge.t1, 0)],
            None => Vec::new(),
        },
        Curve::Circle { .. } | Curve::Ellipse { .. } => chunks(edge.t0, edge.t1, HALF_PI)
            .into_iter()
            .map(|[a, b]| curve_arc(e, Arc::clone(&curve), None, a, b, 0))
            .collect(),
    }
}

/// Every vertex as a point piece: edge ends and cone apexes are stationary without any tangent condition.
pub fn vertex_roots(shape: &BrepShape) -> Vec<Piece> {
    shape
        .vertices
        .iter()
        .enumerate()
        .map(|(id, v)| {
            point_piece(
                v.p,
                Some(Foot::Vertex {
                    id: id as i32,
                    point: v.p,
                }),
            )
        })
        .collect()
}
