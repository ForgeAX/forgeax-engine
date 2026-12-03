//! Full-contract 2D region operations (`union`, `difference`, `intersection`, `xor`,
//! `offset`, `stroke`), canonical little-endian f64 region codec, and per-edge provenance
//! matching `packages/modeling/src/compute/region-ts.ts` and `packages/modeling/src/region2d.ts`.
//!
//! Every operation runs through one planar arrangement: input edges are split at their
//! intersections using exact `orient2d` predicates, welded within `tolerance`, and each
//! undirected piece keeps the orientation whose left side lies inside the result (decided
//! by per-operand winding numbers just beside the piece), so coincident edges and touching
//! outlines require no special cases.

use std::cmp::Ordering;
use std::collections::BTreeMap;
use std::f64::consts::PI;
use std::fmt::Write as _;

use crate::dmath::{atan2, cos, sin};
use crate::ops::bevel_full::BevelError;
use crate::ops::remesh_query::orient2d;
use crate::solve::sparse_full::WorkBudget;

/// A 2D point `[x, y]`.
pub type Point2 = [f64; 2];

/// A 2D shape: one counter-clockwise outline and clockwise holes (any input order is normalized).
#[derive(Debug, Clone, PartialEq)]
pub struct Shape2 {
    pub outer: Vec<Point2>,
    pub holes: Vec<Vec<Point2>>,
}

impl Shape2 {
    pub fn new(outer: Vec<Point2>) -> Self {
        Self {
            outer,
            holes: Vec::new(),
        }
    }

    pub fn with_holes(outer: Vec<Point2>, holes: Vec<Vec<Point2>>) -> Self {
        Self { outer, holes }
    }
}

/// A 2D region: disjoint shapes, each an outline with holes.
pub type Region2 = Vec<Shape2>;

/// 2D region operations: booleans of two regions, or offset/stroke of one.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum RegionOp {
    Union = 0,
    Difference = 1,
    Intersection = 2,
    Xor = 3,
    Offset = 4,
    Stroke = 5,
}

impl RegionOp {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Union => "union",
            Self::Difference => "difference",
            Self::Intersection => "intersection",
            Self::Xor => "xor",
            Self::Offset => "offset",
            Self::Stroke => "stroke",
        }
    }

    pub fn from_str_name(name: &str) -> Option<Self> {
        match name {
            "union" => Some(Self::Union),
            "difference" => Some(Self::Difference),
            "intersection" => Some(Self::Intersection),
            "xor" => Some(Self::Xor),
            "offset" => Some(Self::Offset),
            "stroke" => Some(Self::Stroke),
            _ => None,
        }
    }

    pub fn from_u8(v: u8) -> Option<Self> {
        match v {
            0 => Some(Self::Union),
            1 => Some(Self::Difference),
            2 => Some(Self::Intersection),
            3 => Some(Self::Xor),
            4 => Some(Self::Offset),
            5 => Some(Self::Stroke),
            _ => None,
        }
    }

    pub fn is_binary(self) -> bool {
        !matches!(self, Self::Offset | Self::Stroke)
    }
}

/// Corner join style where neighbouring offsets diverge.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum JoinStyle {
    Round = 0,
    Miter = 1,
    Bevel = 2,
}

impl JoinStyle {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Round => "round",
            Self::Miter => "miter",
            Self::Bevel => "bevel",
        }
    }

    pub fn from_str_name(name: &str) -> Option<Self> {
        match name {
            "round" => Some(Self::Round),
            "miter" => Some(Self::Miter),
            "bevel" => Some(Self::Bevel),
            _ => None,
        }
    }

    pub fn from_u8(v: u8) -> Option<Self> {
        match v {
            0 => Some(Self::Round),
            1 => Some(Self::Miter),
            2 => Some(Self::Bevel),
            _ => None,
        }
    }
}

/// End cap style for strokes and 180-degree offset spikes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum CapStyle {
    Round = 0,
    Butt = 1,
    Square = 2,
}

impl CapStyle {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Round => "round",
            Self::Butt => "butt",
            Self::Square => "square",
        }
    }

    pub fn from_str_name(name: &str) -> Option<Self> {
        match name {
            "round" => Some(Self::Round),
            "butt" => Some(Self::Butt),
            "square" => Some(Self::Square),
            _ => None,
        }
    }

    pub fn from_u8(v: u8) -> Option<Self> {
        match v {
            0 => Some(Self::Round),
            1 => Some(Self::Butt),
            2 => Some(Self::Square),
            _ => None,
        }
    }
}

/// Parameters for the `region` compute job matching `RegionJobParams`.
#[derive(Debug, Clone)]
pub struct RegionJobParams {
    pub operation: RegionOp,
    /// Weld distance in region units (default in TS caller: `1e-6`).
    pub tolerance: f64,
    /// Offset distance (outward > 0) or stroke half-width.
    pub delta: Option<f64>,
    /// Corner join style (default: `JoinStyle::Round`).
    pub join: Option<JoinStyle>,
    /// Cap style for stroke ends and spikes (default: `CapStyle::Round`).
    pub cap: Option<CapStyle>,
    /// Miter length over offset distance (default: `2.0`).
    pub miter_limit: Option<f64>,
    /// Largest chord error of round joins and caps (default: `0.005 * |delta|`).
    pub arc_tolerance: Option<f64>,
}

impl RegionJobParams {
    pub fn binary(operation: RegionOp, tolerance: f64) -> Self {
        Self {
            operation,
            tolerance,
            delta: None,
            join: None,
            cap: None,
            miter_limit: None,
            arc_tolerance: None,
        }
    }

    pub fn offset(delta: f64, tolerance: f64) -> Self {
        Self {
            operation: RegionOp::Offset,
            tolerance,
            delta: Some(delta),
            join: None,
            cap: None,
            miter_limit: None,
            arc_tolerance: None,
        }
    }

    pub fn stroke(half_width: f64, tolerance: f64) -> Self {
        Self {
            operation: RegionOp::Stroke,
            tolerance,
            delta: Some(half_width),
            join: None,
            cap: None,
            miter_limit: None,
            arc_tolerance: None,
        }
    }
}

/// Per output ring (shapes in order, outline first): for each edge the input operand,
/// the ring of that operand (outlines and holes in input order), and its edge index
/// (`-1` for edges created by an offset join or cap).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EdgeProvenance {
    pub operand: Vec<u8>,
    pub ring: Vec<i32>,
    pub edge: Vec<i32>,
}

/// Metrics returned by the `region` compute job.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RegionMetrics {
    pub segments: usize,
    pub intersections: usize,
    pub vertices: usize,
    pub edges: usize,
    pub shapes: usize,
}

/// Output of `run_region`: canonical f64 region bytes, parsed shapes, per-ring provenance,
/// metrics, and work units spent.
#[derive(Debug, Clone)]
pub struct RegionJobOutput {
    pub output_bytes: Vec<u8>,
    pub region: Region2,
    pub provenance: Vec<EdgeProvenance>,
    pub metrics: RegionMetrics,
    pub work_units: f64,
}

impl RegionJobOutput {
    pub fn provenance_json(&self) -> String {
        provenance_to_json(&self.provenance)
    }

    pub fn metrics_json(&self) -> String {
        metrics_to_json(&self.metrics)
    }
}

// ---- Formatting and error helpers ----------------------------------------------

#[inline]
fn fmt_f64(v: f64) -> String {
    if !v.is_finite() {
        "null".to_string()
    } else if v == 0.0 {
        "0".to_string()
    } else {
        format!("{v}")
    }
}

#[inline]
fn fmt_point2(p: Point2) -> String {
    format!("[{},{}]", fmt_f64(p[0]), fmt_f64(p[1]))
}

fn invalid_argument(message: impl Into<String>, detail_json: String) -> BevelError {
    BevelError {
        code: "model-invalid-argument",
        message: message.into(),
        detail_json,
        hint: None,
    }
}

fn degenerate_geometry(message: impl Into<String>, detail_json: String) -> BevelError {
    BevelError {
        code: "model-degenerate",
        message: message.into(),
        detail_json,
        hint: None,
    }
}

/// Compare finite `f64` values treating `-0.0 == +0.0` (matching JS `a - b`).
#[inline]
fn cmp_f64(a: f64, b: f64) -> Ordering {
    a.partial_cmp(&b).unwrap_or(Ordering::Equal)
}

/// Serialize `EdgeProvenance` slices to JSON matching the TS `EdgeProvenance[]` structure.
pub fn provenance_to_json(provenance: &[EdgeProvenance]) -> String {
    let mut out = String::from("[");
    for (idx, p) in provenance.iter().enumerate() {
        if idx > 0 {
            out.push(',');
        }
        out.push_str("{\"operand\":[");
        for (i, &v) in p.operand.iter().enumerate() {
            if i > 0 {
                out.push(',');
            }
            let _ = write!(out, "{v}");
        }
        out.push_str("],\"ring\":[");
        for (i, &v) in p.ring.iter().enumerate() {
            if i > 0 {
                out.push(',');
            }
            let _ = write!(out, "{v}");
        }
        out.push_str("],\"edge\":[");
        for (i, &v) in p.edge.iter().enumerate() {
            if i > 0 {
                out.push(',');
            }
            let _ = write!(out, "{v}");
        }
        out.push_str("]}");
    }
    out.push(']');
    out
}

/// Serialize `RegionMetrics` to JSON matching the TS `metrics` record.
pub fn metrics_to_json(metrics: &RegionMetrics) -> String {
    format!(
        "{{\"segments\":{},\"intersections\":{},\"vertices\":{},\"edges\":{},\"shapes\":{}}}",
        metrics.segments, metrics.intersections, metrics.vertices, metrics.edges, metrics.shapes
    )
}

// ---- Canonical little-endian f64 region codec ----------------------------------

/// Canonical bytes of a region: little-endian f64 shape count, then per shape ring count
/// and rings (point count followed by x, y pairs). Matches `encodeRegion` bit-for-bit.
pub fn encode_region(region: &[Shape2]) -> Vec<u8> {
    let mut total_f64 = 1usize;
    for shape in region {
        total_f64 += 1;
        total_f64 += 1 + shape.outer.len() * 2;
        for hole in &shape.holes {
            total_f64 += 1 + hole.len() * 2;
        }
    }
    let mut out = Vec::with_capacity(total_f64 * 8);
    out.extend_from_slice(&(region.len() as f64).to_le_bytes());
    for shape in region {
        let ring_count = 1 + shape.holes.len();
        out.extend_from_slice(&(ring_count as f64).to_le_bytes());
        out.extend_from_slice(&(shape.outer.len() as f64).to_le_bytes());
        for p in &shape.outer {
            out.extend_from_slice(&p[0].to_le_bytes());
            out.extend_from_slice(&p[1].to_le_bytes());
        }
        for hole in &shape.holes {
            out.extend_from_slice(&(hole.len() as f64).to_le_bytes());
            for p in hole {
                out.extend_from_slice(&p[0].to_le_bytes());
                out.extend_from_slice(&p[1].to_le_bytes());
            }
        }
    }
    out
}

/// Decode canonical region bytes produced by `encode_region` / TS `encodeRegion`.
pub fn decode_region(bytes: &[u8]) -> Result<Region2, BevelError> {
    let bad = || {
        invalid_argument(
            "region bytes come from encodeRegion",
            format!("{{\"bytes\":{}}}", bytes.len()),
        )
    };
    if bytes.len() % 8 != 0 {
        return Err(bad());
    }
    let count = bytes.len() / 8;
    let mut at = 0usize;
    let next = |at: &mut usize| -> Option<f64> {
        if *at >= count {
            return None;
        }
        let off = *at * 8;
        *at += 1;
        let arr: [u8; 8] = bytes[off..off + 8].try_into().ok()?;
        Some(f64::from_le_bytes(arr))
    };
    let counted = |at: &mut usize| -> Option<usize> {
        let n = next(at)?;
        if n.is_finite() && n.fract() == 0.0 && n >= 0.0 && n <= count as f64 {
            Some(n as usize)
        } else {
            None
        }
    };
    let shapes = counted(&mut at).ok_or_else(bad)?;
    let mut region = Vec::with_capacity(shapes);
    for _ in 0..shapes {
        let rings = counted(&mut at).ok_or_else(bad)?;
        if rings < 1 {
            return Err(bad());
        }
        let mut parsed: Vec<Vec<Point2>> = Vec::with_capacity(rings);
        for _ in 0..rings {
            let n = counted(&mut at).ok_or_else(bad)?;
            // Guard against excessive allocation if the buffer doesn't actually contain 2*n values.
            if n.saturating_mul(2) > count - at {
                return Err(bad());
            }
            let mut ring = Vec::with_capacity(n);
            for _ in 0..n {
                let x = next(&mut at).ok_or_else(bad)?;
                let y = next(&mut at).ok_or_else(bad)?;
                ring.push([x, y]);
            }
            parsed.push(ring);
        }
        let mut iter = parsed.into_iter();
        let outer = iter.next().ok_or_else(bad)?;
        let holes: Vec<Vec<Point2>> = iter.collect();
        region.push(Shape2 { outer, holes });
    }
    if at != count {
        return Err(bad());
    }
    Ok(region)
}

// ---- Polygon & region utility queries ------------------------------------------

/// Unscaled signed shoelace sum (`2 * signed_area`), matching `polygon2d.ts`.
pub fn twice_signed_area(ring: &[Point2]) -> f64 {
    let n = ring.len();
    let mut sum = 0.0;
    for i in 0..n {
        let a = ring[i];
        let b = ring[(i + 1) % n];
        sum += a[0] * b[1] - b[0] * a[1];
    }
    sum
}

/// Signed area of a 2D ring (positive for counter-clockwise, negative for clockwise).
pub fn signed_area(ring: &[Point2]) -> f64 {
    twice_signed_area(ring) / 2.0
}

/// Signed area of a region: outlines count positive, holes negative.
pub fn region_area(region: &[Shape2]) -> f64 {
    let mut total = 0.0;
    for shape in region {
        total += signed_area(&shape.outer).abs();
        for hole in &shape.holes {
            total -= signed_area(hole).abs();
        }
    }
    total
}

fn ring_winding(ring: &[Point2], q: Point2) -> i32 {
    let n = ring.len();
    let mut w = 0i32;
    for i in 0..n {
        let a = ring[i];
        let b = ring[(i + 1) % n];
        if a[1] <= q[1] {
            if b[1] > q[1] && orient2d(a[0], a[1], b[0], b[1], q[0], q[1]) > 0.0 {
                w += 1;
            }
        } else if b[1] <= q[1] && orient2d(a[0], a[1], b[0], b[1], q[0], q[1]) < 0.0 {
            w -= 1;
        }
    }
    w
}

/// Whether `p` lies inside the region (boundary points are unspecified).
pub fn region_contains(region: &[Shape2], p: Point2) -> bool {
    for shape in region {
        if ring_winding(&shape.outer, p) == 0 {
            continue;
        }
        if shape.holes.iter().all(|hole| ring_winding(hole, p) == 0) {
            return true;
        }
    }
    false
}

/// `[minX, minY, maxX, maxY]`, or `None` for an empty region.
pub fn region_bounds(region: &[Shape2]) -> Option<[f64; 4]> {
    let mut out = [
        f64::INFINITY,
        f64::INFINITY,
        f64::NEG_INFINITY,
        f64::NEG_INFINITY,
    ];
    for shape in region {
        for p in &shape.outer {
            if p[0] < out[0] {
                out[0] = p[0];
            }
            if p[1] < out[1] {
                out[1] = p[1];
            }
            if p[0] > out[2] {
                out[2] = p[0];
            }
            if p[1] > out[3] {
                out[3] = p[1];
            }
        }
    }
    if out[0] == f64::INFINITY {
        None
    } else {
        Some(out)
    }
}

/// Scale by `[sx, sy]`, rotate by `rotate_deg` degrees CCW, then translate by `[tx, ty]`;
/// a mirroring scale (`sx * sy < 0`) reverses each ring so outlines stay CCW.
pub fn region_transform(
    region: &[Shape2],
    scale: [f64; 2],
    rotate_deg: f64,
    translate: Point2,
) -> Region2 {
    let [sx, sy] = scale;
    let a = (rotate_deg * PI) / 180.0;
    let c = cos(a);
    let s = sin(a);
    let [tx, ty] = translate;
    let mirror = sx * sy < 0.0;
    let map_ring = |ring: &[Point2]| -> Vec<Point2> {
        let mut out: Vec<Point2> = ring
            .iter()
            .map(|&[x, y]| {
                let px = x * sx;
                let py = y * sy;
                [px * c - py * s + tx, px * s + py * c + ty]
            })
            .collect();
        if mirror {
            out.reverse();
        }
        out
    };
    region
        .iter()
        .map(|shape| Shape2 {
            outer: map_ring(&shape.outer),
            holes: shape.holes.iter().map(|h| map_ring(h)).collect(),
        })
        .collect()
}

/// Validate open stroke polylines matching `region2d.stroke` precondition.
pub fn validate_stroke_polylines(lines: &[&[Point2]]) -> Result<(), BevelError> {
    for line in lines {
        if line.len() < 2 {
            return Err(invalid_argument(
                "every stroke polyline has at least 2 points",
                format!("{{\"count\":{}}}", line.len()),
            ));
        }
    }
    Ok(())
}

// ---- Ring normalization & segment extraction -----------------------------------

/// Drop repeated and closing points; orient counter-clockwise when `ccw`, else clockwise.
fn clean_ring(ring: &[Point2], ccw: bool) -> Vec<Point2> {
    let mut out: Vec<Point2> = Vec::with_capacity(ring.len());
    for &p in ring {
        if let Some(&last) = out.last() {
            if last[0] == p[0] && last[1] == p[1] {
                continue;
            }
        }
        out.push(p);
    }
    while out.len() > 1 {
        let first = out[0];
        let last = out[out.len() - 1];
        if first[0] != last[0] || first[1] != last[1] {
            break;
        }
        out.pop();
    }
    if out.len() < 3 {
        return Vec::new();
    }
    let area = signed_area(&out);
    if area == 0.0 {
        return Vec::new();
    }
    if (area > 0.0) != ccw {
        out.reverse();
    }
    out
}

#[derive(Debug, Clone, Copy)]
struct Segment {
    a: Point2,
    b: Point2,
    operand: u8,
    ring: i32,
    edge: i32,
}

fn ring_segments(rings: &[Vec<Point2>], operand: u8, out: &mut Vec<Segment>) {
    for (r, ring) in rings.iter().enumerate() {
        let n = ring.len();
        for i in 0..n {
            out.push(Segment {
                a: ring[i],
                b: ring[(i + 1) % n],
                operand,
                ring: r as i32,
                edge: i as i32,
            });
        }
    }
}

/// Every ring of a region, outlines counter-clockwise and holes clockwise.
/// Preserves empty slots so ring indices in provenance match input order.
fn normalized_rings(region: &[Shape2]) -> Vec<Vec<Point2>> {
    let mut rings = Vec::new();
    for shape in region {
        rings.push(clean_ring(&shape.outer, true));
        for hole in &shape.holes {
            rings.push(clean_ring(hole, false));
        }
    }
    rings
}

// ---- Planar arrangement --------------------------------------------------------

#[derive(Debug, Clone, Copy)]
struct Piece {
    u: usize,
    v: usize,
    operand: u8,
    ring: i32,
    edge: i32,
}

struct Arrangement {
    points: Vec<Point2>,
    pieces: Vec<Piece>,
    intersections: usize,
}

struct Welder {
    points: Vec<Point2>,
    cells: BTreeMap<(i128, i128), Vec<usize>>,
    tolerance: f64,
}

impl Welder {
    fn new(tolerance: f64) -> Self {
        Self {
            points: Vec::new(),
            cells: BTreeMap::new(),
            tolerance,
        }
    }

    #[inline]
    fn cell(&self, x: f64, y: f64) -> (i128, i128) {
        (
            (x / self.tolerance).floor() as i128,
            (y / self.tolerance).floor() as i128,
        )
    }

    fn id(&mut self, p: Point2) -> usize {
        let (cx, cy) = self.cell(p[0], p[1]);
        let t2 = self.tolerance * self.tolerance;
        let mut best: Option<usize> = None;
        let mut best_d = f64::INFINITY;
        for dx in -1i128..=1 {
            for dy in -1i128..=1 {
                let key = (cx.saturating_add(dx), cy.saturating_add(dy));
                if let Some(list) = self.cells.get(&key) {
                    for &i in list {
                        let q = self.points[i];
                        let d = (q[0] - p[0]) * (q[0] - p[0]) + (q[1] - p[1]) * (q[1] - p[1]);
                        if d <= t2 && d < best_d {
                            best = Some(i);
                            best_d = d;
                        }
                    }
                }
            }
        }
        if let Some(id) = best {
            return id;
        }
        let id = self.points.len();
        self.points.push(p);
        self.cells.entry((cx, cy)).or_default().push(id);
        id
    }
}

#[derive(Debug, Clone, Copy)]
struct SplitPoint {
    t: f64,
    p: Point2,
}

fn arrange(
    segments: &[Segment],
    tolerance: f64,
    work: &mut WorkBudget,
) -> Result<Arrangement, BevelError> {
    let mut splits: Vec<Vec<SplitPoint>> = vec![Vec::new(); segments.len()];
    let mut order: Vec<(usize, f64, f64)> = segments
        .iter()
        .enumerate()
        .map(|(i, s)| (i, s.a[0].min(s.b[0]), s.a[0].max(s.b[0])))
        .collect();
    order.sort_by(|x, y| cmp_f64(x.1, y.1).then_with(|| x.0.cmp(&y.0)));

    let mut intersections = 0usize;
    let param = |s: &Segment, p: Point2| -> f64 {
        let dx = s.b[0] - s.a[0];
        let dy = s.b[1] - s.a[1];
        ((p[0] - s.a[0]) * dx + (p[1] - s.a[1]) * dy) / (dx * dx + dy * dy)
    };
    let add_split = |splits: &mut [Vec<SplitPoint>], k: usize, p: Point2| {
        let s = &segments[k];
        let t = param(s, p);
        if t > 0.0 && t < 1.0 {
            splits[k].push(SplitPoint { t, p });
        }
    };

    for x in 0..order.len() {
        let (oi, _oi_min, oi_max) = order[x];
        let si = segments[oi];
        let min_yi = si.a[1].min(si.b[1]);
        let max_yi = si.a[1].max(si.b[1]);
        for y in (x + 1)..order.len() {
            let (oj, oj_min, _oj_max) = order[y];
            if oj_min > oi_max + tolerance {
                break;
            }
            work.spend(1.0)?;
            let sj = segments[oj];
            if sj.a[1].min(sj.b[1]) > max_yi + tolerance
                || sj.a[1].max(sj.b[1]) < min_yi - tolerance
            {
                continue;
            }
            let o1 = orient2d(si.a[0], si.a[1], si.b[0], si.b[1], sj.a[0], sj.a[1]);
            let o2 = orient2d(si.a[0], si.a[1], si.b[0], si.b[1], sj.b[0], sj.b[1]);
            let o3 = orient2d(sj.a[0], sj.a[1], sj.b[0], sj.b[1], si.a[0], si.a[1]);
            let o4 = orient2d(sj.a[0], sj.a[1], sj.b[0], sj.b[1], si.b[0], si.b[1]);
            if o1 == 0.0 && o2 == 0.0 {
                add_split(&mut splits, oi, sj.a);
                add_split(&mut splits, oi, sj.b);
                add_split(&mut splits, oj, si.a);
                add_split(&mut splits, oj, si.b);
                continue;
            }
            if (o1 > 0.0 && o2 > 0.0)
                || (o1 < 0.0 && o2 < 0.0)
                || (o3 > 0.0 && o4 > 0.0)
                || (o3 < 0.0 && o4 < 0.0)
            {
                continue;
            }
            if o1 == 0.0 {
                add_split(&mut splits, oi, sj.a);
            }
            if o2 == 0.0 {
                add_split(&mut splits, oi, sj.b);
            }
            if o3 == 0.0 {
                add_split(&mut splits, oj, si.a);
            }
            if o4 == 0.0 {
                add_split(&mut splits, oj, si.b);
            }
            if o1 != 0.0 && o2 != 0.0 && o3 != 0.0 && o4 != 0.0 {
                let t = o3 / (o3 - o4);
                let p = [
                    si.a[0] + t * (si.b[0] - si.a[0]),
                    si.a[1] + t * (si.b[1] - si.a[1]),
                ];
                add_split(&mut splits, oi, p);
                add_split(&mut splits, oj, p);
                intersections += 1;
            }
        }
    }

    let mut welder = Welder::new(tolerance);
    let mut pieces = Vec::new();
    for (k, s) in segments.iter().enumerate() {
        let mut ids = Vec::with_capacity(splits[k].len() + 2);
        ids.push(welder.id(s.a));
        splits[k].sort_by(|p, q| cmp_f64(p.t, q.t));
        for split in &splits[k] {
            ids.push(welder.id(split.p));
        }
        ids.push(welder.id(s.b));
        for pair in ids.windows(2) {
            let u = pair[0];
            let v = pair[1];
            if u != v {
                pieces.push(Piece {
                    u,
                    v,
                    operand: s.operand,
                    ring: s.ring,
                    edge: s.edge,
                });
            }
        }
    }

    Ok(Arrangement {
        points: welder.points,
        pieces,
        intersections,
    })
}

/// Winding numbers of `q` per operand (Sunday's crossing rule, exact orientation).
fn winding_at(q: Point2, points: &[Point2], pieces: &[Piece], operands: usize) -> [i32; 2] {
    let mut w = [0i32; 2];
    debug_assert!(operands <= 2);
    for piece in pieces {
        let a = points[piece.u];
        let b = points[piece.v];
        if a[1] <= q[1] {
            if b[1] > q[1] && orient2d(a[0], a[1], b[0], b[1], q[0], q[1]) > 0.0 {
                w[piece.operand as usize] += 1;
            }
        } else if b[1] <= q[1] && orient2d(a[0], a[1], b[0], b[1], q[0], q[1]) < 0.0 {
            w[piece.operand as usize] -= 1;
        }
    }
    w
}

#[inline]
fn is_inside(operation: RegionOp, w: [i32; 2]) -> bool {
    match operation {
        RegionOp::Union => w[0] > 0 || w[1] > 0,
        RegionOp::Intersection => w[0] > 0 && w[1] > 0,
        RegionOp::Difference => w[0] > 0 && !(w[1] > 0),
        RegionOp::Xor => (w[0] > 0) != (w[1] > 0),
        RegionOp::Offset | RegionOp::Stroke => w[0] > 0,
    }
}

#[derive(Debug, Clone, Copy)]
struct Directed {
    u: usize,
    v: usize,
    source: Piece,
}

/// Pieces of the result boundary, directed with the inside on the left.
fn classify(
    arrangement: &Arrangement,
    operands: usize,
    operation: RegionOp,
    tolerance: f64,
    work: &mut WorkBudget,
) -> Result<Vec<Directed>, BevelError> {
    let points = &arrangement.points;
    let pieces = &arrangement.pieces;
    // Preserve exact first-insertion order (matching JS Map iteration) deterministically.
    let mut group_index: BTreeMap<(usize, usize), usize> = BTreeMap::new();
    let mut groups: Vec<Vec<Piece>> = Vec::new();
    for &piece in pieces {
        let key = if piece.u < piece.v {
            (piece.u, piece.v)
        } else {
            (piece.v, piece.u)
        };
        if let Some(&idx) = group_index.get(&key) {
            groups[idx].push(piece);
        } else {
            let idx = groups.len();
            group_index.insert(key, idx);
            groups.push(vec![piece]);
        }
    }

    let mut out = Vec::new();
    for group in &groups {
        work.spend(pieces.len() as f64)?;
        let first = group[0];
        let u = first.u.min(first.v);
        let v = first.u.max(first.v);
        let a = points[u];
        let b = points[v];
        let dx = b[0] - a[0];
        let dy = b[1] - a[1];
        let len = (dx * dx + dy * dy).sqrt();
        let eps = (tolerance / 4.0).min(len / 4.0);
        let right = [
            (a[0] + b[0]) / 2.0 + (dy / len) * eps,
            (a[1] + b[1]) / 2.0 - (dx / len) * eps,
        ];
        let w_right = winding_at(right, points, pieces, operands);
        let mut w_left = w_right;
        for piece in group {
            let delta = if piece.u == u { 1 } else { -1 };
            w_left[piece.operand as usize] += delta;
        }
        let in_left = is_inside(operation, w_left);
        let in_right = is_inside(operation, w_right);
        if in_left == in_right {
            continue;
        }
        let source = group
            .iter()
            .copied()
            .find(|p| (p.u == u) == in_left)
            .unwrap_or_else(|| {
                group
                    .iter()
                    .copied()
                    .reduce(|x, y| if y.operand < x.operand { y } else { x })
                    .unwrap()
            });
        if in_left {
            out.push(Directed { u, v, source });
        } else {
            out.push(Directed {
                u: v,
                v: u,
                source,
            });
        }
    }
    Ok(out)
}

/// Diamond angle of a direction in `[0, 4)`, counter-clockwise from `+x`.
#[inline]
fn pseudo_angle(dx: f64, dy: f64) -> f64 {
    let p = dy / (dx.abs() + dy.abs());
    if dx < 0.0 {
        2.0 - p
    } else if dy < 0.0 {
        4.0 + p
    } else {
        p
    }
}

struct TracedRing {
    points: Vec<Point2>,
    sources: Vec<Piece>,
    area: f64,
}

/// Chain directed pieces into rings, at each vertex turning as far left as possible.
fn trace(points: &[Point2], directed: &[Directed]) -> Vec<TracedRing> {
    let mut outgoing: Vec<Vec<usize>> = vec![Vec::new(); points.len()];
    for (i, d) in directed.iter().enumerate() {
        outgoing[d.u].push(i);
    }
    let mut used = vec![false; directed.len()];
    let mut rings = Vec::new();

    for start in 0..directed.len() {
        if used[start] {
            continue;
        }
        let mut ids = Vec::new();
        let mut current = start;
        loop {
            used[current] = true;
            ids.push(current);
            let d = directed[current];
            if d.v == directed[start].u {
                break;
            }
            let at = points[d.v];
            let from = points[d.u];
            let back = pseudo_angle(from[0] - at[0], from[1] - at[1]);
            let mut best: Option<usize> = None;
            let mut best_turn = f64::INFINITY;
            for &c in &outgoing[d.v] {
                if used[c] {
                    continue;
                }
                let to = points[directed[c].v];
                let mut turn = back - pseudo_angle(to[0] - at[0], to[1] - at[1]);
                if turn <= 0.0 {
                    turn += 4.0;
                }
                if turn < best_turn {
                    best_turn = turn;
                    best = Some(c);
                }
            }
            match best {
                Some(next) => current = next,
                None => break,
            }
        }

        let ring_points: Vec<Point2> = ids.iter().map(|&i| points[directed[i].u]).collect();
        let sources: Vec<Piece> = ids.iter().map(|&i| directed[i].source).collect();
        // Merge collinear runs that come from one source edge.
        let n = ring_points.len();
        let mut kept = Vec::with_capacity(n);
        let mut kept_sources = Vec::with_capacity(n);
        for i in 0..n {
            let prev = ring_points[(i + n - 1) % n];
            let p = ring_points[i];
            let next = ring_points[(i + 1) % n];
            let a = sources[(i + n - 1) % n];
            let b = sources[i];
            let same_source = a.operand == b.operand && a.ring == b.ring && a.edge == b.edge;
            if !(same_source && orient2d(prev[0], prev[1], p[0], p[1], next[0], next[1]) == 0.0) {
                kept.push(p);
                kept_sources.push(b);
            }
        }
        if kept.len() < 3 {
            continue;
        }
        let area = signed_area(&kept);
        if area == 0.0 {
            continue;
        }
        rings.push(TracedRing {
            points: kept,
            sources: kept_sources,
            area,
        });
    }
    rings
}

#[inline]
fn ring_contains(ring: &[Point2], q: Point2) -> bool {
    ring_winding(ring, q) != 0
}

/// Index of the lowest-then-leftmost point in a ring.
fn rotation(ring: &[Point2]) -> usize {
    let mut best = 0usize;
    for i in 1..ring.len() {
        let p = ring[i];
        let q = ring[best];
        if p[1] < q[1] || (p[1] == q[1] && p[0] < q[0]) {
            best = i;
        }
    }
    best
}

fn rotated<T: Clone>(items: &[T], at: usize) -> Vec<T> {
    let mut out = Vec::with_capacity(items.len());
    out.extend_from_slice(&items[at..]);
    out.extend_from_slice(&items[..at]);
    out
}

/// Group traced rings into shapes: holes join the smallest outline around them.
fn assemble(rings: Vec<TracedRing>) -> Result<(Region2, Vec<EdgeProvenance>), BevelError> {
    let mut outers: Vec<TracedRing> = Vec::new();
    let mut holes: Vec<TracedRing> = Vec::new();
    for ring in rings {
        if ring.area > 0.0 {
            outers.push(ring);
        } else if ring.area < 0.0 {
            holes.push(ring);
        }
    }
    outers.sort_by(|a, b| cmp_f64(a.area, b.area));

    let mut members: Vec<Vec<TracedRing>> = (0..outers.len()).map(|_| Vec::new()).collect();
    for hole in holes {
        // A point just inside the material beside the hole's longest edge.
        let mut longest = 0usize;
        let mut longest_len = -1.0_f64;
        let n = hole.points.len();
        for i in 0..n {
            let a = hole.points[i];
            let b = hole.points[(i + 1) % n];
            let len_sq = (b[0] - a[0]) * (b[0] - a[0]) + (b[1] - a[1]) * (b[1] - a[1]);
            if len_sq > longest_len {
                longest_len = len_sq;
                longest = i;
            }
        }
        let a = hole.points[longest];
        let b = hole.points[(longest + 1) % n];
        let len = longest_len.sqrt();
        let eps = len * 1e-6;
        let probe = [
            (a[0] + b[0]) / 2.0 - ((b[1] - a[1]) / len) * eps,
            (a[1] + b[1]) / 2.0 + ((b[0] - a[0]) / len) * eps,
        ];
        let owner = outers.iter().position(|o| ring_contains(&o.points, probe));
        match owner {
            Some(idx) => members[idx].push(hole),
            None => {
                return Err(degenerate_geometry(
                    "every hole of the result lies inside an outline",
                    format!("{{\"hole\":[{},{}]}}", fmt_point2(a), fmt_point2(b)),
                ));
            }
        }
    }

    struct RotatedRing {
        points: Vec<Point2>,
        sources: Vec<Piece>,
    }

    let mut shapes: Vec<Vec<RotatedRing>> = outers
        .into_iter()
        .zip(members)
        .map(|(outer, mut hole_list)| {
            hole_list.sort_by(|x, y| {
                let px = x.points[rotation(&x.points)];
                let py = y.points[rotation(&y.points)];
                cmp_f64(px[1], py[1]).then_with(|| cmp_f64(px[0], py[0]))
            });
            let mut rings_of = Vec::with_capacity(1 + hole_list.len());
            let outer_at = rotation(&outer.points);
            rings_of.push(RotatedRing {
                points: rotated(&outer.points, outer_at),
                sources: rotated(&outer.sources, outer_at),
            });
            for hole in hole_list {
                let at = rotation(&hole.points);
                rings_of.push(RotatedRing {
                    points: rotated(&hole.points, at),
                    sources: rotated(&hole.sources, at),
                });
            }
            rings_of
        })
        .collect();

    shapes.sort_by(|x, y| {
        let px = x[0].points[0];
        let py = y[0].points[0];
        cmp_f64(px[1], py[1]).then_with(|| cmp_f64(px[0], py[0]))
    });

    let mut region = Vec::with_capacity(shapes.len());
    let mut provenance = Vec::new();
    for shape in shapes {
        for r in &shape {
            provenance.push(EdgeProvenance {
                operand: r.sources.iter().map(|s| s.operand).collect(),
                ring: r.sources.iter().map(|s| s.ring).collect(),
                edge: r.sources.iter().map(|s| s.edge).collect(),
            });
        }
        let mut iter = shape.into_iter();
        let outer = iter.next().unwrap();
        let hole_rings: Vec<Vec<Point2>> = iter.map(|h| h.points).collect();
        region.push(Shape2 {
            outer: outer.points,
            holes: hole_rings,
        });
    }
    Ok((region, provenance))
}

// ---- Offset and stroke ---------------------------------------------------------

/// Arc points from angle `a0` sweeping `sweep` (signed) about `c`, exclusive of both ends.
fn arc_between(c: Point2, radius: f64, a0: f64, sweep: f64, chord: f64, out: &mut Vec<Point2>) {
    let ratio = (chord / radius).min(1.0);
    let step = 2.0 * atan2((ratio * (2.0 - ratio)).sqrt(), 1.0 - ratio);
    let n = (sweep.abs() / step).ceil().max(1.0) as usize;
    for k in 1..n {
        let t = a0 + (sweep * (k as f64)) / (n as f64);
        out.push([c[0] + radius * cos(t), c[1] + radius * sin(t)]);
    }
}

/// Raw offset ring: every edge moved `delta` to its right, with a join where neighbouring
/// offsets diverge and a detour through the corner where they overlap; the positive fill
/// of the arrangement removes the overlaps. `edges[k]` is the source edge of segment `k`
/// (`-1` for joins and caps).
fn raw_offset(ring: &[Point2], delta: f64, params: &RegionJobParams) -> (Vec<Point2>, Vec<i32>) {
    let n = ring.len();
    let mut points = Vec::new();
    let mut edges = Vec::new();
    let normal = |i: usize| -> Point2 {
        let a = ring[i % n];
        let b = ring[(i + 1) % n];
        let dx = b[0] - a[0];
        let dy = b[1] - a[1];
        let len = (dx * dx + dy * dy).sqrt();
        [dy / len, -dx / len]
    };
    let chord = params.arc_tolerance.unwrap_or_else(|| delta.abs() * 0.005);
    let r = delta.abs();
    let sign = if delta > 0.0 { 1.0 } else { -1.0 };
    let limit = params.miter_limit.unwrap_or(2.0);
    let join = params.join.unwrap_or(JoinStyle::Round);
    let cap_style = params.cap.unwrap_or(CapStyle::Round);

    for i in 0..n {
        let prev = normal(i + n - 1);
        let next = normal(i);
        let p = ring[i];
        let from = [p[0] + prev[0] * delta, p[1] + prev[1] * delta];
        let to = [p[0] + next[0] * delta, p[1] + next[1] * delta];
        // Edge directions are the normals turned left, so their cross product is the normals'.
        let cross = prev[0] * next[1] - prev[1] * next[0];
        let dot = prev[0] * next[0] + prev[1] * next[1];
        let cap = cross == 0.0 && dot < 0.0;
        points.push(from);
        edges.push(-1);
        if !cap && cross * delta <= 0.0 {
            if cross != 0.0 {
                points.push(p);
                edges.push(-1);
            }
        } else if cap {
            match cap_style {
                CapStyle::Round => {
                    let a0 = atan2(prev[1] * sign, prev[0] * sign);
                    let mut sweep = sign * PI;
                    while sweep > PI {
                        sweep -= 2.0 * PI;
                    }
                    while sweep < -PI {
                        sweep += 2.0 * PI;
                    }
                    let before = points.len();
                    arc_between(p, r, a0, sweep, chord, &mut points);
                    edges.resize(edges.len() + (points.len() - before), -1);
                }
                CapStyle::Square => {
                    let d = [-prev[1], prev[0]];
                    points.push([from[0] + d[0] * r, from[1] + d[1] * r]);
                    edges.push(-1);
                    points.push([to[0] + d[0] * r, to[1] + d[1] * r]);
                    edges.push(-1);
                }
                CapStyle::Butt => {}
            }
        } else {
            match join {
                JoinStyle::Round => {
                    let a0 = atan2(prev[1] * sign, prev[0] * sign);
                    let mut sweep = atan2(next[1] * sign, next[0] * sign) - a0;
                    while sweep > PI {
                        sweep -= 2.0 * PI;
                    }
                    while sweep < -PI {
                        sweep += 2.0 * PI;
                    }
                    let before = points.len();
                    arc_between(p, r, a0, sweep, chord, &mut points);
                    edges.resize(edges.len() + (points.len() - before), -1);
                }
                JoinStyle::Miter => {
                    if 2.0 / (1.0 + dot) <= limit * limit {
                        let k = delta / (1.0 + dot);
                        points.push([p[0] + (prev[0] + next[0]) * k, p[1] + (prev[1] + next[1]) * k]);
                        edges.push(-1);
                    }
                }
                JoinStyle::Bevel => {}
            }
        }
        points.push(to);
        edges.push(i as i32);
    }
    (points, edges)
}

fn offset_sources(rings: &[Vec<Point2>], params: &RegionJobParams, open: bool) -> Vec<Segment> {
    let delta = params.delta.unwrap_or(0.0);
    let mut segments = Vec::new();
    for (r, ring) in rings.iter().enumerate() {
        let n = ring.len();
        let closed: Vec<Point2> = if open {
            let mut c = ring.clone();
            if n > 2 {
                c.extend(ring[1..n - 1].iter().rev().copied());
            }
            c
        } else {
            ring.clone()
        };
        if closed.len() < 2 {
            continue;
        }
        let eff_delta = if open { delta.abs() } else { delta };
        let (raw_points, raw_edges) = raw_offset(&closed, eff_delta, params);
        let m = raw_points.len();
        let n_i32 = n as i32;
        for i in 0..m {
            let a = raw_points[i];
            let b = raw_points[(i + 1) % m];
            if a[0] == b[0] && a[1] == b[1] {
                continue;
            }
            let e = raw_edges[i];
            let edge = if !open || e < n_i32 - 1 {
                e
            } else {
                2 * n_i32 - 3 - e
            };
            segments.push(Segment {
                a,
                b,
                operand: 0,
                ring: r as i32,
                edge,
            });
        }
    }
    segments
}

/// Open polylines from region bytes: each shape outline is one polyline, holes unused.
fn polylines(region: &[Shape2]) -> Vec<Vec<Point2>> {
    region
        .iter()
        .map(|shape| {
            let mut out: Vec<Point2> = Vec::with_capacity(shape.outer.len());
            for &p in &shape.outer {
                if let Some(&last) = out.last() {
                    if last[0] == p[0] && last[1] == p[1] {
                        continue;
                    }
                }
                out.push(p);
            }
            out
        })
        .collect()
}

// ---- Validation & main entrypoints ---------------------------------------------

fn require_region_params(params: &RegionJobParams) -> Result<(), BevelError> {
    if !params.tolerance.is_finite() || params.tolerance <= 0.0 {
        return Err(invalid_argument(
            "tolerance is a finite length > 0",
            format!("{{\"tolerance\":{}}}", fmt_f64(params.tolerance)),
        ));
    }
    if matches!(params.operation, RegionOp::Offset | RegionOp::Stroke) {
        let delta = match params.delta {
            Some(d) if d.is_finite() => d,
            Some(d) => {
                return Err(invalid_argument(
                    "delta is a finite length",
                    format!("{{\"delta\":{}}}", fmt_f64(d)),
                ));
            }
            None => {
                return Err(invalid_argument(
                    "delta is a finite length",
                    "{\"delta\":null}".to_string(),
                ));
            }
        };
        if params.operation == RegionOp::Stroke && delta <= 0.0 {
            return Err(invalid_argument(
                "a stroke half-width is > 0",
                format!("{{\"delta\":{}}}", fmt_f64(delta)),
            ));
        }
        if let Some(chord) = params.arc_tolerance {
            if !chord.is_finite() || chord <= 0.0 {
                return Err(invalid_argument(
                    "arcTolerance is a finite length > 0",
                    format!("{{\"arcTolerance\":{}}}", fmt_f64(chord)),
                ));
            }
        }
        if let Some(limit) = params.miter_limit {
            if !limit.is_finite() || limit < 1.0 {
                return Err(invalid_argument(
                    "miterLimit is a finite ratio >= 1",
                    format!("{{\"miterLimit\":{}}}", fmt_f64(limit)),
                ));
            }
        }
    }
    Ok(())
}

fn validate_finite_region(region: &[Shape2]) -> Result<(), BevelError> {
    for shape in region {
        for &p in &shape.outer {
            if !p[0].is_finite() || !p[1].is_finite() {
                return Err(invalid_argument(
                    "region points are finite",
                    format!("{{\"point\":{}}}", fmt_point2(p)),
                ));
            }
        }
        for hole in &shape.holes {
            for &p in hole {
                if !p[0].is_finite() || !p[1].is_finite() {
                    return Err(invalid_argument(
                        "region points are finite",
                        format!("{{\"point\":{}}}", fmt_point2(p)),
                    ));
                }
            }
        }
    }
    Ok(())
}

fn run_region_decoded(
    regions: &[Region2],
    params: &RegionJobParams,
    work: &mut WorkBudget,
) -> Result<RegionJobOutput, BevelError> {
    let units_before = work.units;
    let binary = params.operation.is_binary();
    let mut segments: Vec<Segment> = Vec::new();
    match params.operation {
        RegionOp::Stroke => {
            segments = offset_sources(&polylines(&regions[0]), params, true);
        }
        RegionOp::Offset => {
            let rings: Vec<Vec<Point2>> = normalized_rings(&regions[0])
                .into_iter()
                .filter(|r| !r.is_empty())
                .collect();
            let delta = params.delta.unwrap_or(0.0);
            if delta == 0.0 {
                ring_segments(&rings, 0, &mut segments);
            } else {
                segments = offset_sources(&rings, params, false);
            }
        }
        RegionOp::Union | RegionOp::Difference | RegionOp::Intersection | RegionOp::Xor => {
            for (operand, region) in regions.iter().enumerate() {
                let rings = normalized_rings(region);
                ring_segments(&rings, operand as u8, &mut segments);
            }
        }
    }

    let arrangement = arrange(&segments, params.tolerance, work)?;
    let directed = classify(
        &arrangement,
        if binary { 2 } else { 1 },
        params.operation,
        params.tolerance,
        work,
    )?;
    let traced = trace(&arrangement.points, &directed);
    let (region, provenance) = assemble(traced)?;
    let output_bytes = encode_region(&region);
    let metrics = RegionMetrics {
        segments: segments.len(),
        intersections: arrangement.intersections,
        vertices: arrangement.points.len(),
        edges: directed.len(),
        shapes: region.len(),
    };
    Ok(RegionJobOutput {
        output_bytes,
        region,
        provenance,
        metrics,
        work_units: work.units - units_before,
    })
}

/// Run the `region` compute job directly on canonical f64 region byte slices.
pub fn run_region(
    inputs: &[&[u8]],
    params: &RegionJobParams,
    work: &mut WorkBudget,
) -> Result<RegionJobOutput, BevelError> {
    require_region_params(params)?;
    let expected = if params.operation.is_binary() { 2 } else { 1 };
    if inputs.len() != expected {
        return Err(invalid_argument(
            format!(
                "the {} job has {} input region(s)",
                params.operation.as_str(),
                expected
            ),
            format!("{{\"inputs\":{}}}", inputs.len()),
        ));
    }
    let mut regions = Vec::with_capacity(inputs.len());
    for bytes in inputs {
        let decoded = decode_region(bytes)?;
        validate_finite_region(&decoded)?;
        regions.push(decoded);
    }
    run_region_decoded(&regions, params, work)
}

/// Run the `region` compute job directly on in-memory `Shape2` slices.
pub fn run_region_shapes(
    inputs: &[&[Shape2]],
    params: &RegionJobParams,
    work: &mut WorkBudget,
) -> Result<RegionJobOutput, BevelError> {
    require_region_params(params)?;
    let expected = if params.operation.is_binary() { 2 } else { 1 };
    if inputs.len() != expected {
        return Err(invalid_argument(
            format!(
                "the {} job has {} input region(s)",
                params.operation.as_str(),
                expected
            ),
            format!("{{\"inputs\":{}}}", inputs.len()),
        ));
    }
    let mut regions = Vec::with_capacity(inputs.len());
    for slice in inputs {
        validate_finite_region(slice)?;
        regions.push(slice.to_vec());
    }
    run_region_decoded(&regions, params, work)
}

// ---- Tests ---------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    const DEFAULT_TOL: f64 = 1e-6;

    fn square(x: f64, y: f64, s: f64) -> Shape2 {
        Shape2::new(vec![[x, y], [x + s, y], [x + s, y + s], [x, y + s]])
    }

    fn close(a: f64, b: f64, eps: f64) -> bool {
        (a - b).abs() <= eps
    }

    fn run_bin(op: RegionOp, a: &[Shape2], b: &[Shape2]) -> RegionJobOutput {
        let ba = encode_region(a);
        let bb = encode_region(b);
        let mut budget = WorkBudget::unlimited();
        run_region(
            &[ba.as_slice(), bb.as_slice()],
            &RegionJobParams::binary(op, DEFAULT_TOL),
            &mut budget,
        )
        .expect("binary region op failed")
    }

    fn run_off(a: &[Shape2], mut params: RegionJobParams) -> RegionJobOutput {
        params.operation = RegionOp::Offset;
        let ba = encode_region(a);
        let mut budget = WorkBudget::unlimited();
        run_region(&[ba.as_slice()], &params, &mut budget).expect("offset failed")
    }

    fn run_strk(lines: &[Vec<Point2>], mut params: RegionJobParams) -> RegionJobOutput {
        params.operation = RegionOp::Stroke;
        let shapes: Vec<Shape2> = lines.iter().cloned().map(Shape2::new).collect();
        let bytes = encode_region(&shapes);
        let mut budget = WorkBudget::unlimited();
        run_region(&[bytes.as_slice()], &params, &mut budget).expect("stroke failed")
    }

    #[test]
    fn codec_roundtrip_and_wire_layout() {
        let empty: Region2 = Vec::new();
        let empty_bytes = encode_region(&empty);
        assert_eq!(empty_bytes.len(), 8);
        assert_eq!(f64::from_le_bytes(empty_bytes[0..8].try_into().unwrap()), 0.0);
        assert_eq!(decode_region(&empty_bytes).unwrap(), empty);

        let region = vec![
            Shape2::with_holes(
                vec![[0.0, 0.0], [4.0, 0.0], [4.0, 4.0], [0.0, 4.0]],
                vec![vec![[1.0, 1.0], [1.0, 2.0], [2.0, 2.0], [2.0, 1.0]]],
            ),
            square(10.0, -3.5, 2.25),
        ];
        let encoded = encode_region(&region);
        // Header: 1 (shapes) + shape0: 1 (rings) + 1+8 (outer) + 1+8 (hole) + shape1: 1 + 1+8 = 30 f64s
        assert_eq!(encoded.len(), 30 * 8);
        let decoded = decode_region(&encoded).unwrap();
        assert_eq!(decoded, region);
        assert_eq!(encode_region(&decoded), encoded);
    }

    #[test]
    fn codec_rejects_malformed_bytes() {
        // Non-multiple of 8 bytes
        let e = decode_region(&[0u8; 7]).unwrap_err();
        assert_eq!(e.code, "model-invalid-argument");
        assert_eq!(e.message, "region bytes come from encodeRegion");
        assert_eq!(e.detail_json, "{\"bytes\":7}");

        // Empty slice
        assert_eq!(decode_region(&[]).unwrap_err().code, "model-invalid-argument");

        // Zero rings in a shape
        let mut buf = Vec::new();
        buf.extend_from_slice(&1.0f64.to_le_bytes());
        buf.extend_from_slice(&0.0f64.to_le_bytes());
        assert_eq!(decode_region(&buf).unwrap_err().code, "model-invalid-argument");

        // Trailing extra f64
        let mut trailing = encode_region(&[]);
        trailing.extend_from_slice(&0.0f64.to_le_bytes());
        assert_eq!(
            decode_region(&trailing).unwrap_err().code,
            "model-invalid-argument"
        );

        // Non-integer count
        let frac = 1.5f64.to_le_bytes();
        assert_eq!(
            decode_region(&frac).unwrap_err().code,
            "model-invalid-argument"
        );

        // Truncated ring coordinates
        let mut trunc = Vec::new();
        trunc.extend_from_slice(&1.0f64.to_le_bytes());
        trunc.extend_from_slice(&1.0f64.to_le_bytes());
        trunc.extend_from_slice(&3.0f64.to_le_bytes());
        trunc.extend_from_slice(&0.0f64.to_le_bytes());
        assert_eq!(
            decode_region(&trunc).unwrap_err().code,
            "model-invalid-argument"
        );
    }

    #[test]
    fn boolean_union_overlapping_squares() {
        let out = run_bin(RegionOp::Union, &[square(0.0, 0.0, 2.0)], &[square(1.0, 1.0, 2.0)]);
        assert_eq!(out.region.len(), 1);
        assert_eq!(out.region[0].outer.len(), 8);
        assert!(out.region[0].holes.is_empty());
        assert!(close(region_area(&out.region), 7.0, 1e-12));
        assert_eq!(out.region[0].outer[0], [0.0, 0.0]);
        assert_eq!(decode_region(&out.output_bytes).unwrap(), out.region);
    }

    #[test]
    fn boolean_difference_produces_hole_and_provenance() {
        let out = run_bin(
            RegionOp::Difference,
            &[square(0.0, 0.0, 4.0)],
            &[square(1.0, 1.0, 2.0)],
        );
        assert_eq!(out.region.len(), 1);
        assert_eq!(out.region[0].holes.len(), 1);
        assert!(signed_area(&out.region[0].outer) > 0.0);
        assert!(signed_area(&out.region[0].holes[0]) < 0.0);
        assert!(close(region_area(&out.region), 12.0, 1e-12));
        assert!(region_contains(&out.region, [0.5, 0.5]));
        assert!(!region_contains(&out.region, [2.0, 2.0]));

        assert_eq!(out.provenance.len(), 2);
        assert_eq!(out.provenance[0].operand, vec![0, 0, 0, 0]);
        assert_eq!(out.provenance[1].operand, vec![1, 1, 1, 1]);
        assert_eq!(out.provenance[1].ring, vec![0, 0, 0, 0]);
        let json = out.provenance_json();
        assert!(json.contains("\"operand\":[1,1,1,1]"));
    }

    #[test]
    fn boolean_intersection_xor_shared_edges_and_touching_corners() {
        let inter = run_bin(
            RegionOp::Intersection,
            &[square(0.0, 0.0, 2.0)],
            &[square(1.0, 1.0, 2.0)],
        );
        assert!(close(region_area(&inter.region), 1.0, 1e-12));

        let xor = run_bin(
            RegionOp::Xor,
            &[square(0.0, 0.0, 2.0)],
            &[square(1.0, 1.0, 2.0)],
        );
        assert!(close(region_area(&xor.region), 6.0, 1e-12));
        assert_eq!(xor.region.len(), 2);

        // Shared edge merges into 1 rectangle of area 2
        let shared = run_bin(
            RegionOp::Union,
            &[square(0.0, 0.0, 1.0)],
            &[square(1.0, 0.0, 1.0)],
        );
        assert_eq!(shared.region.len(), 1);
        assert!(close(region_area(&shared.region), 2.0, 1e-12));

        // Touching corner stays 2 separate shapes
        let corner = run_bin(
            RegionOp::Union,
            &[square(0.0, 0.0, 1.0)],
            &[square(1.0, 1.0, 1.0)],
        );
        assert_eq!(corner.region.len(), 2);

        // Disjoint intersection -> empty
        let disjoint = run_bin(
            RegionOp::Intersection,
            &[square(0.0, 0.0, 1.0)],
            &[square(2.0, 2.0, 1.0)],
        );
        assert!(disjoint.region.is_empty());

        // Identical difference & xor -> empty
        let same_diff = run_bin(
            RegionOp::Difference,
            &[square(0.0, 0.0, 1.0)],
            &[square(0.0, 0.0, 1.0)],
        );
        assert!(same_diff.region.is_empty());
        let same_xor = run_bin(
            RegionOp::Xor,
            &[square(0.0, 0.0, 1.0)],
            &[square(0.0, 0.0, 1.0)],
        );
        assert!(same_xor.region.is_empty());
    }

    #[test]
    fn boolean_islands_inside_holes_and_input_orientation_normalization() {
        let frame = run_bin(
            RegionOp::Difference,
            &[square(0.0, 0.0, 6.0)],
            &[square(1.0, 1.0, 4.0)],
        );
        let out = run_bin(RegionOp::Union, &frame.region, &[square(2.0, 2.0, 2.0)]);
        assert_eq!(out.region.len(), 2);
        assert!(close(region_area(&out.region), 36.0 - 16.0 + 4.0, 1e-12));
        assert!(region_contains(&out.region, [3.0, 3.0]));
        assert!(!region_contains(&out.region, [1.5, 1.5]));

        // Reversed (CW) outer input is normalized cleanly
        let mut cw = square(0.0, 0.0, 2.0);
        cw.outer.reverse();
        let norm = run_bin(RegionOp::Union, &[cw], &[square(0.5, 0.5, 1.0)]);
        assert!(close(region_area(&norm.region), 4.0, 1e-12));
    }

    #[test]
    fn boolean_collinear_t_junction_and_coincident_opposite_edges() {
        // Two rectangles sharing half of an edge (T-junction)
        let a = Shape2::new(vec![[0.0, 0.0], [4.0, 0.0], [4.0, 2.0], [0.0, 2.0]]);
        let b = Shape2::new(vec![[1.0, 2.0], [3.0, 2.0], [3.0, 4.0], [1.0, 4.0]]);
        let u = run_bin(RegionOp::Union, &[a.clone()], &[b.clone()]);
        assert_eq!(u.region.len(), 1);
        assert!(close(region_area(&u.region), 12.0, 1e-12));
        let d = run_bin(RegionOp::Difference, &[a], &[b]);
        assert_eq!(d.region.len(), 1);
        assert!(close(region_area(&d.region), 8.0, 1e-12));
    }

    #[test]
    fn offset_round_miter_bevel_and_miter_limit() {
        let sq = [square(0.0, 0.0, 2.0)];

        // Round positive offset
        let mut round_p = RegionJobParams::offset(0.5, DEFAULT_TOL);
        round_p.arc_tolerance = Some(1e-4);
        let round_out = run_off(&sq, round_p);
        assert_eq!(round_out.region.len(), 1);
        let exact = 4.0 + 4.0 * 2.0 * 0.5 + PI * 0.25;
        let area = region_area(&round_out.region);
        assert!(area <= exact);
        assert!(area > exact - 0.01);
        // Round corners introduce join edges with provenance edge == -1
        assert!(round_out.provenance[0].edge.contains(&-1));

        // Miter positive offset
        let mut miter_p = RegionJobParams::offset(0.5, DEFAULT_TOL);
        miter_p.join = Some(JoinStyle::Miter);
        let miter_out = run_off(&sq, miter_p);
        assert!(close(region_area(&miter_out.region), 9.0, 1e-12));

        // Bevel positive offset
        let mut bevel_p = RegionJobParams::offset(0.5, DEFAULT_TOL);
        bevel_p.join = Some(JoinStyle::Bevel);
        let bevel_out = run_off(&sq, bevel_p);
        assert!(close(
            region_area(&bevel_out.region),
            9.0 - 4.0 * 0.125,
            1e-12
        ));

        // Miter limit fallback to bevel on sharp acute triangle
        let sharp = [Shape2::new(vec![[0.0, 0.0], [4.0, 0.0], [0.0, 0.4]])];
        let mut tight_miter = RegionJobParams::offset(0.2, DEFAULT_TOL);
        tight_miter.join = Some(JoinStyle::Miter);
        tight_miter.miter_limit = Some(1.5);
        let tight_out = run_off(&sharp, tight_miter);
        let mut loose_miter = RegionJobParams::offset(0.2, DEFAULT_TOL);
        loose_miter.join = Some(JoinStyle::Miter);
        loose_miter.miter_limit = Some(30.0);
        let loose_out = run_off(&sharp, loose_miter);
        assert!(region_area(&tight_out.region) < region_area(&loose_out.region));

        // Zero delta preserves shape area and normalizes
        let zero_out = run_off(&sq, RegionJobParams::offset(0.0, DEFAULT_TOL));
        assert_eq!(zero_out.region.len(), 1);
        assert!(close(region_area(&zero_out.region), 4.0, 1e-12));
    }

    #[test]
    fn offset_negative_shrink_hole_growth_collapse_and_dumbbell_split() {
        // Frame: outer 6x6, hole 2x2 -> shrink by 0.5 => outer 5x5, hole 3x3
        let frame = run_bin(
            RegionOp::Difference,
            &[square(0.0, 0.0, 6.0)],
            &[square(2.0, 2.0, 2.0)],
        );
        let mut shrink_p = RegionJobParams::offset(-0.5, DEFAULT_TOL);
        shrink_p.join = Some(JoinStyle::Miter);
        let shrunk = run_off(&frame.region, shrink_p);
        assert!(close(region_area(&shrunk.region), 25.0 - 9.0, 1e-12));

        // Shrink past half-width removes shape completely
        let gone = run_off(&[square(0.0, 0.0, 1.0)], RegionJobParams::offset(-0.6, DEFAULT_TOL));
        assert!(gone.region.is_empty());

        // Dumbbell neck splits into 2 shapes
        let dumbbell = Shape2::new(vec![
            [0.0, 0.0],
            [2.0, 0.0],
            [2.0, 0.9],
            [3.0, 0.9],
            [3.0, 0.0],
            [5.0, 0.0],
            [5.0, 2.0],
            [3.0, 2.0],
            [3.0, 1.1],
            [2.0, 1.1],
            [2.0, 2.0],
            [0.0, 2.0],
        ]);
        let split = run_off(&[dumbbell], RegionJobParams::offset(-0.15, DEFAULT_TOL));
        assert_eq!(split.region.len(), 2);
    }

    #[test]
    fn stroke_open_crossing_caps_and_closed_path() {
        // Crossing open segments with round caps
        let mut round_p = RegionJobParams::stroke(0.1, DEFAULT_TOL);
        round_p.arc_tolerance = Some(1e-5);
        let cross_out = run_strk(
            &[
                vec![[0.0, 0.0], [2.0, 0.0]],
                vec![[1.0, -1.0], [1.0, 1.0]],
            ],
            round_p,
        );
        assert_eq!(cross_out.region.len(), 1);
        let exact = 2.0 * (2.0 * 0.2 + PI * 0.01) - 0.04;
        assert!(close(region_area(&cross_out.region), exact, 2e-3));

        // L-shape with butt cap and miter join
        let mut butt_p = RegionJobParams::stroke(0.1, DEFAULT_TOL);
        butt_p.cap = Some(CapStyle::Butt);
        butt_p.join = Some(JoinStyle::Miter);
        let butt_out = run_strk(&[vec![[0.0, 0.0], [1.0, 0.0], [1.0, 1.0]]], butt_p);
        assert!(close(region_area(&butt_out.region), 0.4, 1e-9));

        // Single segment with square cap extends halfWidth at both ends: length 2 -> 2.2 x 0.2 = 0.44
        let mut sq_p = RegionJobParams::stroke(0.1, DEFAULT_TOL);
        sq_p.cap = Some(CapStyle::Square);
        let sq_out = run_strk(&[vec![[0.0, 0.0], [2.0, 0.0]]], sq_p);
        assert_eq!(sq_out.region.len(), 1);
        assert!(close(region_area(&sq_out.region), 0.44, 1e-12));
        // Both sides of the single segment map back to edge 0, caps to -1
        assert!(sq_out.provenance[0].edge.contains(&0));
        assert!(sq_out.provenance[0].edge.contains(&-1));

        // Closed polyline produces an outline with an inner hole
        let mut closed_p = RegionJobParams::stroke(0.2, DEFAULT_TOL);
        closed_p.cap = Some(CapStyle::Square);
        closed_p.join = Some(JoinStyle::Miter);
        let closed_out = run_strk(
            &[vec![[0.0, 0.0], [4.0, 0.0], [4.0, 4.0], [0.0, 4.0], [0.0, 0.0]]],
            closed_p,
        );
        assert_eq!(closed_out.region.len(), 1);
        assert_eq!(closed_out.region[0].holes.len(), 1);
        // Outer 4.4 x 4.4 = 19.36, inner hole 3.6 x 3.6 = 12.96 -> area = 6.4
        assert!(close(region_area(&closed_out.region), 6.4, 1e-9));
    }

    #[test]
    fn validation_and_work_budget_errors() {
        let sq_bytes = encode_region(&[square(0.0, 0.0, 1.0)]);
        let mut budget = WorkBudget::unlimited();

        // Invalid tolerance
        let e = run_region(
            &[sq_bytes.as_slice(), sq_bytes.as_slice()],
            &RegionJobParams::binary(RegionOp::Union, 0.0),
            &mut budget,
        )
        .unwrap_err();
        assert_eq!(e.code, "model-invalid-argument");
        assert_eq!(e.message, "tolerance is a finite length > 0");

        // NaN delta
        let e = run_region(
            &[sq_bytes.as_slice()],
            &RegionJobParams::offset(f64::NAN, DEFAULT_TOL),
            &mut budget,
        )
        .unwrap_err();
        assert_eq!(e.code, "model-invalid-argument");
        assert_eq!(e.message, "delta is a finite length");

        // Non-positive stroke half-width
        let e = run_region(
            &[sq_bytes.as_slice()],
            &RegionJobParams::stroke(0.0, DEFAULT_TOL),
            &mut budget,
        )
        .unwrap_err();
        assert_eq!(e.code, "model-invalid-argument");
        assert_eq!(e.message, "a stroke half-width is > 0");

        // Invalid miterLimit
        let mut p = RegionJobParams::offset(0.1, DEFAULT_TOL);
        p.miter_limit = Some(0.5);
        let e = run_region(&[sq_bytes.as_slice()], &p, &mut budget).unwrap_err();
        assert_eq!(e.code, "model-invalid-argument");
        assert_eq!(e.message, "miterLimit is a finite ratio >= 1");

        // Invalid arcTolerance
        let mut p = RegionJobParams::offset(0.1, DEFAULT_TOL);
        p.arc_tolerance = Some(-1.0);
        let e = run_region(&[sq_bytes.as_slice()], &p, &mut budget).unwrap_err();
        assert_eq!(e.code, "model-invalid-argument");
        assert_eq!(e.message, "arcTolerance is a finite length > 0");

        // Wrong input count
        let e = run_region(
            &[sq_bytes.as_slice()],
            &RegionJobParams::binary(RegionOp::Union, DEFAULT_TOL),
            &mut budget,
        )
        .unwrap_err();
        assert_eq!(e.code, "model-invalid-argument");
        assert_eq!(e.message, "the union job has 2 input region(s)");

        // Non-finite coordinates inside region bytes
        let bad_bytes = encode_region(&[Shape2::new(vec![
            [0.0, 0.0],
            [f64::INFINITY, 0.0],
            [0.0, 1.0],
        ])]);
        let e = run_region(
            &[bad_bytes.as_slice(), sq_bytes.as_slice()],
            &RegionJobParams::binary(RegionOp::Union, DEFAULT_TOL),
            &mut budget,
        )
        .unwrap_err();
        assert_eq!(e.code, "model-invalid-argument");
        assert_eq!(e.message, "region points are finite");

        // Short stroke polyline validation
        let short = validate_stroke_polylines(&[&[[0.0, 0.0]]]).unwrap_err();
        assert_eq!(short.code, "model-invalid-argument");
        assert_eq!(short.message, "every stroke polyline has at least 2 points");

        // Work budget exceeded
        let mut tiny = WorkBudget::new(2.0);
        let e = run_region(
            &[sq_bytes.as_slice(), sq_bytes.as_slice()],
            &RegionJobParams::binary(RegionOp::Union, DEFAULT_TOL),
            &mut tiny,
        )
        .unwrap_err();
        assert_eq!(e.code, "model-work-budget");
    }

    #[test]
    fn utilities_bounds_transform_and_determinism() {
        let s = vec![square(0.0, 0.0, 2.0)];
        assert_eq!(region_bounds(&s), Some([0.0, 0.0, 2.0, 2.0]));
        assert_eq!(region_bounds(&[]), None);

        // Mirroring scale preserves CCW orientation
        let mirrored = region_transform(&s, [-1.0, 1.0], 0.0, [5.0, 0.0]);
        assert!(signed_area(&mirrored[0].outer) > 0.0);
        assert_eq!(region_bounds(&mirrored), Some([3.0, 0.0, 5.0, 2.0]));

        // 90-degree CCW rotation around origin
        let rotated = region_transform(&s, [1.0, 1.0], 90.0, [0.0, 0.0]);
        assert!(close(signed_area(&rotated[0].outer), 4.0, 1e-12));
        let b = region_bounds(&rotated).unwrap();
        assert!(close(b[0], -2.0, 1e-12));
        assert!(close(b[1], 0.0, 1e-12));
        assert!(close(b[2], 0.0, 1e-12));
        assert!(close(b[3], 2.0, 1e-12));

        // Determinism across repeated runs
        let a = run_bin(RegionOp::Union, &[square(0.0, 0.0, 2.0)], &[square(1.0, 0.5, 2.0)]);
        let b = run_bin(RegionOp::Union, &[square(0.0, 0.0, 2.0)], &[square(1.0, 0.5, 2.0)]);
        assert_eq!(a.output_bytes, b.output_bytes);
        assert_eq!(a.provenance, b.provenance);
        assert_eq!(a.metrics, b.metrics);
        assert!(a.work_units > 0.0);
        assert!(a.metrics_json().contains("\"shapes\":1"));
    }

    #[test]
    fn multiple_holes_sorting_and_stroke_provenance_mapping() {
        // Subtract two holes in reverse spatial order; output holes must be sorted by (y, x).
        let outer = [square(0.0, 0.0, 10.0)];
        let holes_in = [square(6.0, 6.0, 2.0), square(1.0, 1.0, 2.0)];
        let out = run_bin(RegionOp::Difference, &outer, &holes_in);
        assert_eq!(out.region.len(), 1);
        assert_eq!(out.region[0].holes.len(), 2);
        assert_eq!(out.region[0].holes[0][0], [1.0, 1.0]);
        assert_eq!(out.region[0].holes[1][0], [6.0, 6.0]);
        assert_eq!(out.provenance.len(), 3);
        // Second hole in input (ring 1) became first hole in sorted output
        assert_eq!(out.provenance[1].ring, vec![1, 1, 1, 1]);
        assert_eq!(out.provenance[2].ring, vec![0, 0, 0, 0]);

        // Multi-segment stroke (3 vertices -> 2 edges: 0 and 1); return leg maps back to 1 and 0.
        let mut p = RegionJobParams::stroke(0.1, DEFAULT_TOL);
        p.cap = Some(CapStyle::Butt);
        p.join = Some(JoinStyle::Bevel);
        let stroke = run_strk(
            &[vec![[0.0, 0.0], [0.0, 0.0], [2.0, 0.0], [2.0, 2.0]]],
            p,
        );
        assert_eq!(stroke.region.len(), 1);
        for &e in &stroke.provenance[0].edge {
            assert!(e == -1 || e == 0 || e == 1, "unexpected stroke edge index {e}");
        }
        assert!(stroke.provenance[0].edge.contains(&0));
        assert!(stroke.provenance[0].edge.contains(&1));
        assert!(stroke.provenance[0].edge.contains(&-1));
    }

    #[test]
    fn assemble_rejects_orphan_hole_and_shapes_entrypoint_works() {
        let orphan = TracedRing {
            points: vec![[0.0, 0.0], [0.0, 1.0], [1.0, 1.0], [1.0, 0.0]],
            sources: vec![
                Piece { u: 0, v: 1, operand: 0, ring: 0, edge: 0 };
                4
            ],
            area: -1.0,
        };
        let err = assemble(vec![orphan]).unwrap_err();
        assert_eq!(err.code, "model-degenerate");
        assert_eq!(err.message, "every hole of the result lies inside an outline");
        assert!(err.detail_json.starts_with("{\"hole\":["));

        // Direct in-memory shapes entrypoint matches encoded byte entrypoint
        let a = [square(0.0, 0.0, 2.0)];
        let b = [square(1.0, 1.0, 2.0)];
        let mut budget = WorkBudget::unlimited();
        let via_shapes = run_region_shapes(
            &[a.as_slice(), b.as_slice()],
            &RegionJobParams::binary(RegionOp::Xor, DEFAULT_TOL),
            &mut budget,
        )
        .unwrap();
        let via_bytes = run_bin(RegionOp::Xor, &a, &b);
        assert_eq!(via_shapes.output_bytes, via_bytes.output_bytes);
        assert_eq!(via_shapes.provenance, via_bytes.provenance);
        assert_eq!(via_shapes.metrics, via_bytes.metrics);

        // Enum round-trip helpers
        for op in [
            RegionOp::Union,
            RegionOp::Difference,
            RegionOp::Intersection,
            RegionOp::Xor,
            RegionOp::Offset,
            RegionOp::Stroke,
        ] {
            assert_eq!(RegionOp::from_str_name(op.as_str()), Some(op));
            assert_eq!(RegionOp::from_u8(op as u8), Some(op));
        }
        for join in [JoinStyle::Round, JoinStyle::Miter, JoinStyle::Bevel] {
            assert_eq!(JoinStyle::from_str_name(join.as_str()), Some(join));
            assert_eq!(JoinStyle::from_u8(join as u8), Some(join));
        }
        for cap in [CapStyle::Round, CapStyle::Butt, CapStyle::Square] {
            assert_eq!(CapStyle::from_str_name(cap.as_str()), Some(cap));
            assert_eq!(CapStyle::from_u8(cap as u8), Some(cap));
        }
    }
}
