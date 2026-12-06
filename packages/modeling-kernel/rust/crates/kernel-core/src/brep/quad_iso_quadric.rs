//! Opt-in quad layout of a holed face on a developable quadric or a plane, matching
//! `@forgeax/engine-modeling`'s `src/brep/quad-iso-quadric.ts`.
//!
//! The cylinder is isometric to the plane (`(u, v) -> (r u, v)`) and the plane is its own chart,
//! so the face is laid out in the developed plane: an iso grid spanned by the outer rectangle's
//! own edge samples fills the far field. Each hole sits in a carved rectangular block whose
//! perimeter carries exactly as many grid points as the hole loop carries samples, so the annulus
//! is a structured O-grid strip: an orthogonal boundary row, then layers blended to the block
//! perimeter, with no matching and no triangles.
//!
//! A torus with holes uses the same layout in a chart whose `u` scale is the metric at the holes.
//! A sphere is laid out in a latitude-longitude chart with Mercator/Gudermannian conformal annulus
//! and pole rows collapsing to apex triangles. A cone uses a log-chart conformal annulus and its
//! apex as a single pole edge. A holed plane accepts either a rectangular outer loop or a full
//! circle (via [`disc_grid`] and [`smooth_disc`]).

use std::collections::{BTreeMap, BTreeSet};

use crate::brep::curves::pcurve_point;
use crate::brep::faces::{face_loops, grid_of};
use crate::brep::profile::signed_area_2d;
use crate::brep::quad_tri::{quad_lattice, PatchHost};
use crate::brep::quad_trimmed::{quadrangulate_trimmed, TrimmedQuadOptions};
use crate::brep::surfaces::{surface_domain, surface_point};
use crate::brep::tessellate_trimmed::TrimRing;
use crate::brep::types::{BrepShape, Curve, Frame, Surface, SurfaceKind};
use crate::brep::vec::{HALF_PI, P2, P3, PI, TWO_PI};
use crate::dmath::{atan, cos, exp, hypot2, log, sin, tan};

/// Step result carrying a stable kebab-case refusal reason string on failure.
pub type IsoStep<T> = Result<T, String>;

/// Trim-refinement limits forwarded when a holeless non-rectangular band falls back to row-front matching.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct IsoLimits {
    pub angle: f64,
    pub max_points: usize,
    pub max_triangles: usize,
}

/// What the caller lends: shared edge samples, mesh access and the trim limits used for planar faces.
pub trait IsoHost {
    fn shape(&self) -> &BrepShape;
    fn edge_samples(&mut self, edge: usize) -> IsoStep<Vec<i32>>;
    fn position(&self, id: i32) -> P3;
    /// Mesh vertex id of a B-Rep vertex (a pole).
    fn vertex(&mut self, v: usize) -> i32;
    fn add_vertex(&mut self, p: P3) -> i32;
    fn limits(&self) -> IsoLimits;
}

/// Output quads and optional pole/apex triangles of one iso-quadric face.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IsoFace {
    pub quads: Vec<[i32; 4]>,
    /// Pole (apex) triangles of a sphere or cone; empty for every other surface.
    pub triangles: Vec<[i32; 3]>,
    /// The first this many quads are the boundary rows.
    pub row_quads: usize,
}

/// A circular outer loop on a lattice. The loop's `n` samples pair one for one with `n` lattice
/// nodes of a closed path that hugs a circle `DISC_BAND` cells inside the loop; the lattice cells
/// inside the path fill the disc, and the strip between path and loop is a structured annulus.
#[derive(Debug, Clone, PartialEq)]
pub struct DiscGrid {
    pub xs: Vec<f64>,
    pub ys: Vec<f64>,
    /// Lattice index of path node `k`, the partner of loop sample `k`.
    pub path: Vec<[usize; 2]>,
    cross: Vec<Vec<usize>>,
}

impl DiscGrid {
    /// Whether the cell `[i, i + 1] x [j, j + 1]` lies inside the closed lattice path.
    pub fn inside(&self, i: isize, j: isize) -> bool {
        if i < 0 || j < 0 {
            return false;
        }
        let Some(row) = self.cross.get(j as usize) else {
            return false;
        };
        let iu = i as usize;
        let mut count = 0usize;
        for &c in row {
            if c <= iu {
                count += 1;
            }
        }
        count % 2 == 1
    }
}

const FLAT: Surface = Surface::Plane {
    frame: Frame {
        o: [0.0, 0.0, 0.0],
        x: [1.0, 0.0, 0.0],
        y: [0.0, 1.0, 0.0],
        z: [0.0, 0.0, 1.0],
    },
};

const AXIS_TOL: f64 = 1e-6;
const CIRCLE_TOL: f64 = 1e-6;
/// Cells of disc between a hole block and the staircase, so the shear of the outer strip never meets a hole strip.
const DISC_CLEARANCE: isize = 1;
const LIFT_GUARD: f64 = 1e-12;
const BLOCK_MARGIN: isize = 1;
/// The boundary row sits this fraction of the local sample spacing off the hole.
const ROW_DEPTH: f64 = 0.3;
/// Strip cells below this corner sine are refused.
const STRIP_MIN_SINE: f64 = 0.3;
const RELAX_WEIGHT: f64 = 0.5;
const MIN_LATITUDE_SCALE: f64 = 0.2;
const DISC_BAND: f64 = 2.5;
const REACH: f64 = 3.0;
const MIN_COUNT: usize = 16;
const SMOOTH_DEPTH: usize = 5;
const SMOOTH_PASSES: usize = 40;

#[inline]
fn js_round(x: f64) -> f64 {
    if x >= 0.0 {
        x.round()
    } else if x.fract() == -0.5 {
        x.ceil()
    } else {
        x.round()
    }
}

#[inline]
fn js_min(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else if a < b {
        a
    } else {
        b
    }
}

#[inline]
fn js_max(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else if a > b {
        a
    } else {
        b
    }
}

#[inline]
fn distance(a: P2, b: P2) -> f64 {
    hypot2(a[0] - b[0], a[1] - b[1])
}

struct Ring {
    ids: Vec<i32>,
    uv: Vec<P2>,
    /// Sample count of each coedge in loop order.
    sides: Vec<usize>,
}

/// Which parameter directions wrap; a plane wraps in neither, so its samples are never shifted by whole turns.
#[derive(Clone, Copy)]
struct Period {
    u: bool,
    v: bool,
}

trait LayoutSource {
    fn shape(&self) -> &BrepShape;
    fn sample_edge(&mut self, edge: usize) -> IsoStep<Vec<i32>>;
    fn pole_vertex(&mut self, v: usize) -> i32;
}

struct HostSource<'a, H: IsoHost + ?Sized> {
    host: &'a mut H,
}

impl<H: IsoHost + ?Sized> LayoutSource for HostSource<'_, H> {
    fn shape(&self) -> &BrepShape {
        self.host.shape()
    }

    fn sample_edge(&mut self, edge: usize) -> IsoStep<Vec<i32>> {
        self.host.edge_samples(edge)
    }

    fn pole_vertex(&mut self, v: usize) -> i32 {
        self.host.vertex(v)
    }
}

struct CountsSource<'a> {
    shape: &'a BrepShape,
    counts: &'a BTreeMap<usize, usize>,
}

impl LayoutSource for CountsSource<'_> {
    fn shape(&self) -> &BrepShape {
        self.shape
    }

    fn sample_edge(&mut self, edge: usize) -> IsoStep<Vec<i32>> {
        let count = self.counts.get(&edge).copied().unwrap_or(0);
        Ok(vec![0; count + 1])
    }

    fn pole_vertex(&mut self, _v: usize) -> i32 {
        0
    }
}

/// One loop as shared mesh ids with the `(u, v)` of each sample, `u` (and `v` when periodic) unwrapped along the loop.
fn loop_ring<S: LayoutSource>(
    src: &mut S,
    loop_coedges: &[usize],
    period: Period,
    pole_count: Option<usize>,
) -> IsoStep<Ring> {
    let mut ids: Vec<i32> = Vec::new();
    let mut uv: Vec<P2> = Vec::new();
    let mut sides: Vec<usize> = Vec::with_capacity(loop_coedges.len());
    let mut prev_u: Option<f64> = None;
    let mut prev_v: Option<f64> = None;

    for &c in loop_coedges {
        let (co_edge, co_reversed, co_pcurve, e_curve, e_t0, e_t1, e_v0) = {
            let shape = src.shape();
            let co = &shape.coedges[c];
            let e = &shape.edges[co.edge];
            (
                co.edge,
                co.reversed,
                co.pcurve.clone(),
                e.curve,
                e.t0,
                e.t1,
                e.v0,
            )
        };
        let ends: Vec<i32> = if e_curve < 0 {
            let Some(count) = pole_count else {
                return Err("iso-degenerate-edge".to_string());
            };
            let pv = src.pole_vertex(e_v0);
            vec![pv; count + 1]
        } else {
            src.sample_edge(co_edge)?
        };
        if ends.is_empty() {
            return Err("iso-degenerate-edge".to_string());
        }
        let n = ends.len() - 1;
        let mut points: Vec<P2> = Vec::with_capacity(n);
        let mut edge_ids: Vec<i32> = Vec::with_capacity(n);
        for k in 0..n {
            let i = if co_reversed { n - k } else { k };
            let t = e_t0 + ((e_t1 - e_t0) * (i as f64)) / (n as f64);
            points.push(pcurve_point(&co_pcurve, t));
            edge_ids.push(ends[i]);
        }
        if let Some(&first) = points.first() {
            let shift = match prev_u {
                Some(pu) if period.u => TWO_PI * js_round((pu - first[0]) / TWO_PI),
                _ => 0.0,
            };
            let lap = match prev_v {
                Some(pv) if period.v => TWO_PI * js_round((pv - first[1]) / TWO_PI),
                _ => 0.0,
            };
            for p in points {
                uv.push([p[0] + shift, p[1] + lap]);
            }
            ids.extend_from_slice(&edge_ids);
            sides.push(n);
            if let Some(&last) = uv.last() {
                prev_u = Some(last[0]);
                prev_v = Some(last[1]);
            }
        } else {
            sides.push(0);
        }
    }
    Ok(Ring { ids, uv, sides })
}

fn bounds(uv: &[P2]) -> (P2, P2) {
    let mut lo: P2 = [f64::INFINITY, f64::INFINITY];
    let mut hi: P2 = [f64::NEG_INFINITY, f64::NEG_INFINITY];
    for &p in uv {
        lo = [js_min(lo[0], p[0]), js_min(lo[1], p[1])];
        hi = [js_max(hi[0], p[0]), js_max(hi[1], p[1])];
    }
    (lo, hi)
}

/// A hole loop lies inside the outer loop's range after whole turns; none fitting means it straddles a seam.
fn hole_inside(outer: &Ring, hole: &Ring, period: Period) -> IsoStep<Ring> {
    let (box_lo, box_hi) = bounds(&outer.uv);
    let (mine_lo, mine_hi) = bounds(&hole.uv);
    let turns_u: &[f64] = if period.u { &[0.0, -1.0, 1.0] } else { &[0.0] };
    let turns_v: &[f64] = if period.v { &[0.0, -1.0, 1.0] } else { &[0.0] };
    for &turn_u in turns_u {
        for &turn_v in turns_v {
            let du = TWO_PI * turn_u;
            let dv = TWO_PI * turn_v;
            let in_v =
                !period.v || (mine_lo[1] + dv >= box_lo[1] && mine_hi[1] + dv <= box_hi[1]);
            if in_v && mine_lo[0] + du >= box_lo[0] && mine_hi[0] + du <= box_hi[0] {
                return Ok(Ring {
                    ids: hole.ids.clone(),
                    uv: hole.uv.iter().map(|&p| [p[0] + du, p[1] + dv]).collect(),
                    sides: hole.sides.clone(),
                });
            }
        }
    }
    Err("iso-hole-crosses-seam".to_string())
}

struct Grid {
    xs: Vec<f64>,
    ys: Vec<f64>,
    /// Mesh id of each boundary grid point, `ids[i][j]`; interior points are minted on demand.
    ids: Vec<Vec<Option<i32>>>,
    /// A circular outer loop: the cells inside its lattice path are the grid, the strip to the loop is a ring.
    disc: Option<DiscGrid>,
}

/// Reverses the loop direction but keeps its first sample, so the first corner stays the first corner.
fn oriented(ring: Ring, positive: bool) -> Ring {
    if (signed_area_2d(&ring.uv) > 0.0) == positive {
        return ring;
    }
    let n = ring.ids.len();
    let ids = (0..n).map(|k| ring.ids[(n - k) % n]).collect();
    let uv = (0..n).map(|k| ring.uv[(n - k) % n]).collect();
    let mut sides = ring.sides;
    sides.reverse();
    Ring { ids, uv, sides }
}

fn axis_index(axis: &[f64], value: f64) -> Option<usize> {
    axis.iter().position(|&a| (a - value).abs() <= AXIS_TOL)
}

/// The developed outer loop as a grid: its bottom and left samples are the axes, every loop sample must sit on both.
fn grid_of_ring(ring: &Ring) -> IsoStep<Grid> {
    let (lo, hi) = bounds(&ring.uv);
    let on = |a: f64, c: f64| -> bool { (a - c).abs() <= AXIS_TOL };
    let mut xs: Vec<f64> = ring
        .uv
        .iter()
        .filter(|p| on(p[1], lo[1]))
        .map(|p| p[0])
        .collect();
    xs.sort_by(f64::total_cmp);
    let mut ys: Vec<f64> = ring
        .uv
        .iter()
        .filter(|p| on(p[0], lo[0]))
        .map(|p| p[1])
        .collect();
    ys.sort_by(f64::total_cmp);
    if xs.len() < 2 || ys.len() < 2 {
        return Err("iso-outer-not-rectangle".to_string());
    }
    let nx = xs.len() - 1;
    let ny = ys.len() - 1;
    if ring.uv.len() != 2 * (nx + ny) {
        return Err("iso-outer-not-rectangle".to_string());
    }
    let mut ids = vec![vec![None; ys.len()]; xs.len()];
    for (k, &p) in ring.uv.iter().enumerate() {
        let i = axis_index(&xs, p[0]);
        let j = axis_index(&ys, p[1]);
        let edge = on(p[0], lo[0]) || on(p[0], hi[0]) || on(p[1], lo[1]) || on(p[1], hi[1]);
        let (Some(i), Some(j)) = (i, j) else {
            return Err("iso-outer-not-rectangle".to_string());
        };
        if !edge {
            return Err("iso-outer-not-rectangle".to_string());
        }
        ids[i][j] = Some(ring.ids[k]);
    }
    Ok(Grid {
        xs,
        ys,
        ids,
        disc: None,
    })
}

/// The grid of an outer loop: its own rectangle, or the lattice disc of a lone circle with holes to carry.
fn grid_of_outer(ring: &Ring, holed: bool) -> IsoStep<Grid> {
    let rect = grid_of_ring(ring);
    if rect.is_ok() || !holed || ring.sides.len() != 1 {
        return rect;
    }
    let n = ring.uv.len();
    if n == 0 {
        return rect;
    }
    let nf = n as f64;
    let mut cx = 0.0;
    let mut cy = 0.0;
    for &p in &ring.uv {
        cx += p[0] / nf;
        cy += p[1] / nf;
    }
    let radii: Vec<f64> = ring.uv.iter().map(|&p| distance(p, [cx, cy])).collect();
    let radius = radii.iter().copied().sum::<f64>() / nf;
    if radii.iter().any(|&r| (r - radius).abs() > CIRCLE_TOL * radius) {
        return rect;
    }
    let disc = disc_grid(&ring.uv, [cx, cy], radius)?;
    let xs = disc.xs.clone();
    let ys = disc.ys.clone();
    let ids = vec![vec![None; ys.len()]; xs.len()];
    Ok(Grid {
        xs,
        ys,
        ids,
        disc: Some(disc),
    })
}

/// Angle-preserving re-parameterisation of the chart plane for the hole annulus.
#[derive(Debug, Clone, Copy)]
enum ConformalMap {
    Identity,
    Cone {
        radius: f64,
        sin_half: f64,
        slope: f64,
        rho: f64,
        toward: f64,
    },
    Sphere {
        r: f64,
        mean: f64,
    },
    Torus {
        r: f64,
        m: f64,
        k: f64,
        scale: f64,
    },
}

/// The Mercator ordinate of a latitude and its inverse (the Gudermannian).
#[inline]
fn mercator(v: f64) -> f64 {
    log(tan(PI / 4.0 + v * 0.5))
}

#[inline]
fn gudermannian(t: f64) -> f64 {
    2.0 * atan(exp(t)) - HALF_PI
}

impl ConformalMap {
    #[inline]
    fn to(&self, p: P2) -> P2 {
        match *self {
            Self::Identity => p,
            Self::Cone {
                radius,
                sin_half,
                slope,
                rho,
                toward,
            } => [p[0], toward * rho * log((radius + p[1] * sin_half) / slope)],
            Self::Sphere { r, mean } => [p[0], r * mean * mercator(p[1] / r)],
            Self::Torus { r, m, k, scale } => {
                let v = p[1] / r;
                let turn = js_round(v / TWO_PI);
                [
                    p[0],
                    m * r * scale * (atan(k * tan((v - TWO_PI * turn) * 0.5)) + PI * turn),
                ]
            }
        }
    }

    #[inline]
    fn from(&self, p: P2) -> P2 {
        match *self {
            Self::Identity => p,
            Self::Cone {
                radius,
                sin_half,
                slope,
                rho,
                toward,
            } => [p[0], (slope * exp((toward * p[1]) / rho) - radius) / sin_half],
            Self::Sphere { r, mean } => [p[0], r * gudermannian(p[1] / (r * mean))],
            Self::Torus { r, m, k, scale } => {
                let t = p[1] / (m * r * scale);
                let turn = js_round(t / PI);
                [
                    p[0],
                    r * (2.0 * atan(tan(t - PI * turn) / k) + TWO_PI * turn),
                ]
            }
        }
    }
}

/// The plane a face is laid out in: `(u, v)` scaled by the metric at the holes, `x = sx u` and `y = sy v`.
struct Chart {
    surface: Surface,
    sx: f64,
    sy: f64,
    conformal: ConformalMap,
}

#[inline]
fn lift(chart: &Chart, x: f64, y: f64) -> P3 {
    surface_point(&chart.surface, x / chart.sx, y / chart.sy)
}

/// Grid cells `[i0, i1) x [j0, j1)` carved out around one hole; its perimeter carries `2 (ci + cj)` grid points.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Block {
    i0: isize,
    i1: isize,
    j0: isize,
    j1: isize,
}

#[inline]
fn perimeter_of(b: Block) -> usize {
    (2 * ((b.i1 - b.i0) + (b.j1 - b.j0))) as usize
}

/// Largest axis index at or below `value`.
fn cell_below(axis: &[f64], value: f64) -> usize {
    let mut k = 0usize;
    while k + 1 < axis.len() && axis[k + 1] <= value + AXIS_TOL {
        k += 1;
    }
    k
}

/// Smallest axis index at or above `value`.
fn cell_above(axis: &[f64], value: f64) -> usize {
    let mut k = axis.len() - 1;
    while k > 0 && axis[k - 1] >= value - AXIS_TOL {
        k -= 1;
    }
    k
}

fn roomy(b: Block, grid: &Grid) -> bool {
    let nx = (grid.xs.len() - 1) as isize;
    let ny = (grid.ys.len() - 1) as isize;
    if b.i0 < 0 || b.j0 < 0 || b.i1 > nx || b.j1 > ny {
        return false;
    }
    let Some(disc) = &grid.disc else {
        return true;
    };
    for i in (b.i0 - DISC_CLEARANCE)..(b.i1 + DISC_CLEARANCE) {
        for j in (b.j0 - DISC_CLEARANCE)..(b.j1 + DISC_CLEARANCE) {
            if !disc.inside(i, j) {
                return false;
            }
        }
    }
    true
}

/// The block around a hole: its bounding box grown by a margin, then widened one cell at a time
/// until the perimeter holds exactly `count` points. Without a count, the smallest block, which is
/// the sample count the hole needs.
fn hole_block(grid: &Grid, hole: &Ring, count: Option<usize>) -> IsoStep<Block> {
    let (lo, hi) = bounds(&hole.uv);
    let nx = (grid.xs.len() - 1) as isize;
    let ny = (grid.ys.len() - 1) as isize;
    let mut b = Block {
        i0: ((cell_below(&grid.xs, lo[0]) as isize) - BLOCK_MARGIN).max(0),
        i1: ((cell_above(&grid.xs, hi[0]) as isize) + BLOCK_MARGIN).min(nx),
        j0: ((cell_below(&grid.ys, lo[1]) as isize) - BLOCK_MARGIN).max(0),
        j1: ((cell_above(&grid.ys, hi[1]) as isize) + BLOCK_MARGIN).min(ny),
    };
    if !roomy(b, grid) {
        return Err("iso-hole-no-room".to_string());
    }
    let Some(count) = count else {
        return Ok(b);
    };
    let perim = perimeter_of(b);
    if count < perim {
        return Err("iso-hole-count-short".to_string());
    }
    let extra = count - perim;
    if extra % 2 != 0 {
        return Err("iso-hole-count-odd".to_string());
    }
    for k in 0..(extra / 2) {
        let grown = [
            Block { j1: b.j1 + 1, ..b },
            Block { i1: b.i1 + 1, ..b },
            Block { j0: b.j0 - 1, ..b },
            Block { i0: b.i0 - 1, ..b },
        ];
        let mut next: Option<Block> = None;
        for step in 0..4 {
            let cand = grown[(k + step) % 4];
            if roomy(cand, grid) {
                next = Some(cand);
                break;
            }
        }
        let Some(chosen) = next else {
            return Err("iso-hole-no-room".to_string());
        };
        b = chosen;
    }
    Ok(b)
}

/// Grid points of the block perimeter, clockwise from the lower-left corner (the direction hole loops run).
fn perimeter(b: Block) -> Vec<[usize; 2]> {
    let mut out = Vec::with_capacity(perimeter_of(b));
    let i0 = b.i0 as usize;
    let i1 = b.i1 as usize;
    let j0 = b.j0 as usize;
    let j1 = b.j1 as usize;
    for j in j0..j1 {
        out.push([i0, j]);
    }
    for i in i0..i1 {
        out.push([i, j1]);
    }
    for j in (j0 + 1..=j1).rev() {
        out.push([i1, j]);
    }
    for i in (i0 + 1..=i1).rev() {
        out.push([i, j0]);
    }
    out
}

/// Smallest corner sine of a quad in the chart: 1 for a rectangle, 0 at a degenerate or inverted corner.
fn corner_sine(q: [P2; 4]) -> f64 {
    let mut least = 1.0_f64;
    for k in 0..4 {
        let a = q[k];
        let b = q[(k + 1) % 4];
        let c = q[(k + 3) % 4];
        let u = [b[0] - a[0], b[1] - a[1]];
        let v = [c[0] - a[0], c[1] - a[1]];
        least = js_min(least, (u[0] * v[1] - u[1] * v[0]) / (distance(a, b) * distance(a, c)));
    }
    least
}

/// Where the blend layers sit between the boundary row (0) and the block perimeter (1).
fn graded_fractions(gap: f64, near: f64, far: f64) -> Vec<f64> {
    if !(far > near * 1.05) {
        let layers = (js_round(gap / far) as isize).max(1) as usize;
        return (0..layers).map(|l| ((l + 1) as f64) / (layers as f64)).collect();
    }
    let q = 1.0 + (far - near) / gap;
    let layers = (js_round(log(far / near) / log(q)) as isize).max(1) as usize;
    let mut reach = Vec::with_capacity(layers);
    let mut step = 1.0;
    let mut sum = 0.0;
    for _ in 0..layers {
        sum += step;
        reach.push(sum);
        step *= q;
    }
    reach
        .into_iter()
        .enumerate()
        .map(|(l, r)| if l + 1 == layers { 1.0 } else { r / sum })
        .collect()
}

/// One Laplacian pass over the blend layers between the boundary row and the block perimeter (both stay fixed).
fn relax_layers(uvs: &mut [Vec<P2>]) {
    let n = uvs[0].len();
    let snapshot: Vec<Vec<P2>> = uvs.to_vec();
    for l in 2..(uvs.len().saturating_sub(1)) {
        let mid = &snapshot[l];
        let lo = &snapshot[l - 1];
        let hi = &snapshot[l + 1];
        for k in 0..n {
            let p = mid[k];
            let a = mid[(k + n - 1) % n];
            let b = mid[(k + 1) % n];
            let c = lo[k];
            let d = hi[k];
            uvs[l][k] = [
                p[0] + RELAX_WEIGHT * ((a[0] + b[0] + c[0] + d[0]) * 0.25 - p[0]),
                p[1] + RELAX_WEIGHT * ((a[1] + b[1] + c[1] + d[1]) * 0.25 - p[1]),
            ];
        }
    }
}

struct GridMint<'a, H: IsoHost + ?Sized> {
    host: &'a mut H,
    chart: &'a Chart,
    xs: &'a [f64],
    ys: &'a [f64],
    ids: Vec<Vec<Option<i32>>>,
    relocated: BTreeMap<usize, P2>,
}

impl<H: IsoHost + ?Sized> GridMint<'_, H> {
    fn mint_conformal(&mut self, p: P2) -> i32 {
        let q = self.chart.conformal.from(p);
        self.host.add_vertex(lift(self.chart, q[0], q[1]))
    }

    fn at(&mut self, i: usize, j: usize) -> i32 {
        if let Some(known) = self.ids[i][j] {
            return known;
        }
        let moved = self.relocated.get(&(i * self.ys.len() + j)).copied();
        let (x, y) = match moved {
            Some(p) => (p[0], p[1]),
            None => (self.xs[i], self.ys[j]),
        };
        let made = self.host.add_vertex(lift(self.chart, x, y));
        self.ids[i][j] = Some(made);
        made
    }
}

struct StripQuads {
    rows: Vec<[i32; 4]>,
    rest: Vec<[i32; 4]>,
}

/// The annulus between a hole and its block as an O-grid: the hole's samples pair one for one with
/// the block perimeter's grid points, the first layer is the boundary row (offset along the hole's
/// inward normal, so its rungs leave the boundary at right angles), and the remaining layers blend
/// that row into the perimeter.
fn hole_strip<H, F>(
    mint: &mut GridMint<'_, H>,
    hole: &Ring,
    ring: &[[usize; 2]],
    paired: bool,
    smooth: Option<F>,
) -> IsoStep<StripQuads>
where
    H: IsoHost + ?Sized,
    F: FnOnce(&mut Vec<Vec<P2>>) -> BTreeMap<usize, P2>,
{
    let n = hole.ids.len();
    if ring.len() != n {
        return Err("iso-hole-count-short".to_string());
    }
    let conformal = mint.chart.conformal;
    let pos: Vec<P2> = ring
        .iter()
        .map(|&[i, j]| conformal.to([mint.xs[i], mint.ys[j]]))
        .collect();
    let inner: Vec<P2> = hole.uv.iter().map(|&p| conformal.to(p)).collect();

    let mut shift = 0usize;
    let mut best = if paired { 0.0 } else { f64::INFINITY };
    if !paired {
        for s in 0..n {
            let mut cost = 0.0;
            for k in 0..n {
                let d = distance(inner[k], pos[(k + s) % n]);
                cost += d * d;
            }
            if cost < best {
                best = cost;
                shift = s;
            }
        }
    }
    let target = |k: usize| -> usize { (k + shift) % n };

    let first: Vec<P2> = (0..n)
        .map(|k| {
            let p = inner[k];
            let prev = inner[(k + n - 1) % n];
            let next = inner[(k + 1) % n];
            let t = [next[0] - prev[0], next[1] - prev[1]];
            let len = distance(next, prev);
            let h = (distance(p, prev) + distance(p, next)) * 0.5;
            [
                p[0] - (t[1] / len) * ROW_DEPTH * h,
                p[1] + (t[0] / len) * ROW_DEPTH * h,
            ]
        })
        .collect();

    let mut gap = 0.0_f64;
    for k in 0..n {
        gap = js_max(gap, distance(first[k], pos[target(k)]));
    }
    let mut ring0 = 0.0;
    for k in 0..n {
        ring0 += distance(inner[k], inner[(k + 1) % n]);
    }
    let along = ring0 / (n as f64);
    let mut outside = 0.0;
    for k in 0..n {
        outside += distance(pos[k], pos[(k + 1) % n]);
    }
    let fractions = graded_fractions(gap, along, outside / (n as f64));

    let mut uvs: Vec<Vec<P2>> = Vec::with_capacity(2 + fractions.len());
    uvs.push(inner);
    uvs.push(first.clone());
    for t in fractions {
        let layer: Vec<P2> = (0..n)
            .map(|k| {
                let p = first[k];
                let q = pos[target(k)];
                [p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t]
            })
            .collect();
        uvs.push(layer);
    }

    match smooth {
        None => relax_layers(&mut uvs),
        Some(f) => {
            let moved = f(&mut uvs);
            for (id, p) in moved {
                mint.relocated.insert(id, p);
            }
        }
    }

    let num_layers = uvs.len();
    let mut layer_ids: Vec<Vec<i32>> = Vec::with_capacity(num_layers);
    for (l, uv) in uvs.iter().enumerate() {
        if l == 0 {
            layer_ids.push(hole.ids.clone());
        } else if l + 1 < num_layers {
            let ids = uv.iter().map(|&p| mint.mint_conformal(p)).collect();
            layer_ids.push(ids);
        } else {
            let ids = (0..n)
                .map(|k| {
                    let [i, j] = ring[target(k)];
                    mint.at(i, j)
                })
                .collect();
            layer_ids.push(ids);
        }
    }

    let mut rows: Vec<[i32; 4]> = Vec::new();
    let mut rest: Vec<[i32; 4]> = Vec::new();
    for l in 0..(num_layers - 1) {
        let lo_uv = &uvs[l];
        let hi_uv = &uvs[l + 1];
        let lo_id = &layer_ids[l];
        let hi_id = &layer_ids[l + 1];
        for k in 0..n {
            let m = (k + 1) % n;
            let corners = [lo_uv[k], lo_uv[m], hi_uv[m], hi_uv[k]];
            let sine = corner_sine(corners);
            if !(sine > LIFT_GUARD) {
                return Err("iso-strip-folded".to_string());
            }
            if sine < STRIP_MIN_SINE {
                return Err("iso-strip-distorted".to_string());
            }
            let quad = [lo_id[k], lo_id[m], hi_id[m], hi_id[k]];
            if l == 0 {
                rows.push(quad);
            } else {
                rest.push(quad);
            }
        }
    }
    Ok(StripQuads { rows, rest })
}

struct Layout {
    chart: Chart,
    outer: Ring,
    holes: Vec<Ring>,
    grid: IsoStep<Grid>,
}

#[inline]
fn is_laid(surface: &Surface) -> bool {
    matches!(
        surface,
        Surface::Plane { .. }
            | Surface::Cylinder { .. }
            | Surface::Torus { .. }
            | Surface::Sphere { .. }
            | Surface::Cone { .. }
    )
}

fn cone_chart(surface: &Surface, radius: f64, half_angle: f64, holes: &[Ring]) -> IsoStep<Chart> {
    let sin_half = sin(half_angle);
    let slope = sin_half.abs();
    if !(slope > AXIS_TOL) {
        return Err("iso-surface-not-developable".to_string());
    }
    let radius_at = |v: f64| -> f64 { radius + v * sin_half };
    let mut sum = 0.0;
    let mut count = 0usize;
    let mut least = f64::INFINITY;
    for hole in holes {
        for &p in &hole.uv {
            let r = radius_at(p[1]);
            sum += r;
            least = js_min(least, r);
            count += 1;
        }
    }
    let mean = sum / (count as f64);
    if !(least > MIN_LATITUDE_SCALE * mean) {
        return Err("iso-hole-near-pole".to_string());
    }
    let rho = mean / slope;
    let toward = if sin_half < 0.0 { -1.0 } else { 1.0 };
    Ok(Chart {
        surface: surface.clone(),
        sx: mean,
        sy: 1.0,
        conformal: ConformalMap::Cone {
            radius,
            sin_half,
            slope,
            rho,
            toward,
        },
    })
}

fn chart_of(surface: &Surface, holes: &[Ring]) -> IsoStep<Chart> {
    match *surface {
        Surface::Plane { .. } => Ok(Chart {
            surface: surface.clone(),
            sx: 1.0,
            sy: 1.0,
            conformal: ConformalMap::Identity,
        }),
        Surface::Cylinder { radius, .. } => Ok(Chart {
            surface: surface.clone(),
            sx: radius,
            sy: 1.0,
            conformal: ConformalMap::Identity,
        }),
        Surface::Cone {
            radius, half_angle, ..
        } => cone_chart(surface, radius, half_angle, holes),
        Surface::Sphere { radius, .. } => {
            let mut sum = 0.0;
            let mut count = 0usize;
            for hole in holes {
                for &p in &hole.uv {
                    sum += cos(p[1]);
                    count += 1;
                }
            }
            let mean = sum / (count as f64);
            if !(mean > MIN_LATITUDE_SCALE) {
                return Err("iso-hole-near-pole".to_string());
            }
            Ok(Chart {
                surface: surface.clone(),
                sx: radius * mean,
                sy: radius,
                conformal: ConformalMap::Sphere { r: radius, mean },
            })
        }
        Surface::Torus { major, minor, .. } => {
            let mut sum = 0.0;
            let mut count = 0usize;
            for hole in holes {
                for &p in &hole.uv {
                    sum += cos(p[1]);
                    count += 1;
                }
            }
            if count == 0 {
                return Err("iso-surface-not-developable".to_string());
            }
            let mean = sum / (count as f64);
            let k = ((major - minor) / (major + minor)).sqrt();
            let scale = 2.0 / (major * major - minor * minor).sqrt();
            let m = major + minor * mean;
            Ok(Chart {
                surface: surface.clone(),
                sx: m,
                sy: minor,
                conformal: ConformalMap::Torus {
                    r: minor,
                    m,
                    k,
                    scale,
                },
            })
        }
        Surface::Nurbs(_) => Err("iso-surface-not-developable".to_string()),
    }
}

/// Samples per pole edge of a loop.
///
/// A pole row opposite a parallel of the same `u` span (a cone apex over its base) takes that
/// parallel's count so the outer loop stays a rectangle. Otherwise (a sphere) the pole row spans
/// the same chart width as the cells beside it are tall. `0` when the loop has no pole edge.
fn pole_count<S: LayoutSource>(
    src: &mut S,
    loop_coedges: &[usize],
    chart: &Chart,
) -> IsoStep<usize> {
    let mut pole_info: Option<(f64, f64)> = None;
    let mut meridian: Option<(usize, f64)> = None;
    let mut candidates: Vec<(usize, P2, P2)> = Vec::new();
    {
        let shape = src.shape();
        for &c in loop_coedges {
            let co = &shape.coedges[c];
            let e = &shape.edges[co.edge];
            if e.curve < 0 {
                if pole_info.is_none() {
                    let u0 = pcurve_point(&co.pcurve, e.t0)[0];
                    let u1 = pcurve_point(&co.pcurve, e.t1)[0];
                    pole_info = Some((u0, u1));
                }
            } else {
                let a = pcurve_point(&co.pcurve, e.t0);
                let b = pcurve_point(&co.pcurve, e.t1);
                if meridian.is_none()
                    && (a[0] - b[0]).abs() <= AXIS_TOL
                    && (a[1] - b[1]).abs() > AXIS_TOL
                {
                    meridian = Some((co.edge, (b[1] - a[1]).abs()));
                }
                candidates.push((co.edge, a, b));
            }
        }
    }
    let Some((u0, u1)) = pole_info else {
        return Ok(0);
    };
    let height: Option<f64> = if let Some((edge, dv)) = meridian {
        let sampled = src.sample_edge(edge)?;
        if sampled.len() <= 1 {
            None
        } else {
            Some((chart.sy * dv) / ((sampled.len() - 1) as f64))
        }
    } else {
        None
    };

    let span = (u1 - u0).abs();
    for (edge, a, b) in candidates {
        if (a[1] - b[1]).abs() > AXIS_TOL || ((b[0] - a[0]).abs() - span).abs() > AXIS_TOL {
            continue;
        }
        let sampled = src.sample_edge(edge)?;
        return Ok(sampled.len().saturating_sub(1));
    }

    let width = chart.sx * span;
    let Some(h) = height else {
        return Err("iso-pole-no-meridian".to_string());
    };
    if width <= AXIS_TOL {
        return Err("iso-pole-no-meridian".to_string());
    }
    Ok((js_round(width / h) as isize).max(3) as usize)
}

/// The developed loops of a face: outer positively oriented, holes inside it and negatively oriented.
fn layout_of<S: LayoutSource>(src: &mut S, f: usize, surface: &Surface) -> IsoStep<Layout> {
    let face_lps = face_loops(src.shape(), f);
    let domain = surface_domain(surface);
    let period = Period {
        u: domain.u_period > 0.0,
        v: domain.v_period > 0.0,
    };
    let mut loops: Vec<Ring> = Vec::with_capacity(face_lps.holes.len());
    for hole_coedges in &face_lps.holes {
        loops.push(loop_ring(src, hole_coedges, period, None)?);
    }
    let chart = chart_of(surface, &loops)?;
    let poles = pole_count(src, &face_lps.outer, &chart)?;
    let outer_loop = loop_ring(src, &face_lps.outer, period, Some(poles))?;
    let first = oriented(outer_loop, true);
    let mut placed_holes: Vec<Ring> = Vec::with_capacity(loops.len());
    for hole in &loops {
        placed_holes.push(hole_inside(&first, hole, period)?);
    }
    let develop = |ring: Ring| -> Ring {
        Ring {
            ids: ring.ids,
            uv: ring
                .uv
                .into_iter()
                .map(|p| [chart.sx * p[0], chart.sy * p[1]])
                .collect(),
            sides: ring.sides,
        }
    };
    let outer_ring = develop(first);
    let holes: Vec<Ring> = placed_holes
        .into_iter()
        .map(|h| oriented(develop(h), false))
        .collect();
    let grid = grid_of_outer(&outer_ring, !holes.is_empty());
    Ok(Layout {
        chart,
        outer: outer_ring,
        holes,
        grid,
    })
}

/// Edge floors that give each hole the samples its block perimeter needs, from the counts solved
/// so far. The caller re-solves with them until none remain; a face whose layout fails here reports
/// its own reason when meshed.
pub fn iso_hole_raises(
    shape: &BrepShape,
    counts: &BTreeMap<usize, usize>,
) -> BTreeMap<usize, usize> {
    let mut raises: BTreeMap<usize, usize> = BTreeMap::new();
    for (f, face) in shape.faces.iter().enumerate() {
        let surface = &shape.surfaces[face.surface];
        let face_lps = face_loops(shape, f);
        if !is_laid(surface) || face_lps.holes.is_empty() {
            continue;
        }
        let mut src = CountsSource { shape, counts };
        let Ok(planned) = layout_of(&mut src, f, surface) else {
            continue;
        };
        let Ok(grid) = planned.grid else {
            continue;
        };
        for (k, loop_coedges) in face_lps.holes.iter().enumerate() {
            let hole = &planned.holes[k];
            let Ok(block) = hole_block(&grid, hole, None) else {
                continue;
            };
            let mut have = hole.ids.len();
            let edges: Vec<usize> = loop_coedges
                .iter()
                .map(|&c| shape.coedges[c].edge)
                .collect();
            if edges.is_empty() {
                continue;
            }
            let mut length: BTreeMap<usize, f64> = BTreeMap::new();
            let mut from = 0usize;
            for (c, &e) in edges.iter().enumerate() {
                let side = hole.sides[c];
                let end = (from + side + 1).min(hole.uv.len());
                let mut pts: Vec<P2> = hole.uv[from..end].to_vec();
                if pts.len() <= side && !hole.uv.is_empty() {
                    pts.push(hole.uv[0]);
                }
                let mut sum = 0.0;
                for q in 0..pts.len().saturating_sub(1) {
                    sum += distance(pts[q], pts[q + 1]);
                }
                *length.entry(e).or_insert(0.0) += sum;
                from += side;
            }
            let need = perimeter_of(block);
            while have < need {
                let mut pick = edges[0];
                let mut worst = -1.0_f64;
                for &e in &edges {
                    let denom = raises
                        .get(&e)
                        .or_else(|| counts.get(&e))
                        .copied()
                        .unwrap_or(0) as f64;
                    let ratio = length.get(&e).copied().unwrap_or(0.0) / denom;
                    if ratio > worst {
                        worst = ratio;
                        pick = e;
                    }
                }
                let cur = raises
                    .get(&pick)
                    .or_else(|| counts.get(&pick))
                    .copied()
                    .unwrap_or(0);
                raises.insert(pick, cur + 2);
                have += 2 * edges.iter().filter(|&&e| e == pick).count();
            }
        }
    }
    raises
}

/// Four sides, opposite sides with equal sample counts: a transfinite grid between the sides, so
/// rows and columns follow the boundary samples one for one (a ruled band between a circle and a
/// saddle curve).
fn ruled_grid<H: IsoHost + ?Sized>(
    host: &mut H,
    chart: &Chart,
    ring: &Ring,
) -> Option<IsoStep<IsoFace>> {
    if ring.sides.len() != 4 {
        return None;
    }
    let [a, b, c, d] = [ring.sides[0], ring.sides[1], ring.sides[2], ring.sides[3]];
    if a != c || b != d || a == 0 || b == 0 {
        return None;
    }
    let bottom = &ring.uv[0..a];
    let right = &ring.uv[a..(a + b)];
    let top_reversed = &ring.uv[(a + b)..(2 * a + b)];
    let left_reversed = &ring.uv[(2 * a + b)..(2 * a + 2 * b)];
    let corner = |k: usize| -> P2 { ring.uv[k % ring.uv.len()] };

    let at = |i: usize, j: usize| -> P2 {
        let s = (i as f64) / (a as f64);
        let t = (j as f64) / (b as f64);
        let bot = if i < a { bottom[i] } else { corner(a) };
        let top = if i == 0 {
            corner(2 * a + b)
        } else {
            top_reversed[a - i]
        };
        let lef = if j == 0 {
            corner(0)
        } else {
            left_reversed[b - j]
        };
        let rig = if j < b { right[j] } else { corner(a + b) };
        let c0 = corner(0);
        let ca = corner(a);
        let c2 = corner(2 * a + b);
        let cab = corner(a + b);
        let coord = |k: usize| -> f64 {
            (1.0 - t) * bot[k]
                + t * top[k]
                + (1.0 - s) * lef[k]
                + s * rig[k]
                - ((1.0 - s) * (1.0 - t) * c0[k]
                    + s * (1.0 - t) * ca[k]
                    + (1.0 - s) * t * c2[k]
                    + s * t * cab[k])
        };
        [coord(0), coord(1)]
    };

    let quads = quad_lattice(a, b, |i, j| {
        if j == 0 {
            return if i < a { ring.ids[i] } else { ring.ids[a] };
        }
        if j == b {
            return if i == 0 {
                ring.ids[2 * a + b]
            } else {
                ring.ids[a + b + (a - i)]
            };
        }
        if i == 0 {
            return ring.ids[2 * a + 2 * b - j];
        }
        if i == a {
            return ring.ids[a + j];
        }
        let p = at(i, j);
        host.add_vertex(lift(chart, p[0], p[1]))
    });

    Some(Ok(IsoFace {
        quads,
        triangles: Vec::new(),
        row_quads: 0,
    }))
}

struct DevHost<'a, H: IsoHost + ?Sized> {
    host: &'a mut H,
    chart: &'a Chart,
    dev: Vec<P3>,
    mesh: Vec<i32>,
}

impl<H: IsoHost + ?Sized> PatchHost for DevHost<'_, H> {
    fn position(&self, id: i32) -> P3 {
        self.dev[id as usize]
    }

    fn vertex(&mut self, p: P3) -> i32 {
        self.dev.push(p);
        let v = self.host.add_vertex(lift(self.chart, p[0], p[1]));
        self.mesh.push(v);
        (self.dev.len() - 1) as i32
    }
}

/// A holeless face whose outer loop is not a rectangle (a saddle or oblique edge): boundary rows plus a matched interior.
fn trimmed_band<H: IsoHost + ?Sized>(
    host: &mut H,
    chart: &Chart,
    ring: &Ring,
) -> IsoStep<IsoFace> {
    let limits = host.limits();
    let mut dev: Vec<P3> = Vec::with_capacity(ring.ids.len());
    let mut mesh: Vec<i32> = Vec::with_capacity(ring.ids.len());
    let mut local_ids: Vec<i32> = Vec::with_capacity(ring.ids.len());
    for (k, &id) in ring.ids.iter().enumerate() {
        let p = ring.uv[k];
        dev.push([p[0], p[1], 0.0]);
        mesh.push(id);
        local_ids.push((dev.len() - 1) as i32);
    }
    let local = TrimRing {
        uv: ring.uv.clone(),
        ids: local_ids,
    };
    let mut dev_host = DevHost {
        host,
        chart,
        dev,
        mesh,
    };
    let built = quadrangulate_trimmed(
        &FLAT,
        &[local],
        &mut dev_host,
        &TrimmedQuadOptions {
            angle: limits.angle,
            max_points: limits.max_points,
            max_triangles: limits.max_triangles,
            row_front: true,
            ..Default::default()
        },
    )
    .map_err(|e| e.reason_str().to_string())?;
    if !built.singles.is_empty() {
        return Err("iso-row-front-odd-count".to_string());
    }
    let quads: Vec<[i32; 4]> = built
        .quads
        .iter()
        .map(|q| {
            [
                dev_host.mesh[q[0] as usize],
                dev_host.mesh[q[1] as usize],
                dev_host.mesh[q[2] as usize],
                dev_host.mesh[q[3] as usize],
            ]
        })
        .collect();
    Ok(IsoFace {
        quads,
        triangles: Vec::new(),
        row_quads: built.row_quad_count,
    })
}

/// Opposite-edge pairs of the holeless four-sided cylinder faces and holed four-sided planar faces
/// this layout meshes: they must share a sample count.
pub fn iso_opposing_edge_pairs(shape: &BrepShape) -> Vec<(usize, usize)> {
    let mut pairs: Vec<(usize, usize)> = Vec::new();
    for (f, face) in shape.faces.iter().enumerate() {
        let kind = shape.surfaces[face.surface].kind();
        if kind != SurfaceKind::Cylinder && kind != SurfaceKind::Plane {
            continue;
        }
        let loops = face_loops(shape, f);
        // A holed plane is laid out here; a holeless one keeps the count owner's own opposite-side rule.
        if (kind == SurfaceKind::Plane) != (!loops.holes.is_empty())
            || loops.outer.len() != 4
            || grid_of(shape, f).is_ok()
        {
            continue;
        }
        let edges: [usize; 4] = [
            shape.coedges[loops.outer[0]].edge,
            shape.coedges[loops.outer[1]].edge,
            shape.coedges[loops.outer[2]].edge,
            shape.coedges[loops.outer[3]].edge,
        ];
        for (a, b) in [(0usize, 2usize), (1, 3)] {
            if edges[a] != edges[b] {
                pairs.push((edges[a], edges[b]));
            }
        }
    }
    pairs
}

/// Outer-loop line edges (and a lone circle) of the holed planes: the far field's boundary, sampled
/// coarser than the holes.
pub fn iso_far_edges(shape: &BrepShape) -> BTreeSet<usize> {
    let mut far: BTreeSet<usize> = BTreeSet::new();
    let mut near: BTreeSet<usize> = BTreeSet::new();
    for (f, face) in shape.faces.iter().enumerate() {
        let loops = face_loops(shape, f);
        let plane = shape.surfaces[face.surface].kind() == SurfaceKind::Plane;
        for hole in &loops.holes {
            for &c in hole {
                near.insert(shape.coedges[c].edge);
            }
        }
        if !plane || loops.holes.is_empty() {
            continue;
        }
        for &c in &loops.outer {
            let edge_id = shape.coedges[c].edge;
            let edge = &shape.edges[edge_id];
            let curve = edge.curve_index().and_then(|ci| shape.curves.get(ci));
            if matches!(curve, Some(Curve::Line { .. }))
                || (matches!(curve, Some(Curve::Circle { .. })) && loops.outer.len() == 1)
            {
                far.insert(edge_id);
            }
        }
    }
    for e in near {
        far.remove(&e);
    }
    far
}

/// Floors that make the outer rectangle of each holed plane square in samples.
///
/// Applied only on the retry after a layout that refused the unequal counts.
pub fn iso_outer_balance(
    shape: &BrepShape,
    counts: &BTreeMap<usize, usize>,
) -> BTreeMap<usize, usize> {
    let mut raises: BTreeMap<usize, usize> = BTreeMap::new();
    for (f, face) in shape.faces.iter().enumerate() {
        let loops = face_loops(shape, f);
        let surface = &shape.surfaces[face.surface];
        if surface.kind() != SurfaceKind::Plane
            || loops.holes.is_empty()
            || loops.outer.len() != 4
            || grid_of(shape, f).is_ok()
        {
            continue;
        }
        let edges: Vec<usize> = loops
            .outer
            .iter()
            .map(|&c| shape.coedges[c].edge)
            .collect();
        let widest = edges
            .iter()
            .map(|e| counts.get(e).copied().unwrap_or(0))
            .max()
            .unwrap_or(0);
        for e in edges {
            if counts.get(&e).copied().unwrap_or(0) < widest {
                raises.insert(e, widest);
            }
        }
    }
    raises
}

/// Structured iso-quadric / developed-plane O-grid quad layout for one B-Rep face.
pub fn iso_quadric_face<H: IsoHost + ?Sized>(host: &mut H, f: usize) -> IsoStep<IsoFace> {
    let (surface, has_holes) = {
        let shape = host.shape();
        let face = &shape.faces[f];
        let surface = shape.surfaces[face.surface].clone();
        let has_holes = !face_loops(shape, f).holes.is_empty();
        (surface, has_holes)
    };
    if !is_laid(&surface) {
        return Err("iso-surface-not-developable".to_string());
    }
    if surface.kind() != SurfaceKind::Cylinder && !has_holes {
        return Err("iso-surface-not-developable".to_string());
    }
    let laid = {
        let mut src = HostSource { host };
        layout_of(&mut src, f, &surface)?
    };
    let Layout {
        chart,
        outer: outer_ring,
        holes: hole_rings,
        grid,
    } = laid;

    let grid = match grid {
        Ok(g) => g,
        Err(reason) => {
            if !hole_rings.is_empty() {
                return Err(reason);
            }
            if let Some(ruled) = ruled_grid(host, &chart, &outer_ring) {
                return ruled;
            }
            return trimmed_band(host, &chart, &outer_ring);
        }
    };

    let mut blocks: Vec<Block> = Vec::with_capacity(hole_rings.len());
    for hole in &hole_rings {
        let block = hole_block(&grid, hole, Some(hole.ids.len()))?;
        for &other in &blocks {
            if block.i0 < other.i1
                && other.i0 < block.i1
                && block.j0 < other.j1
                && other.j0 < block.j1
            {
                return Err("iso-hole-blocks-overlap".to_string());
            }
        }
        blocks.push(block);
    }

    let Grid { xs, ys, ids, disc } = grid;
    let nx = xs.len() - 1;
    let ny = ys.len() - 1;

    let mut mint = GridMint {
        host,
        chart: &chart,
        xs: &xs,
        ys: &ys,
        ids,
        relocated: BTreeMap::new(),
    };

    let mut rows: Vec<[i32; 4]> = Vec::new();
    let mut quads: Vec<[i32; 4]> = Vec::new();
    for (k, hole) in hole_rings.iter().enumerate() {
        let ring = perimeter(blocks[k]);
        let strip = hole_strip::<H, fn(&mut Vec<Vec<P2>>) -> BTreeMap<usize, P2>>(
            &mut mint, hole, &ring, false, None,
        )?;
        rows.extend(strip.rows);
        quads.extend(strip.rest);
    }

    if let Some(disc_grid) = &disc {
        let in_block = |i: isize, j: isize| -> bool {
            blocks
                .iter()
                .any(|b| i >= b.i0 && i < b.i1 && j >= b.j0 && j < b.j1)
        };
        let strip = hole_strip(
            &mut mint,
            &outer_ring,
            &disc_grid.path,
            true,
            Some(|layers: &mut Vec<Vec<P2>>| smooth_disc(disc_grid, layers, in_block)),
        )?;
        rows.extend(strip.rows);
        quads.extend(strip.rest);
    }

    let mut triangles: Vec<[i32; 3]> = Vec::new();
    for i in 0..nx {
        for j in 0..ny {
            let ii = i as isize;
            let jj = j as isize;
            if let Some(disc_grid) = &disc {
                if !disc_grid.inside(ii, jj) {
                    continue;
                }
            }
            if blocks
                .iter()
                .any(|b| ii >= b.i0 && ii < b.i1 && jj >= b.j0 && jj < b.j1)
            {
                continue;
            }
            let cell = [
                mint.at(i, j),
                mint.at(i + 1, j),
                mint.at(i + 1, j + 1),
                mint.at(i, j + 1),
            ];
            let mut corners = Vec::with_capacity(4);
            for k in 0..4 {
                if cell[k] != cell[(k + 3) % 4] {
                    corners.push(cell[k]);
                }
            }
            if corners.len() == 4 {
                quads.push([corners[0], corners[1], corners[2], corners[3]]);
            } else if corners.len() == 3 {
                triangles.push([corners[0], corners[1], corners[2]]);
            }
        }
    }

    let row_quads = rows.len();
    rows.extend(quads);
    Ok(IsoFace {
        quads: rows,
        triangles,
        row_quads,
    })
}

#[derive(Clone, Copy)]
struct Candidate {
    i: isize,
    j: isize,
    cost: f64,
}

#[derive(Clone, Copy)]
struct TrailNode {
    at: Candidate,
    total: f64,
    from: Option<usize>,
}

/// Build the lattice disc for a circular outer loop.
pub fn disc_grid(loop_uv: &[P2], center: P2, radius: f64) -> IsoStep<DiscGrid> {
    let n = loop_uv.len();
    if n < MIN_COUNT || n % 4 != 0 {
        return Err("iso-outer-count-odd".to_string());
    }
    // Per-sample spacing of the loop and the lattice cell it implies.
    let h = (8.0 * radius) / ((n as f64) + 8.0 * DISC_BAND);
    let rho = radius - DISC_BAND * h;
    if !(rho > 4.0 * h) {
        return Err("iso-outer-disc-unfit".to_string());
    }
    let inner: Vec<P2> = loop_uv
        .iter()
        .map(|&p| {
            let dx = p[0] - center[0];
            let dy = p[1] - center[1];
            let d = hypot2(dx, dy);
            [center[0] + (dx / d) * rho, center[1] + (dy / d) * rho]
        })
        .collect();
    let span = (radius / h).ceil() as isize + 2;
    let mut best: Option<(f64, Vec<[isize; 2]>, f64, f64)> = None;
    for px in [0.0_f64, 0.5] {
        for py in [0.0_f64, 0.5] {
            let x0 = center[0] - ((span as f64) + px) * h;
            let y0 = center[1] - ((span as f64) + py) * h;
            if let Some((cost, path)) = trace(&inner, x0, y0, h, REACH) {
                if best.as_ref().is_none_or(|b| cost < b.0) {
                    best = Some((cost, path, x0, y0));
                }
            }
        }
    }
    let Some((_, raw_path, x0, y0)) = best else {
        return Err("iso-outer-disc-unfit".to_string());
    };
    let m = (2 * span + 3) as usize;
    let xs: Vec<f64> = (0..m).map(|i| x0 + (i as f64) * h).collect();
    let ys: Vec<f64> = (0..m).map(|j| y0 + (j as f64) * h).collect();
    let mut path: Vec<[usize; 2]> = Vec::with_capacity(n);
    for [i, j] in raw_path {
        if i < 0 || j < 0 || (i as usize) >= m || (j as usize) >= m {
            return Err("iso-outer-disc-unfit".to_string());
        }
        path.push([i as usize, j as usize]);
    }
    let mut cross: Vec<Vec<usize>> = vec![Vec::new(); m];
    for k in 0..n {
        let a = path[k];
        let b = path[(k + 1) % n];
        if a[0] == b[0] {
            cross[a[1].min(b[1])].push(a[0]);
        }
    }
    for row in &mut cross {
        row.sort_unstable();
    }
    Ok(DiscGrid {
        xs,
        ys,
        path,
        cross,
    })
}

/// Cheapest closed 4-connected path of `n` nodes with node `k` within `reach` cells of target `k`.
fn trace(
    targets: &[P2],
    x0: f64,
    y0: f64,
    h: f64,
    reach: f64,
) -> Option<(f64, Vec<[isize; 2]>)> {
    let n = targets.len();
    let r = reach.ceil() as isize;
    let reach2 = reach * reach;
    let cands: Vec<Vec<Candidate>> = targets
        .iter()
        .map(|&p| {
            let gi = (p[0] - x0) / h;
            let gj = (p[1] - y0) / h;
            let mut out = Vec::new();
            let i_lo = (gi.floor() as isize) - r;
            let i_hi = (gi.ceil() as isize) + r;
            let j_lo = (gj.floor() as isize) - r;
            let j_hi = (gj.ceil() as isize) + r;
            for i in i_lo..=i_hi {
                for j in j_lo..=j_hi {
                    let di = (i as f64) - gi;
                    let dj = (j as f64) - gj;
                    let d2 = di * di + dj * dj;
                    if d2 <= reach2 {
                        out.push(Candidate { i, j, cost: d2 });
                    }
                }
            }
            out
        })
        .collect();

    let first = cands.first()?;
    let mut best_cost = f64::INFINITY;
    let mut best_path: Option<Vec<[isize; 2]>> = None;

    for &start in first {
        let mut layer = vec![TrailNode {
            at: start,
            total: start.cost,
            from: None,
        }];
        let mut trail: Vec<Vec<TrailNode>> = Vec::with_capacity(n);
        trail.push(layer.clone());

        for cands_k in cands.iter().skip(1) {
            if layer.is_empty() {
                break;
            }
            let mut next = Vec::new();
            for &c in cands_k {
                let mut low = f64::INFINITY;
                let mut from: Option<usize> = None;
                for (q, p) in layer.iter().enumerate() {
                    if (p.at.i - c.i).abs() + (p.at.j - c.j).abs() != 1 {
                        continue;
                    }
                    if p.total < low {
                        low = p.total;
                        from = Some(q);
                    }
                }
                if let Some(f_idx) = from {
                    next.push(TrailNode {
                        at: c,
                        total: low + c.cost,
                        from: Some(f_idx),
                    });
                }
            }
            layer = next;
            trail.push(layer.clone());
        }
        if layer.is_empty() || trail.len() != n {
            continue;
        }
        let mut pick: Option<usize> = None;
        let mut cost = f64::INFINITY;
        for (q, p) in layer.iter().enumerate() {
            if (p.at.i - start.i).abs() + (p.at.j - start.j).abs() != 1 {
                continue;
            }
            if p.total < cost {
                cost = p.total;
                pick = Some(q);
            }
        }
        let Some(mut cur_pick) = pick else {
            continue;
        };
        if cost >= best_cost {
            continue;
        }
        let mut path = vec![[0isize; 2]; n];
        for k in (0..n).rev() {
            let node = trail[k][cur_pick];
            path[k] = [node.at.i, node.at.j];
            if k > 0 {
                cur_pick = node.from.expect("non-root trail node has predecessor");
            }
        }
        let mut seen: BTreeSet<(isize, isize)> = BTreeSet::new();
        for &[i, j] in &path {
            seen.insert((i, j));
        }
        if seen.len() != n {
            continue;
        }
        best_cost = cost;
        best_path = Some(path);
    }

    best_path.map(|p| (best_cost, p))
}

/// Relaxes the staircase away on a circular disc outer strip.
///
/// The path nodes, the lattice nodes within `SMOOTH_DEPTH` edges inside it, and the strip's blend
/// layers move together under plain neighbour averaging, so the strip's shear spreads over the belt
/// instead of landing on its last row. The loop, the boundary row and the hole blocks stay fixed.
/// Rewrites `layers` (last layer = the path) and returns the new position of each moved lattice
/// node keyed by `i * columns + j`.
pub fn smooth_disc<F>(
    disc: &DiscGrid,
    layers: &mut [Vec<P2>],
    in_block: F,
) -> BTreeMap<usize, P2>
where
    F: Fn(isize, isize) -> bool,
{
    let xs = &disc.xs;
    let ys = &disc.ys;
    let path = &disc.path;
    let m = ys.len();
    let key = |i: usize, j: usize| -> usize { i * m + j };
    let live = |i: isize, j: isize| -> bool { disc.inside(i, j) && !in_block(i, j) };
    const DIRS: [(isize, isize); 4] = [(1, 0), (-1, 0), (0, 1), (0, -1)];
    let linked = |i: isize, j: isize, di: isize, dj: isize| -> bool {
        if di == 0 {
            live(i - 1, j.min(j + dj)) || live(i, j.min(j + dj))
        } else {
            live(i.min(i + di), j - 1) || live(i.min(i + di), j)
        }
    };
    let on_block = |i: isize, j: isize| -> bool {
        in_block(i, j) || in_block(i - 1, j) || in_block(i, j - 1) || in_block(i - 1, j - 1)
    };

    let mut pos: BTreeMap<usize, P2> = BTreeMap::new();
    let at = |pos: &BTreeMap<usize, P2>, i: usize, j: usize| -> P2 {
        pos.get(&key(i, j)).copied().unwrap_or([xs[i], ys[j]])
    };

    let last = layers.len() - 1;
    let mut on_path: BTreeMap<usize, usize> = BTreeMap::new();
    let mut free_set: BTreeSet<usize> = BTreeSet::new();
    let mut free_order: Vec<usize> = Vec::new();
    for (k, &[pi, pj]) in path.iter().enumerate() {
        let id = key(pi, pj);
        on_path.insert(id, k);
        if free_set.insert(id) {
            free_order.push(id);
        }
    }

    let mut frontier: Vec<[isize; 2]> = path.iter().map(|&[i, j]| [i as isize, j as isize]).collect();
    for _ in 0..SMOOTH_DEPTH {
        let mut next: Vec<[isize; 2]> = Vec::new();
        for &[i, j] in &frontier {
            for &(di, dj) in &DIRS {
                let a = i + di;
                let b = j + dj;
                if a < 0 || b < 0 || !linked(i, j, di, dj) || on_block(a, b) {
                    continue;
                }
                let id = key(a as usize, b as usize);
                if free_set.insert(id) {
                    free_order.push(id);
                    next.push([a, b]);
                }
            }
        }
        frontier = next;
    }

    let n = path.len();
    for _ in 0..SMOOTH_PASSES {
        for l in 2..last {
            for k in 0..n {
                let a = layers[l][(k + n - 1) % n];
                let b = layers[l][(k + 1) % n];
                let c = layers[l - 1][k];
                let d = if l + 1 == last {
                    let [pi, pj] = path[k];
                    at(&pos, pi, pj)
                } else {
                    layers[l + 1][k]
                };
                layers[l][k] = [
                    (a[0] + b[0] + c[0] + d[0]) * 0.25,
                    (a[1] + b[1] + c[1] + d[1]) * 0.25,
                ];
            }
        }
        for &id in &free_order {
            let i = (id / m) as isize;
            let j = (id % m) as isize;
            let mut sx = 0.0;
            let mut sy = 0.0;
            let mut count = 0usize;
            for &(di, dj) in &DIRS {
                if !linked(i, j, di, dj) {
                    continue;
                }
                let q = at(&pos, (i + di) as usize, (j + dj) as usize);
                sx += q[0];
                sy += q[1];
                count += 1;
            }
            if let Some(&k) = on_path.get(&id) {
                if last >= 2 {
                    let q = layers[last - 1][k];
                    sx += q[0];
                    sy += q[1];
                    count += 1;
                }
            }
            if count > 0 {
                pos.insert(id, [sx / (count as f64), sy / (count as f64)]);
            }
        }
    }

    for (k, &[pi, pj]) in path.iter().enumerate() {
        layers[last][k] = at(&pos, pi, pj);
    }
    pos
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::brep::curves::curve_point;
    use crate::brep::surfaces::make_frame;
    use crate::brep::types::{
        Coedge, Edge, Face, Loop, PCurve, Shell, Vertex, DEGENERATE_CURVE,
    };
    use crate::quad::quality::diagonal_jacobian;

    struct SimpleHost {
        shape: BrepShape,
        counts: BTreeMap<usize, usize>,
        pts: Vec<P3>,
        v_ids: BTreeMap<usize, i32>,
        edge_cache: BTreeMap<usize, Vec<i32>>,
    }

    impl SimpleHost {
        fn new(shape: BrepShape, counts: BTreeMap<usize, usize>) -> Self {
            Self {
                shape,
                counts,
                pts: Vec::new(),
                v_ids: BTreeMap::new(),
                edge_cache: BTreeMap::new(),
            }
        }

        fn mint_brep_vertex(&mut self, v: usize) -> i32 {
            if let Some(&id) = self.v_ids.get(&v) {
                return id;
            }
            let p = self.shape.vertices[v].p;
            let id = self.pts.len() as i32;
            self.pts.push(p);
            self.v_ids.insert(v, id);
            id
        }
    }

    impl IsoHost for SimpleHost {
        fn shape(&self) -> &BrepShape {
            &self.shape
        }

        fn edge_samples(&mut self, edge: usize) -> IsoStep<Vec<i32>> {
            if let Some(cached) = self.edge_cache.get(&edge) {
                return Ok(cached.clone());
            }
            let e = self.shape.edges[edge];
            if e.curve < 0 {
                return Err("degenerate-edge".to_string());
            }
            let n = self.counts.get(&edge).copied().unwrap_or(4);
            let curve = self.shape.curves[e.curve as usize].clone();
            let v0 = self.mint_brep_vertex(e.v0);
            let v1 = self.mint_brep_vertex(e.v1);
            let mut ids = Vec::with_capacity(n + 1);
            ids.push(v0);
            for k in 1..n {
                let t = e.t0 + ((e.t1 - e.t0) * (k as f64)) / (n as f64);
                let p = curve_point(&curve, t);
                let id = self.pts.len() as i32;
                self.pts.push(p);
                ids.push(id);
            }
            ids.push(v1);
            self.edge_cache.insert(edge, ids.clone());
            Ok(ids)
        }

        fn position(&self, id: i32) -> P3 {
            self.pts[id as usize]
        }

        fn vertex(&mut self, v: usize) -> i32 {
            self.mint_brep_vertex(v)
        }

        fn add_vertex(&mut self, p: P3) -> i32 {
            let id = self.pts.len() as i32;
            self.pts.push(p);
            id
        }

        fn limits(&self) -> IsoLimits {
            IsoLimits {
                angle: PI / 6.0,
                max_points: 4096,
                max_triangles: 1500,
            }
        }
    }

    /// Helper: build a single-face B-Rep on `surface` whose outer loop is the `(u, v)` rectangle
    /// `[u0, u1] x [v0, v1]` (optionally with degenerate bottom/top pole edges), plus zero or more
    /// circular holes in `(u, v)`.
    fn build_uv_rect_face(
        surface: Surface,
        u0: f64,
        u1: f64,
        v0: f64,
        v1: f64,
        bot_pole: bool,
        top_pole: bool,
        holes: &[(f64, f64, f64)], // (cu, cv, r) in (u, v)
    ) -> BrepShape {
        let corners_uv = [[u0, v0], [u1, v0], [u1, v1], [u0, v1]];
        let vertices: Vec<Vertex> = corners_uv
            .iter()
            .map(|&[u, v]| Vertex {
                p: surface_point(&surface, u, v),
                tol: 1e-6,
            })
            .collect();
        let mut vertices = vertices;
        let mut curves: Vec<Curve> = Vec::new();
        let mut edges: Vec<Edge> = Vec::new();
        let mut coedges: Vec<Coedge> = Vec::new();

        // Dummy line curves in 3D for non-degenerate edges (sampling uses curve_point on dummy or real;
        // for curved surfaces we evaluate exact surface points via a helper or NURBS/Circle; here for
        // rect edges on plane/cylinder/cone/sphere/torus we build exact analytic 3D curves).
        let mut add_rect_side = |a_uv: P2, b_uv: P2, v0_idx: usize, v1_idx: usize, is_pole: bool| {
            let pc = PCurve::Line {
                o: a_uv,
                d: [b_uv[0] - a_uv[0], b_uv[1] - a_uv[1]],
            };
            if is_pole {
                let ei = edges.len();
                edges.push(Edge {
                    curve: DEGENERATE_CURVE,
                    t0: 0.0,
                    t1: 1.0,
                    v0: v0_idx,
                    v1: v0_idx,
                    tol: 1e-6,
                });
                let ci = coedges.len();
                coedges.push(Coedge {
                    edge: ei,
                    reversed: false,
                    pcurve: pc,
                });
                ci
            } else {
                let p0 = surface_point(&surface, a_uv[0], a_uv[1]);
                let p1 = surface_point(&surface, b_uv[0], b_uv[1]);
                let curve_idx = curves.len() as i32;
                // Use line curve between p0 and p1 for edge_samples (surface lifting handles interior).
                // For exact 3D points on periodic circles we can still use Line for test vertices
                // EXCEPT on curves where sample points matter; better: compute exact circle when constant-v!
                let curve = match &surface {
                    Surface::Cylinder { frame, radius } if (a_uv[1] - b_uv[1]).abs() < 1e-12 => {
                        let o = [
                            frame.o[0] + frame.z[0] * a_uv[1],
                            frame.o[1] + frame.z[1] * a_uv[1],
                            frame.o[2] + frame.z[2] * a_uv[1],
                        ];
                        Curve::Circle {
                            frame: Frame { o, ..*frame },
                            radius: *radius,
                        }
                    }
                    Surface::Cone {
                        frame,
                        radius,
                        half_angle,
                    } if (a_uv[1] - b_uv[1]).abs() < 1e-12 => {
                        let r = radius + a_uv[1] * sin(*half_angle);
                        let z_off = a_uv[1] * cos(*half_angle);
                        let o = [
                            frame.o[0] + frame.z[0] * z_off,
                            frame.o[1] + frame.z[1] * z_off,
                            frame.o[2] + frame.z[2] * z_off,
                        ];
                        Curve::Circle {
                            frame: Frame { o, ..*frame },
                            radius: r,
                        }
                    }
                    _ => Curve::Line {
                        o: p0,
                        d: [p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]],
                    },
                };
                let (t0, t1, pc_adj) = match &curve {
                    Curve::Circle { .. } => (
                        a_uv[0],
                        b_uv[0],
                        PCurve::Line {
                            o: [0.0, a_uv[1]],
                            d: [1.0, 0.0],
                        },
                    ),
                    _ => (0.0, 1.0, pc),
                };
                curves.push(curve);
                let ei = edges.len();
                edges.push(Edge {
                    curve: curve_idx,
                    t0,
                    t1,
                    v0: v0_idx,
                    v1: v1_idx,
                    tol: 1e-6,
                });
                let ci = coedges.len();
                coedges.push(Coedge {
                    edge: ei,
                    reversed: false,
                    pcurve: pc_adj,
                });
                ci
            }
        };

        let v_bl = 0usize;
        let v_br = if bot_pole { 0 } else { 1 };
        let v_tr = 2usize;
        let v_tl = if top_pole { 2 } else { 3 };
        let c0 = add_rect_side(corners_uv[0], corners_uv[1], v_bl, v_br, bot_pole);
        let c1 = add_rect_side(corners_uv[1], corners_uv[2], v_br, v_tr, false);
        let c2 = add_rect_side(corners_uv[2], corners_uv[3], v_tr, v_tl, top_pole);
        let c3 = add_rect_side(corners_uv[3], corners_uv[0], v_tl, v_bl, false);

        let mut loops = vec![Loop {
            coedges: vec![c0, c1, c2, c3],
            outer: true,
        }];

        for &(cu, cv, r) in holes {
            let p_start = surface_point(&surface, cu + r, cv);
            let vi = vertices.len();
            vertices.push(Vertex {
                p: p_start,
                tol: 1e-6,
            });
            let frame = make_frame(
                surface_point(&surface, cu, cv),
                [0.0, 0.0, 1.0],
                Some([1.0, 0.0, 0.0]),
            );
            let curve_idx = curves.len() as i32;
            curves.push(Curve::Circle { frame, radius: r });
            let ei = edges.len();
            edges.push(Edge {
                curve: curve_idx,
                t0: 0.0,
                t1: TWO_PI,
                v0: vi,
                v1: vi,
                tol: 1e-6,
            });
            let ci = coedges.len();
            // Edge runs CCW (dir: 1) matching Curve::Circle; hole coedge reverses it to run CW.
            coedges.push(Coedge {
                edge: ei,
                reversed: true,
                pcurve: PCurve::Circle {
                    c: [cu, cv],
                    r,
                    phase: 0.0,
                    dir: 1,
                },
            });
            loops.push(Loop {
                coedges: vec![ci],
                outer: false,
            });
        }

        let face_loops_idx: Vec<usize> = (0..loops.len()).collect();
        BrepShape {
            tol: 1e-6,
            max_tol: 1e-4,
            vertices,
            curves,
            surfaces: vec![surface],
            edges,
            coedges,
            loops,
            faces: vec![Face {
                surface: 0,
                loops: face_loops_idx,
                reversed: false,
                label: "iso-test".to_string(),
                role: "wall".to_string(),
            }],
            shells: vec![Shell { faces: vec![0] }],
        }
    }

    /// Host that samples edges directly onto face 0's surface via pcurve evaluation so curved
    /// 3D edge samples sit exactly on the quadric surface for SJ verification.
    struct SurfaceSampleHost {
        shape: BrepShape,
        counts: BTreeMap<usize, usize>,
        pts: Vec<P3>,
        v_ids: BTreeMap<usize, i32>,
        edge_cache: BTreeMap<usize, Vec<i32>>,
    }

    impl SurfaceSampleHost {
        fn new(shape: BrepShape, counts: BTreeMap<usize, usize>) -> Self {
            Self {
                shape,
                counts,
                pts: Vec::new(),
                v_ids: BTreeMap::new(),
                edge_cache: BTreeMap::new(),
            }
        }
    }

    impl IsoHost for SurfaceSampleHost {
        fn shape(&self) -> &BrepShape {
            &self.shape
        }

        fn edge_samples(&mut self, edge: usize) -> IsoStep<Vec<i32>> {
            if let Some(cached) = self.edge_cache.get(&edge) {
                return Ok(cached.clone());
            }
            let e = self.shape.edges[edge];
            let co = self
                .shape
                .coedges
                .iter()
                .find(|c| c.edge == edge)
                .expect("coedge for edge")
                .clone();
            let surface = self.shape.surfaces[0].clone();
            let n = self.counts.get(&edge).copied().unwrap_or(8);
            let mut ids = Vec::with_capacity(n + 1);
            for k in 0..=n {
                let t = e.t0 + ((e.t1 - e.t0) * (k as f64)) / (n as f64);
                let uv = pcurve_point(&co.pcurve, t);
                let p = surface_point(&surface, uv[0], uv[1]);
                if k == 0 {
                    let id = self.vertex(e.v0);
                    ids.push(id);
                } else if k == n {
                    let id = self.vertex(e.v1);
                    ids.push(id);
                } else {
                    let id = self.pts.len() as i32;
                    self.pts.push(p);
                    ids.push(id);
                }
            }
            self.edge_cache.insert(edge, ids.clone());
            Ok(ids)
        }

        fn position(&self, id: i32) -> P3 {
            self.pts[id as usize]
        }

        fn vertex(&mut self, v: usize) -> i32 {
            if let Some(&id) = self.v_ids.get(&v) {
                return id;
            }
            let p = self.shape.vertices[v].p;
            let id = self.pts.len() as i32;
            self.pts.push(p);
            self.v_ids.insert(v, id);
            id
        }

        fn add_vertex(&mut self, p: P3) -> i32 {
            let id = self.pts.len() as i32;
            self.pts.push(p);
            id
        }

        fn limits(&self) -> IsoLimits {
            IsoLimits {
                angle: PI / 6.0,
                max_points: 4096,
                max_triangles: 1500,
            }
        }
    }

    fn min_quad_sj(host: &dyn IsoHost, quads: &[[i32; 4]]) -> f64 {
        let mut worst = f64::INFINITY;
        for q in quads {
            let pts: Vec<P3> = q.iter().map(|&v| host.position(v)).collect();
            let sj = diagonal_jacobian(&pts);
            if sj < worst {
                worst = sj;
            }
        }
        worst
    }

    #[test]
    fn disc_grid_and_smooth_disc_produce_valid_closed_lattice_and_relax_staircase() {
        let n = 40usize;
        let r = 5.0;
        let loop_uv: Vec<P2> = (0..n)
            .map(|k| {
                let a = (k as f64) * TWO_PI / (n as f64);
                [r * cos(a), r * sin(a)]
            })
            .collect();
        let disc = disc_grid(&loop_uv, [0.0, 0.0], r).expect("disc grid");
        assert_eq!(disc.path.len(), n);
        // Every consecutive path step is 4-connected (Manhattan distance 1)
        for k in 0..n {
            let a = disc.path[k];
            let b = disc.path[(k + 1) % n];
            let manhattan = a[0].abs_diff(b[0]) + a[1].abs_diff(b[1]);
            assert_eq!(manhattan, 1, "step {k} not 4-connected");
        }
        // Center cell must be inside, far corner must be outside
        let mid_i = (disc.xs.len() / 2) as isize;
        let mid_j = (disc.ys.len() / 2) as isize;
        assert!(disc.inside(mid_i, mid_j));
        assert!(!disc.inside(0, 0));
        assert!(!disc.inside(-1, mid_j));

        // Invalid counts fail closed (too few, not multiple of 4, or rho <= 4h at n = 32)
        assert_eq!(
            disc_grid(&loop_uv[..12], [0.0, 0.0], r).unwrap_err(),
            "iso-outer-count-odd"
        );
        assert_eq!(
            disc_grid(&loop_uv[..18], [0.0, 0.0], r).unwrap_err(),
            "iso-outer-count-odd"
        );
        let loop_32: Vec<P2> = (0..32)
            .map(|k| {
                let a = (k as f64) * TWO_PI / 32.0;
                [r * cos(a), r * sin(a)]
            })
            .collect();
        assert_eq!(
            disc_grid(&loop_32, [0.0, 0.0], r).unwrap_err(),
            "iso-outer-disc-unfit"
        );

        // Smooth disc relaxes path nodes and interior belt
        let path_pts: Vec<P2> = disc
            .path
            .iter()
            .map(|&[i, j]| [disc.xs[i], disc.ys[j]])
            .collect();
        let row1: Vec<P2> = loop_uv
            .iter()
            .map(|&p| [p[0] * 0.92, p[1] * 0.92])
            .collect();
        let blend: Vec<P2> = (0..n)
            .map(|k| {
                [
                    (row1[k][0] + path_pts[k][0]) * 0.5,
                    (row1[k][1] + path_pts[k][1]) * 0.5,
                ]
            })
            .collect();
        let mut layers = vec![loop_uv.clone(), row1, blend, path_pts.clone()];
        let moved = smooth_disc(&disc, &mut layers, |_, _| false);
        assert!(!moved.is_empty());
        assert_ne!(layers[3], path_pts, "path layer should move under relaxation");
    }

    #[test]
    fn iso_quadric_face_holed_planar_plate_and_circular_disc() {
        // 1. Rectangular planar plate [0, 10] x [0, 8] with circular hole at (5, 4), r = 1
        let plane = Surface::Plane {
            frame: make_frame([0.0; 3], [0.0, 0.0, 1.0], Some([1.0, 0.0, 0.0])),
        };
        let shape = build_uv_rect_face(plane.clone(), 0.0, 10.0, 0.0, 8.0, false, false, &[(5.0, 4.0, 1.0)]);

        // Verify helper queries: iso_far_edges, iso_opposing_edge_pairs, iso_outer_balance, iso_hole_raises
        let far = iso_far_edges(&shape);
        assert_eq!(far.len(), 4);
        assert!(!far.contains(&4)); // hole edge excluded

        let opp = iso_opposing_edge_pairs(&shape);
        assert_eq!(opp, vec![(0, 2), (1, 3)]);

        let mut counts = BTreeMap::from([(0, 10), (1, 8), (2, 10), (3, 8), (4, 8)]);
        let bal = iso_outer_balance(&shape, &counts);
        assert_eq!(bal.get(&1), Some(&10));
        assert_eq!(bal.get(&3), Some(&10));

        let raises = iso_hole_raises(&shape, &counts);
        assert!(raises.contains_key(&4), "hole count 8 should be raised to match block perimeter");
        for (e, c) in raises {
            counts.insert(e, c);
        }

        let mut host = SimpleHost::new(shape, counts);
        let iso = iso_quadric_face(&mut host, 0).expect("holed rectangular plane");
        assert!(iso.triangles.is_empty());
        assert!(!iso.quads.is_empty());
        assert!(iso.row_quads >= 16);
        let sj = min_quad_sj(&host, &iso.quads);
        assert!(sj >= STRIP_MIN_SINE - 1e-6, "plate min SJ={sj}");

        // 2. Circular disc plate (r = 6) with centred hole (r = 1)
        let mut disc_shape = BrepShape {
            tol: 1e-6,
            max_tol: 1e-4,
            vertices: vec![
                Vertex { p: [6.0, 0.0, 0.0], tol: 1e-6 },
                Vertex { p: [1.0, 0.0, 0.0], tol: 1e-6 },
            ],
            curves: vec![
                Curve::Circle {
                    frame: make_frame([0.0; 3], [0.0, 0.0, 1.0], Some([1.0, 0.0, 0.0])),
                    radius: 6.0,
                },
                Curve::Circle {
                    frame: make_frame([0.0; 3], [0.0, 0.0, 1.0], Some([1.0, 0.0, 0.0])),
                    radius: 1.0,
                },
            ],
            surfaces: vec![plane],
            edges: vec![
                Edge { curve: 0, t0: 0.0, t1: TWO_PI, v0: 0, v1: 0, tol: 1e-6 },
                Edge { curve: 1, t0: 0.0, t1: TWO_PI, v0: 1, v1: 1, tol: 1e-6 },
            ],
            coedges: vec![
                Coedge {
                    edge: 0,
                    reversed: false,
                    pcurve: PCurve::Circle { c: [0.0, 0.0], r: 6.0, phase: 0.0, dir: 1 },
                },
                Coedge {
                    edge: 1,
                    reversed: true,
                    pcurve: PCurve::Circle { c: [0.0, 0.0], r: 1.0, phase: 0.0, dir: 1 },
                },
            ],
            loops: vec![
                Loop { coedges: vec![0], outer: true },
                Loop { coedges: vec![1], outer: false },
            ],
            faces: vec![Face {
                surface: 0,
                loops: vec![0, 1],
                reversed: false,
                label: "disc".to_string(),
                role: "cap".to_string(),
            }],
            shells: vec![Shell { faces: vec![0] }],
        };
        let disc_far = iso_far_edges(&disc_shape);
        assert!(disc_far.contains(&0));
        assert!(!disc_far.contains(&1));
        let mut disc_counts = BTreeMap::from([(0, 48), (1, 16)]);
        for (e, c) in iso_hole_raises(&disc_shape, &disc_counts) {
            disc_counts.insert(e, c);
        }
        let mut disc_host = SimpleHost::new(std::mem::replace(&mut disc_shape, BrepShape {
            tol: 1e-6, max_tol: 1e-4, vertices: vec![], curves: vec![], surfaces: vec![],
            edges: vec![], coedges: vec![], loops: vec![], faces: vec![], shells: vec![],
        }), disc_counts);
        let disc_iso = iso_quadric_face(&mut disc_host, 0).expect("holed circular disc");
        assert!(disc_iso.triangles.is_empty());
        assert!(!disc_iso.quads.is_empty());
        assert!(disc_iso.row_quads > 48);
        assert!(min_quad_sj(&disc_host, &disc_iso.quads) >= STRIP_MIN_SINE - 1e-6);
    }

    #[test]
    fn iso_quadric_face_cylinder_cone_sphere_and_torus() {
        let frame = make_frame([0.0; 3], [0.0, 0.0, 1.0], Some([1.0, 0.0, 0.0]));

        // 1. Cylinder (r = 2, u in [0, 2pi], v in [0, 6]) with hole at (pi, 3)
        let cyl = Surface::Cylinder { frame, radius: 2.0 };
        let cyl_shape = build_uv_rect_face(cyl, 0.0, TWO_PI, 0.0, 6.0, false, false, &[(PI, 3.0, 0.25)]);
        let mut cyl_counts = BTreeMap::from([(0, 24), (1, 12), (2, 24), (3, 12), (4, 8)]);
        for (e, c) in iso_hole_raises(&cyl_shape, &cyl_counts) {
            cyl_counts.insert(e, c);
        }
        let mut cyl_host = SurfaceSampleHost::new(cyl_shape, cyl_counts);
        let cyl_iso = iso_quadric_face(&mut cyl_host, 0).expect("holed cylinder");
        assert!(cyl_iso.triangles.is_empty());
        assert!(!cyl_iso.quads.is_empty());
        assert!(cyl_iso.row_quads >= 12);
        assert!(min_quad_sj(&cyl_host, &cyl_iso.quads) > 0.25);

        // 2. Cone (r0 = 3, half_angle = -0.35 so radius shrinks toward apex at v = 3 / sin(0.35) ~ 8.75)
        // Outer rectangle u in [0, 2pi], v in [0, v_apex], top edge is degenerate apex pole!
        let half_angle = -0.35;
        let v_apex = -3.0 / sin(half_angle);
        let cone = Surface::Cone {
            frame,
            radius: 3.0,
            half_angle,
        };
        let cone_shape = build_uv_rect_face(
            cone,
            0.0,
            TWO_PI,
            0.0,
            v_apex,
            false,
            true,
            &[(PI, 2.5, 0.18)],
        );
        let mut cone_counts = BTreeMap::from([(0, 24), (1, 16), (3, 16), (4, 8)]);
        for (e, c) in iso_hole_raises(&cone_shape, &cone_counts) {
            cone_counts.insert(e, c);
        }
        let mut cone_host = SurfaceSampleHost::new(cone_shape, cone_counts);
        let cone_iso = iso_quadric_face(&mut cone_host, 0).expect("holed cone");
        assert_eq!(cone_iso.triangles.len(), 24, "apex pole row emits 24 triangles");
        assert!(!cone_iso.quads.is_empty());
        assert!(min_quad_sj(&cone_host, &cone_iso.quads) > 0.25);

        // 3. Sphere (r = 3, u in [0, 2pi], v in [-pi/2, pi/2], both poles degenerate) with equatorial hole
        let sphere = Surface::Sphere { frame, radius: 3.0 };
        let sph_shape = build_uv_rect_face(
            sphere,
            0.0,
            TWO_PI,
            -HALF_PI,
            HALF_PI,
            true,
            true,
            &[(PI, 0.0, 0.18)],
        );
        let mut sph_counts = BTreeMap::from([(1, 16), (3, 16), (4, 8)]);
        for (e, c) in iso_hole_raises(&sph_shape, &sph_counts) {
            sph_counts.insert(e, c);
        }
        let mut sph_host = SurfaceSampleHost::new(sph_shape, sph_counts);
        let sph_iso = iso_quadric_face(&mut sph_host, 0).expect("holed sphere");
        assert!(
            sph_iso.triangles.len() >= 20 && sph_iso.triangles.len() % 2 == 0,
            "both sphere poles emit triangles, got {}",
            sph_iso.triangles.len()
        );
        assert!(!sph_iso.quads.is_empty());
        assert!(min_quad_sj(&sph_host, &sph_iso.quads) > 0.25);

        // 4. Torus (major = 4, minor = 1.2, u in [0, 2pi], v in [-pi, pi]) with hole on outer equator (v = 0)
        let torus = Surface::Torus {
            frame,
            major: 4.0,
            minor: 1.2,
        };
        let tor_shape = build_uv_rect_face(
            torus,
            0.0,
            TWO_PI,
            -PI,
            PI,
            false,
            false,
            &[(PI, 0.0, 0.15)],
        );
        let mut tor_counts = BTreeMap::from([(0, 32), (1, 16), (2, 32), (3, 16), (4, 8)]);
        for (e, c) in iso_hole_raises(&tor_shape, &tor_counts) {
            tor_counts.insert(e, c);
        }
        let mut tor_host = SurfaceSampleHost::new(tor_shape, tor_counts);
        let tor_iso = iso_quadric_face(&mut tor_host, 0).expect("holed torus");
        assert!(tor_iso.triangles.is_empty());
        assert!(!tor_iso.quads.is_empty());
        assert!(min_quad_sj(&tor_host, &tor_iso.quads) > 0.25);
    }

    #[test]
    fn iso_quadric_face_refuses_holeless_non_cylinder_overlapping_blocks_and_near_pole_holes() {
        let frame = make_frame([0.0; 3], [0.0, 0.0, 1.0], Some([1.0, 0.0, 0.0]));

        // Holeless sphere -> iso-surface-not-developable
        let sphere = Surface::Sphere { frame, radius: 2.0 };
        let no_hole = build_uv_rect_face(sphere.clone(), 0.0, TWO_PI, -HALF_PI, HALF_PI, true, true, &[]);
        let mut host = SurfaceSampleHost::new(no_hole, BTreeMap::from([(1, 12), (3, 12)]));
        assert_eq!(
            iso_quadric_face(&mut host, 0).unwrap_err(),
            "iso-surface-not-developable"
        );

        // Sphere with hole right next to pole -> iso-hole-near-pole
        let polar = build_uv_rect_face(
            sphere,
            0.0,
            TWO_PI,
            -HALF_PI,
            HALF_PI,
            true,
            true,
            &[(PI, HALF_PI - 0.05, 0.02)],
        );
        let mut polar_host = SurfaceSampleHost::new(polar, BTreeMap::from([(1, 16), (3, 16), (4, 8)]));
        assert_eq!(
            iso_quadric_face(&mut polar_host, 0).unwrap_err(),
            "iso-hole-near-pole"
        );

        // Plate with two close holes -> iso-hole-blocks-overlap
        let plane = Surface::Plane { frame };
        let overlap = build_uv_rect_face(
            plane,
            0.0,
            10.0,
            0.0,
            10.0,
            false,
            false,
            &[(4.6, 5.0, 0.3), (5.4, 5.0, 0.3)],
        );
        let counts = BTreeMap::from([(0, 10), (1, 10), (2, 10), (3, 10), (4, 16), (5, 16)]);
        let mut ov_host = SimpleHost::new(overlap, counts);
        assert_eq!(
            iso_quadric_face(&mut ov_host, 0).unwrap_err(),
            "iso-hole-blocks-overlap"
        );
    }

    #[test]
    fn iso_quadric_face_holeless_oblique_cylinder_uses_ruled_grid_and_trimmed_band() {
        let frame = make_frame([0.0; 3], [0.0, 0.0, 1.0], Some([1.0, 0.0, 0.0]));
        let cyl = Surface::Cylinder { frame, radius: 1.5 };

        // Oblique 4-sided cylinder patch: bottom v=0, top slanted v = 3 + 0.4 * u / pi (not a UV rectangle).
        let corners = [[0.0, 0.0], [PI, 0.0], [PI, 3.4], [0.0, 3.0]];
        let vertices: Vec<Vertex> = corners
            .iter()
            .map(|&[u, v]| Vertex {
                p: surface_point(&cyl, u, v),
                tol: 1e-6,
            })
            .collect();
        let mut curves = Vec::new();
        let mut edges = Vec::new();
        let mut coedges = Vec::new();
        for k in 0..4 {
            let a = corners[k];
            let b = corners[(k + 1) % 4];
            let pa = surface_point(&cyl, a[0], a[1]);
            let pb = surface_point(&cyl, b[0], b[1]);
            curves.push(Curve::Line {
                o: pa,
                d: [pb[0] - pa[0], pb[1] - pa[1], pb[2] - pa[2]],
            });
            edges.push(Edge {
                curve: k as i32,
                t0: 0.0,
                t1: 1.0,
                v0: k,
                v1: (k + 1) % 4,
                tol: 1e-6,
            });
            coedges.push(Coedge {
                edge: k,
                reversed: false,
                pcurve: PCurve::Line {
                    o: a,
                    d: [b[0] - a[0], b[1] - a[1]],
                },
            });
        }
        let shape = BrepShape {
            tol: 1e-6,
            max_tol: 1e-4,
            vertices,
            curves,
            surfaces: vec![cyl.clone()],
            edges,
            coedges,
            loops: vec![Loop {
                coedges: vec![0, 1, 2, 3],
                outer: true,
            }],
            faces: vec![Face {
                surface: 0,
                loops: vec![0],
                reversed: false,
                label: "oblique-cyl".to_string(),
                role: "wall".to_string(),
            }],
            shells: vec![Shell { faces: vec![0] }],
        };

        // 1. iso_opposing_edge_pairs detects opposite sides of a holeless non-grid cylinder
        assert_eq!(iso_opposing_edge_pairs(&shape), vec![(0, 2), (1, 3)]);

        // 2. Equal opposite counts -> ruled_grid emits a 6 x 4 = 24 quad transfinite lattice
        let mut ruled_host =
            SurfaceSampleHost::new(shape.clone(), BTreeMap::from([(0, 6), (1, 4), (2, 6), (3, 4)]));
        let ruled = iso_quadric_face(&mut ruled_host, 0).expect("ruled grid on oblique cylinder");
        assert_eq!(ruled.quads.len(), 24);
        assert!(ruled.triangles.is_empty());
        assert_eq!(ruled.row_quads, 0);
        assert!(min_quad_sj(&ruled_host, &ruled.quads) > 0.7);

        // 3. Twelve-sided convex patch on cylinder (not 4-sided -> ruled_grid skips -> trimmed_band)
        const NGON: usize = 12;
        let hex_uv: Vec<P2> = (0..NGON)
            .map(|k| {
                let a = (k as f64) * TWO_PI / (NGON as f64);
                [PI * 0.5 + 0.45 * cos(a), 1.5 + 0.45 * sin(a)]
            })
            .collect();
        let hex_verts: Vec<Vertex> = hex_uv
            .iter()
            .map(|&[u, v]| Vertex {
                p: surface_point(&cyl, u, v),
                tol: 1e-6,
            })
            .collect();
        let mut h_curves = Vec::new();
        let mut h_edges = Vec::new();
        let mut h_coedges = Vec::new();
        for k in 0..NGON {
            let a = hex_uv[k];
            let b = hex_uv[(k + 1) % NGON];
            let pa = surface_point(&cyl, a[0], a[1]);
            let pb = surface_point(&cyl, b[0], b[1]);
            h_curves.push(Curve::Line {
                o: pa,
                d: [pb[0] - pa[0], pb[1] - pa[1], pb[2] - pa[2]],
            });
            h_edges.push(Edge {
                curve: k as i32,
                t0: 0.0,
                t1: 1.0,
                v0: k,
                v1: (k + 1) % NGON,
                tol: 1e-6,
            });
            h_coedges.push(Coedge {
                edge: k,
                reversed: false,
                pcurve: PCurve::Line {
                    o: a,
                    d: [b[0] - a[0], b[1] - a[1]],
                },
            });
        }
        let hex_shape = BrepShape {
            tol: 1e-6,
            max_tol: 1e-4,
            vertices: hex_verts,
            curves: h_curves,
            surfaces: vec![cyl],
            edges: h_edges,
            coedges: h_coedges,
            loops: vec![Loop {
                coedges: (0..NGON).collect(),
                outer: true,
            }],
            faces: vec![Face {
                surface: 0,
                loops: vec![0],
                reversed: false,
                label: "ngon-cyl".to_string(),
                role: "wall".to_string(),
            }],
            shells: vec![Shell { faces: vec![0] }],
        };
        let hex_counts: BTreeMap<usize, usize> = (0..NGON).map(|e| (e, 1)).collect();
        let mut band_host = SurfaceSampleHost::new(hex_shape, hex_counts);
        let band = iso_quadric_face(&mut band_host, 0).expect("trimmed band on 12-gon cylinder");
        assert!(band.triangles.is_empty());
        assert_eq!(band.row_quads, NGON);
        assert!(band.quads.len() > NGON);
        let band_sj = min_quad_sj(&band_host, &band.quads);
        assert!(band_sj > 0.0, "trimmed band produced folded quad: SJ={band_sj}");
    }
}
