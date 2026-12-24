//! 2D presentation-drawing geometry kernels: even-odd slab triangulation,
//! even-odd hatch generation, grid-hashed segment chaining, and Liang-Barsky
//! box clipping.
//!
//! Matches `packages/modeling/src/drawing.ts` contract-for-contract using pure `std`
//! and `crate::dmath` for deterministic cross-realm arithmetic.

pub mod raster;

use std::collections::{HashMap, VecDeque};
use std::f64::consts::PI;

use crate::dmath::{cos, sin};
use crate::mesh::geom::Vec3;

/// Orthonormal view frame for orthographic projection (`right`, `up`, `toward` eye).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ViewFrame {
    pub right: Vec3,
    pub up: Vec3,
    pub toward: Vec3,
}

impl ViewFrame {
    pub const FRONT: Self = Self {
        right: [1.0, 0.0, 0.0],
        up: [0.0, 1.0, 0.0],
        toward: [0.0, 0.0, 1.0],
    };

    #[inline]
    pub fn to_view(&self, p: Vec3) -> Vec3 {
        [
            p[0] * self.right[0] + p[1] * self.right[1] + p[2] * self.right[2],
            p[0] * self.up[0] + p[1] * self.up[1] + p[2] * self.up[2],
            p[0] * self.toward[0] + p[1] * self.toward[1] + p[2] * self.toward[2],
        ]
    }
}

/// Default work bound of the scanline fill and hatch (slabs/lines x crossing segments).
pub const FILL_WORK_LIMIT: usize = 4_000_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DrawingErrorCode {
    WorkBudget,
    InvalidArgument,
    Precondition,
}

impl DrawingErrorCode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::WorkBudget => "model-work-budget",
            Self::InvalidArgument => "model-invalid-argument",
            Self::Precondition => "model-precondition",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DrawingError {
    pub code: DrawingErrorCode,
    pub expected: String,
    pub detail_json: String,
    pub hint: Option<String>,
}

impl DrawingError {
    fn fill_work_budget(limit: usize, slabs: usize, segments: usize) -> Self {
        Self {
            code: DrawingErrorCode::WorkBudget,
            expected: format!("the section fill stays within {limit} slab crossings"),
            detail_json: format!("{{\"slabs\":{slabs},\"segments\":{segments}}}"),
            hint: None,
        }
    }

    fn hatch_work_budget(lines: usize, segments: usize) -> Self {
        Self {
            code: DrawingErrorCode::WorkBudget,
            expected: "the hatch stays within the fill work bound".to_string(),
            detail_json: format!("{{\"lines\":{lines},\"segments\":{segments}}}"),
            hint: None,
        }
    }

    pub fn invalid_argument(expected: impl Into<String>, detail_json: String) -> Self {
        Self {
            code: DrawingErrorCode::InvalidArgument,
            expected: expected.into(),
            detail_json,
            hint: None,
        }
    }

    pub fn work_budget(expected: impl Into<String>, detail_json: String) -> Self {
        Self {
            code: DrawingErrorCode::WorkBudget,
            expected: expected.into(),
            detail_json,
            hint: None,
        }
    }

    pub fn precondition(
        expected: impl Into<String>,
        detail_json: String,
        hint: Option<String>,
    ) -> Self {
        Self {
            code: DrawingErrorCode::Precondition,
            expected: expected.into(),
            detail_json,
            hint,
        }
    }
}

#[inline]
fn norm_zero(v: f64) -> f64 {
    if v == 0.0 {
        0.0
    } else {
        v
    }
}

#[inline]
fn x_at(seg: [f64; 4], y: f64) -> f64 {
    seg[0] + ((seg[2] - seg[0]) * (y - seg[1])) / (seg[3] - seg[1])
}

/// Even-odd fill of closed outlines given as unordered 2D segments `[ax, ay, bx, by]`,
/// returning a flat list of counter-clockwise triangle vertices `[p0, p1, p2, ...]`.
///
/// Exact port of `drawing.ts::evenOddFill` using slab decomposition.
pub fn even_odd_fill(
    segments: &[[f64; 4]],
    work_limit: usize,
) -> Result<Vec<[f64; 2]>, DrawingError> {
    let mut ys: Vec<f64> = Vec::with_capacity(segments.len() * 2);
    for seg in segments {
        ys.push(norm_zero(seg[1]));
        ys.push(norm_zero(seg[3]));
    }
    ys.sort_by(|a, b| a.total_cmp(b));
    ys.dedup();

    let spanning: Vec<[f64; 4]> = segments
        .iter()
        .copied()
        .filter(|seg| seg[1] != seg[3])
        .collect();

    let slabs = ys.len().saturating_sub(1);
    if slabs.saturating_mul(spanning.len()) > work_limit {
        return Err(DrawingError::fill_work_budget(
            work_limit,
            slabs,
            spanning.len(),
        ));
    }

    struct Crossing {
        x0: f64,
        x1: f64,
        xm: f64,
    }

    let mut triangles: Vec<[f64; 2]> = Vec::new();
    let mut crossing: Vec<Crossing> = Vec::new();

    for i in 0..slabs {
        let y0 = ys[i];
        let y1 = ys[i + 1];
        let ym = (y0 + y1) * 0.5;
        crossing.clear();
        for &seg in &spanning {
            let min_y = seg[1].min(seg[3]);
            let max_y = seg[1].max(seg[3]);
            if min_y <= y0 && max_y >= y1 {
                crossing.push(Crossing {
                    x0: x_at(seg, y0),
                    x1: x_at(seg, y1),
                    xm: x_at(seg, ym),
                });
            }
        }
        crossing.sort_by(|p, q| p.xm.total_cmp(&q.xm));

        let mut k = 0usize;
        while k + 1 < crossing.len() {
            let l = &crossing[k];
            let r = &crossing[k + 1];
            let quad: [[f64; 2]; 4] = [[l.x0, y0], [r.x0, y0], [r.x1, y1], [l.x1, y1]];
            for [p, q, s] in [[0usize, 1, 2], [0, 2, 3]] {
                let a = quad[p];
                let b = quad[q];
                let c = quad[s];
                if (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]) > 0.0 {
                    triangles.push(a);
                    triangles.push(b);
                    triangles.push(c);
                }
            }
            k += 2;
        }
    }

    Ok(triangles)
}

/// Hatch lines (`spacing` apart, at `angle_deg` degrees) clipped to the even-odd
/// interior of `segments`, respecting `work_limit`.
///
/// Exact port of `drawing.ts::evenOddHatch`.
pub fn even_odd_hatch_with_limit(
    segments: &[[f64; 4]],
    spacing: f64,
    angle_deg: f64,
    work_limit: usize,
) -> Result<Vec<[f64; 4]>, DrawingError> {
    if !spacing.is_finite() || spacing <= 0.0 {
        return Err(DrawingError::invalid_argument(
            "spacing is a finite positive number",
            format!("{{\"spacing\":{}}}", if spacing.is_finite() { spacing.to_string() } else { "null".to_string() }),
        ));
    }
    if !angle_deg.is_finite() {
        return Err(DrawingError::invalid_argument(
            "angle is a finite number",
            "{\"angle\":null}".to_string(),
        ));
    }
    if segments.is_empty() {
        return Ok(Vec::new());
    }

    let rad = (angle_deg * PI) / 180.0;
    let c = cos(rad);
    let s = sin(rad);
    let rotate = |x: f64, y: f64| -> [f64; 2] { [x * c + y * s, -x * s + y * c] };
    let back = |x: f64, y: f64| -> [f64; 2] { [x * c - y * s, x * s + y * c] };

    let mut turned: Vec<[f64; 4]> = Vec::with_capacity(segments.len());
    let mut min_y = f64::INFINITY;
    let mut max_y = f64::NEG_INFINITY;
    for &seg in segments {
        let a = rotate(seg[0], seg[1]);
        let b = rotate(seg[2], seg[3]);
        min_y = min_y.min(a[1]).min(b[1]);
        max_y = max_y.max(a[1]).max(b[1]);
        turned.push([a[0], a[1], b[0], b[1]]);
    }

    let lo_f = (min_y / spacing).ceil();
    let hi_f = (max_y / spacing).floor();
    if lo_f > hi_f {
        return Ok(Vec::new());
    }
    let lines_f = hi_f - lo_f + 1.0;
    if !lines_f.is_finite() || lines_f * (turned.len() as f64) > (work_limit as f64) {
        let lines_u = if lines_f.is_finite() && lines_f >= 0.0 && lines_f <= (usize::MAX as f64) {
            lines_f as usize
        } else {
            usize::MAX
        };
        return Err(DrawingError::hatch_work_budget(lines_u, turned.len()));
    }

    let lo = lo_f as i64;
    let hi = hi_f as i64;
    let mut out: Vec<[f64; 4]> = Vec::new();
    let mut xs: Vec<f64> = Vec::new();

    for k in lo..=hi {
        let y = (k as f64) * spacing;
        xs.clear();
        for &seg in &turned {
            // Half-open rule: a vertex on the line counts once.
            if (seg[1] <= y) == (seg[3] <= y) {
                continue;
            }
            xs.push(seg[0] + ((seg[2] - seg[0]) * (y - seg[1])) / (seg[3] - seg[1]));
        }
        xs.sort_by(|a, b| a.total_cmp(b));
        let mut i = 0usize;
        while i + 1 < xs.len() {
            let p0 = back(xs[i], y);
            let p1 = back(xs[i + 1], y);
            out.push([p0[0], p0[1], p1[0], p1[1]]);
            i += 2;
        }
    }

    Ok(out)
}

/// Hatch lines (`spacing` apart, at `angle_deg` degrees) clipped to the even-odd
/// interior using the default `FILL_WORK_LIMIT`.
pub fn even_odd_hatch(
    segments: &[[f64; 4]],
    spacing: f64,
    angle_deg: f64,
) -> Result<Vec<[f64; 4]>, DrawingError> {
    even_odd_hatch_with_limit(segments, spacing, angle_deg, FILL_WORK_LIMIT)
}

#[inline]
fn js_round_i64(x: f64) -> i64 {
    // ECMAScript Math.round rounds half-way ties toward +infinity.
    (x + 0.5).floor() as i64
}

#[inline]
fn grid_key(p: [f64; 2], tol: f64) -> (i64, i64) {
    (js_round_i64(p[0] / tol), js_round_i64(p[1] / tol))
}

/// Stitch unordered 2D segments into polylines by shared endpoints within `tol`.
///
/// Exact port of `drawing.ts::chain`.
pub fn chain_segments(segments: &[[f64; 4]], tol: f64) -> Vec<Vec<[f64; 2]>> {
    if segments.is_empty() {
        return Vec::new();
    }
    if !tol.is_finite() || tol <= 0.0 {
        return segments
            .iter()
            .map(|s| vec![[s[0], s[1]], [s[2], s[3]]])
            .collect();
    }

    let mut ends: HashMap<(i64, i64), Vec<usize>> = HashMap::with_capacity(segments.len() * 2);
    for (i, seg) in segments.iter().enumerate() {
        ends.entry(grid_key([seg[0], seg[1]], tol))
            .or_default()
            .push(i);
        ends.entry(grid_key([seg[2], seg[3]], tol))
            .or_default()
            .push(i);
    }

    let mut used = vec![false; segments.len()];
    let mut lines: Vec<Vec<[f64; 2]>> = Vec::new();

    for s in 0..segments.len() {
        if used[s] {
            continue;
        }
        used[s] = true;
        let seg = segments[s];
        let mut line: VecDeque<[f64; 2]> = VecDeque::with_capacity(8);
        line.push_back([seg[0], seg[1]]);
        line.push_back([seg[2], seg[3]]);

        for forward in [true, false] {
            loop {
                let tip = if forward {
                    *line.back().unwrap()
                } else {
                    *line.front().unwrap()
                };
                let tip_key = grid_key(tip, tol);
                let next = ends
                    .get(&tip_key)
                    .and_then(|list| list.iter().copied().find(|&idx| !used[idx]));
                let Some(next_idx) = next else {
                    break;
                };
                used[next_idx] = true;
                let ns = segments[next_idx];
                let p = [ns[0], ns[1]];
                let q = [ns[2], ns[3]];
                let far = if grid_key(p, tol) == tip_key { q } else { p };
                if forward {
                    line.push_back(far);
                } else {
                    line.push_front(far);
                }
            }
        }
        lines.push(Vec::from(line));
    }

    lines
}

/// Liang-Barsky clip of a 2D segment `[a, b]` to `[min_u, min_v, max_u, max_v]`.
///
/// Exact port of `drawing.ts::clipSegment`.
pub fn clip_segment(a: [f64; 2], b: [f64; 2], bbox: [f64; 4]) -> Option<[f64; 4]> {
    let mut t0 = 0.0f64;
    let mut t1 = 1.0f64;
    let dx = b[0] - a[0];
    let dy = b[1] - a[1];
    for (p, q) in [
        (-dx, a[0] - bbox[0]),
        (dx, bbox[2] - a[0]),
        (-dy, a[1] - bbox[1]),
        (dy, bbox[3] - a[1]),
    ] {
        if p == 0.0 {
            if q < 0.0 {
                return None;
            }
        } else {
            let r = q / p;
            if p < 0.0 {
                if r > t1 {
                    return None;
                }
                if r > t0 {
                    t0 = r;
                }
            } else {
                if r < t0 {
                    return None;
                }
                if r < t1 {
                    t1 = r;
                }
            }
        }
    }
    let p0 = if t0 == 0.0 {
        a
    } else {
        [a[0] + t0 * dx, a[1] + t0 * dy]
    };
    let p1 = if t1 == 1.0 {
        b
    } else {
        [a[0] + t1 * dx, a[1] + t1 * dy]
    };
    Some([p0[0], p0[1], p1[0], p1[1]])
}

// ---- Unit Tests ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    fn rect_segments(x0: f64, y0: f64, x1: f64, y1: f64) -> Vec<[f64; 4]> {
        vec![
            [x0, y0, x1, y0],
            [x1, y0, x1, y1],
            [x1, y1, x0, y1],
            [x0, y1, x0, y0],
        ]
    }

    fn triangles_area(verts: &[[f64; 2]]) -> f64 {
        assert_eq!(verts.len() % 3, 0);
        let mut area = 0.0;
        for tri in verts.chunks_exact(3) {
            let [a, b, c] = [tri[0], tri[1], tri[2]];
            let cross = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
            assert!(cross > 0.0, "expected CCW triangle, got cross={cross}");
            area += cross * 0.5;
        }
        area
    }

    #[test]
    fn even_odd_fill_handles_concentric_ring_with_hole_and_island() {
        // Outer 10x10 (area 100) - hole 6x6 (area 36) + island 2x2 (area 4) = 68
        let mut segs = Vec::new();
        segs.extend(rect_segments(-5.0, -5.0, 5.0, 5.0));
        segs.extend(rect_segments(-3.0, -3.0, 3.0, 3.0));
        segs.extend(rect_segments(-1.0, -1.0, 1.0, 1.0));
        // Add degenerate zero-length and extra horizontal segments
        segs.push([0.0, 0.0, 0.0, 0.0]);
        segs.push([-2.0, 0.0, 2.0, 0.0]);

        let tris = even_odd_fill(&segs, FILL_WORK_LIMIT).unwrap();
        assert!(!tris.is_empty());
        let area = triangles_area(&tris);
        assert!((area - 68.0).abs() < 1e-9, "expected area 68, got {area}");

        // Empty input returns empty output
        assert!(even_odd_fill(&[], FILL_WORK_LIMIT).unwrap().is_empty());
    }

    #[test]
    fn even_odd_fill_enforces_work_limit() {
        let mut segs = Vec::new();
        for i in 0..20 {
            let x = i as f64;
            segs.push([x, x, x + 1.0, x + 1.0]);
        }
        // 21 unique y values -> 20 slabs * 20 spanning segments = 400
        let err = even_odd_fill(&segs, 100).unwrap_err();
        assert_eq!(err.code, DrawingErrorCode::WorkBudget);
        assert!(err.detail_json.contains("\"slabs\":20"));
        assert!(err.detail_json.contains("\"segments\":20"));
        assert!(even_odd_fill(&segs, 400).is_ok());
    }

    #[test]
    fn even_odd_hatch_respects_holes_angles_and_budget() {
        // Outer 4x4 centered at origin, inner 2x2 hole
        let mut segs = rect_segments(-2.0, -2.0, 2.0, 2.0);
        segs.extend(rect_segments(-1.0, -1.0, 1.0, 1.0));

        // Horizontal hatch (angle=0, spacing=0.5):
        // y = -1.5, 1.5 -> single span [-2, 2] (len 4 each)
        // y = -0.5, 0.0, 0.5 -> split around hole: [-2,-1] and [1,2] (2 segs of len 1 each)
        // y = -1.0 (half-open on hole bottom -> hole active or not depending on side, still splits)
        let hatched_0 = even_odd_hatch(&segs, 0.5, 0.0).unwrap();
        assert!(!hatched_0.is_empty());
        // No segment should pass through the center of the hole (0, 0)
        for seg in &hatched_0 {
            let mid_x = (seg[0] + seg[2]) * 0.5;
            let mid_y = (seg[1] + seg[3]) * 0.5;
            let in_hole = mid_x.abs() < 0.999 && mid_y.abs() < 0.999;
            assert!(!in_hole, "hatch midpoint fell inside hole: {seg:?}");
        }

        // 45-degree hatch on same ring
        let hatched_45 = even_odd_hatch(&segs, 0.5, 45.0).unwrap();
        assert!(!hatched_45.is_empty());
        for seg in &hatched_45 {
            let mid_x = (seg[0] + seg[2]) * 0.5;
            let mid_y = (seg[1] + seg[3]) * 0.5;
            let in_hole = mid_x.abs() < 0.999 && mid_y.abs() < 0.999;
            assert!(!in_hole, "45-deg hatch midpoint fell inside hole: {seg:?}");
        }

        // Empty input yields empty hatch
        assert!(even_odd_hatch(&[], 0.5, 45.0).unwrap().is_empty());

        // Tight spacing trips work budget cleanly
        let err = even_odd_hatch_with_limit(&segs, 0.01, 0.0, 50).unwrap_err();
        assert_eq!(err.code, DrawingErrorCode::WorkBudget);
    }

    #[test]
    fn chain_segments_stitches_unordered_and_reversed_polylines() {
        // Two polylines:
        // 1) (0,0)-(1,0)-(2,0)-(3,0) supplied shuffled & partly reversed with slight noise < tol/2
        // 2) Closed square at x=10..11, y=0..1
        let segs = vec![
            [1.0, 0.0, 2.0, 0.0],
            [3.0, 0.0, 2.00001, 0.0],
            [0.0, 0.0, 0.99999, 0.0],
            [10.0, 0.0, 11.0, 0.0],
            [11.0, 1.0, 10.0, 1.0],
            [11.0, 0.0, 11.0, 1.0],
            [10.0, 1.0, 10.0, 0.0],
        ];
        let chains = chain_segments(&segs, 1e-3);
        assert_eq!(chains.len(), 2);
        assert_eq!(chains[0].len(), 4);
        assert!((chains[0][0][0] - 0.0).abs() < 1e-3);
        assert!((chains[0][3][0] - 3.0).abs() < 1e-3);
        assert_eq!(chains[1].len(), 5); // closed loop repeats start at end
        assert_eq!(chains[1][0], chains[1][4]);

        assert!(chain_segments(&[], 1e-3).is_empty());
    }

    #[test]
    fn clip_segment_clips_inside_outside_and_diagonal() {
        let bbox = [0.0, 0.0, 10.0, 10.0];
        assert_eq!(
            clip_segment([1.0, 2.0], [3.0, 4.0], bbox),
            Some([1.0, 2.0, 3.0, 4.0])
        );
        assert_eq!(clip_segment([-5.0, -1.0], [-1.0, -5.0], bbox), None);
        let clipped = clip_segment([-5.0, 5.0], [15.0, 5.0], bbox).unwrap();
        assert_eq!(clipped, [0.0, 5.0, 10.0, 5.0]);
    }
}
