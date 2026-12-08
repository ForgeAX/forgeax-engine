//! 2D anti-aliased rasterizer, supersampled box downsampler, and silhouette mask IoU kernels.
//!
//! Exact ports of:
//! - `packages/modeling/src/raster2d.ts` (`fillRings`, `strokePolyline`, `fillDisk`, `strokeRing`)
//! - `packages/modeling/src/drawing-raster.ts` (`downsample`)
//! - `packages/modeling/src/drawing-check.ts` (`fill`, `maskIoU`, `projectedFaces`,
//!   `meshSilhouetteIoU`, `perspectiveIoU`)

use std::f64::consts::PI;

use crate::dmath::{cos, hypot2, hypot3, sin};
use crate::drawing::hlr::ViewFrame;
use crate::drawing::DrawingError;
use crate::mesh::geom::{cross, Vec3};
use crate::mesh::EditMesh;

/// Maximum cells in a silhouette IoU raster (`drawing-check.ts`).
pub const SILHOUETTE_CELL_LIMIT: usize = 16_000_000;

/// Nearest image depth of a perspective view as a fraction of eye-target distance.
const NEAR: f64 = 1e-3;

/// Straight (non-premultiplied) RGBA color matching `raster2d.ts::Rgba`.
/// `r`, `g`, `b` are in `[0, 255]`, `a` is in `[0, 1]`.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Rgba {
    pub r: f64,
    pub g: f64,
    pub b: f64,
    pub a: f64,
}

/// ECMAScript `ToUint8Clamp` (round-half-to-even, clamped to `[0, 255]`) matching
/// JavaScript `Uint8ClampedArray` writes in `raster2d.ts`.
#[inline]
fn to_u8_clamp(v: f64) -> u8 {
    if !(v > 0.0) {
        return 0;
    }
    if v >= 255.0 {
        return 255;
    }
    let f = v.floor();
    let frac = v - f;
    if frac < 0.5 {
        f as u8
    } else if frac > 0.5 {
        (f + 1.0) as u8
    } else {
        let fi = f as u8;
        if (fi & 1) == 0 {
            fi
        } else {
            fi + 1
        }
    }
}

/// ECMAScript `Math.round` for non-negative pixel averages (halfway ties round toward +infinity).
#[inline]
fn js_round_u8(v: f64) -> u8 {
    if !(v > 0.0) {
        return 0;
    }
    if v >= 255.0 {
        return 255;
    }
    (v + 0.5).floor() as u8
}

/// Composite a color with coverage over the pixel (source-over, opaque destination).
#[inline]
fn blend(rgba: &mut [u8], width: usize, x: usize, y: usize, c: Rgba, coverage: f64) {
    let alpha = coverage * c.a;
    if !(alpha > 0.0) {
        return;
    }
    let i = (y * width + x) * 4;
    let inv = 1.0 - alpha;
    rgba[i] = to_u8_clamp((rgba[i] as f64) * inv + c.r * alpha);
    rgba[i + 1] = to_u8_clamp((rgba[i + 1] as f64) * inv + c.g * alpha);
    rgba[i + 2] = to_u8_clamp((rgba[i + 2] as f64) * inv + c.b * alpha);
}

#[inline]
fn segment_distance(px: f64, py: f64, ax: f64, ay: f64, bx: f64, by: f64) -> f64 {
    let dx = bx - ax;
    let dy = by - ay;
    let len2 = dx * dx + dy * dy;
    let mut t = if len2 == 0.0 {
        0.0
    } else {
        ((px - ax) * dx + (py - ay) * dy) / len2
    };
    if t < 0.0 {
        t = 0.0;
    } else if t > 1.0 {
        t = 1.0;
    }
    let ex = ax + dx * t - px;
    let ey = ay + dy * t - py;
    hypot2(ex, ey)
}

#[inline]
fn dash_at(s: f64, dash: &[f64]) -> bool {
    let mut period = 0.0f64;
    for &d in dash {
        period += d;
    }
    if !(period > 0.0) {
        return true;
    }
    let mut u = s % period;
    for (k, &len) in dash.iter().enumerate() {
        if u < len {
            return k % 2 == 0;
        }
        u -= len;
    }
    true
}

#[inline]
fn clamp_pixel_lo(v: f64, limit: usize) -> usize {
    if !v.is_finite() || v <= 0.0 {
        0
    } else if v >= limit as f64 {
        limit
    } else {
        v.floor() as usize
    }
}

#[inline]
fn clamp_pixel_hi(v: f64, limit: usize) -> isize {
    if limit == 0 || !v.is_finite() {
        return -1;
    }
    let c = v.ceil();
    if c < 0.0 {
        -1
    } else if c >= (limit as f64) {
        (limit as isize) - 1
    } else {
        c as isize
    }
}

/// Fill one or more rings with the even-odd rule at 4 sub-scanlines per pixel row.
///
/// Exact port of `raster2d.ts::fillRings`.
pub fn fill_rings(
    rgba: &mut [u8],
    width: usize,
    height: usize,
    rings: &[&[[f64; 2]]],
    color: Rgba,
) {
    if width == 0 || height == 0 || rgba.len() < width * height * 4 {
        return;
    }
    const SAMPLES: usize = 4;
    let mut y0 = f64::INFINITY;
    let mut y1 = f64::NEG_INFINITY;
    for ring in rings {
        for p in *ring {
            if p[1] < y0 {
                y0 = p[1];
            }
            if p[1] > y1 {
                y1 = p[1];
            }
        }
    }
    if !y0.is_finite() {
        return;
    }
    let py0 = clamp_pixel_lo(y0, height);
    let py1 = clamp_pixel_hi(y1, height);
    if py1 < 0 || py0 > py1 as usize {
        return;
    }
    let py1 = py1 as usize;

    let mut hits = vec![0.0f64; width];
    let mut xs: Vec<f64> = Vec::new();
    let max_x_i = (width as isize) - 1;

    for py in py0..=py1 {
        hits.fill(0.0);
        for sub in 0..SAMPLES {
            let sy = (py as f64) + ((sub as f64) + 0.5) / (SAMPLES as f64);
            xs.clear();
            for ring in rings {
                let n = ring.len();
                for i in 0..n {
                    let a = ring[i];
                    let b = ring[(i + 1) % n];
                    if (a[1] <= sy && b[1] > sy) || (b[1] <= sy && a[1] > sy) {
                        xs.push(a[0] + ((sy - a[1]) * (b[0] - a[0])) / (b[1] - a[1]));
                    }
                }
            }
            xs.sort_by(|p, q| p.total_cmp(q));
            let mut k = 0usize;
            while k + 1 < xs.len() {
                let xa = xs[k];
                let xb = xs[k + 1];
                let ia = (xa.floor() as isize).max(0);
                let ib = (xb.floor() as isize).min(max_x_i);
                if ib >= ia {
                    for px in (ia as usize)..=(ib as usize) {
                        let left = xa.max(px as f64);
                        let right = xb.min((px + 1) as f64);
                        if right > left {
                            hits[px] += (right - left) / (SAMPLES as f64);
                        }
                    }
                }
                k += 2;
            }
        }
        for (px, &c) in hits.iter().enumerate() {
            if c > 0.0 {
                blend(rgba, width, px, py, color, c.min(1.0));
            }
        }
    }
}

/// Stroke a polyline with round caps and joins, distance-field AA, and arc-length dashes.
///
/// Exact port of `raster2d.ts::strokePolyline`.
pub fn stroke_polyline(
    rgba: &mut [u8],
    width: usize,
    height: usize,
    points: &[[f64; 2]],
    stroke_width: f64,
    color: Rgba,
    dash: Option<&[f64]>,
    closed: bool,
) {
    if width == 0 || height == 0 || points.is_empty() || rgba.len() < width * height * 4 {
        return;
    }
    let mut pts_owned: Vec<[f64; 2]>;
    let pts: &[[f64; 2]] = if closed {
        pts_owned = Vec::with_capacity(points.len() + 1);
        pts_owned.extend_from_slice(points);
        pts_owned.push(points[0]);
        &pts_owned
    } else {
        points
    };

    let half = stroke_width * 0.5;
    let mut x0 = f64::INFINITY;
    let mut y0 = f64::INFINITY;
    let mut x1 = f64::NEG_INFINITY;
    let mut y1 = f64::NEG_INFINITY;
    for &[x, y] in pts {
        if x < x0 {
            x0 = x;
        }
        if y < y0 {
            y0 = y;
        }
        if x > x1 {
            x1 = x;
        }
        if y > y1 {
            y1 = y;
        }
    }
    let pad = half + 1.0;
    let bx0 = clamp_pixel_lo(x0 - pad, width);
    let by0 = clamp_pixel_lo(y0 - pad, height);
    let bx1 = clamp_pixel_hi(x1 + pad, width);
    let by1 = clamp_pixel_hi(y1 + pad, height);
    if bx1 < 0 || by1 < 0 || bx0 > bx1 as usize || by0 > by1 as usize {
        return;
    }
    let bx1 = bx1 as usize;
    let by1 = by1 as usize;

    let mut arc = Vec::with_capacity(pts.len());
    arc.push(0.0f64);
    for i in 1..pts.len() {
        let a = pts[i - 1];
        let b = pts[i];
        arc.push(arc[i - 1] + hypot2(b[0] - a[0], b[1] - a[1]));
    }

    for py in by0..=by1 {
        for px in bx0..=bx1 {
            let cx = (px as f64) + 0.5;
            let cy = (py as f64) + 0.5;
            let mut best = f64::INFINITY;
            let mut s = 0.0f64;
            for i in 0..pts.len().saturating_sub(1) {
                let a = pts[i];
                let b = pts[i + 1];
                let d = segment_distance(cx, cy, a[0], a[1], b[0], b[1]);
                if d < best {
                    best = d;
                    let seg = hypot2(b[0] - a[0], b[1] - a[1]);
                    let t = if seg == 0.0 {
                        0.0
                    } else {
                        (((cx - a[0]) * (b[0] - a[0]) + (cy - a[1]) * (b[1] - a[1])) / (seg * seg))
                            .clamp(0.0, 1.0)
                    };
                    s = arc[i] + t * seg;
                }
            }
            if best == f64::INFINITY {
                continue;
            }
            if let Some(d_pat) = dash {
                if !dash_at(s, d_pat) {
                    continue;
                }
            }
            let coverage = (half + 0.5 - best).clamp(0.0, 1.0);
            if coverage > 0.0 {
                blend(rgba, width, px, py, color, coverage);
            }
        }
    }
}

/// Fill a disk with anti-aliased edges.
///
/// Exact port of `raster2d.ts::fillDisk`.
pub fn fill_disk(
    rgba: &mut [u8],
    width: usize,
    height: usize,
    cx: f64,
    cy: f64,
    r: f64,
    color: Rgba,
) {
    if width == 0 || height == 0 || rgba.len() < width * height * 4 {
        return;
    }
    let bx0 = clamp_pixel_lo(cx - r - 1.0, width);
    let by0 = clamp_pixel_lo(cy - r - 1.0, height);
    let bx1 = clamp_pixel_hi(cx + r + 1.0, width);
    let by1 = clamp_pixel_hi(cy + r + 1.0, height);
    if bx1 < 0 || by1 < 0 || bx0 > bx1 as usize || by0 > by1 as usize {
        return;
    }
    let bx1 = bx1 as usize;
    let by1 = by1 as usize;
    for py in by0..=by1 {
        for px in bx0..=bx1 {
            let d = hypot2((px as f64) + 0.5 - cx, (py as f64) + 0.5 - cy);
            let coverage = (r + 0.5 - d).clamp(0.0, 1.0);
            if coverage > 0.0 {
                blend(rgba, width, px, py, color, coverage);
            }
        }
    }
}

/// Stroke a circle outline of `stroke_width` with anti-aliased edges.
///
/// Exact port of `raster2d.ts::strokeRing`.
pub fn stroke_ring(
    rgba: &mut [u8],
    width: usize,
    height: usize,
    cx: f64,
    cy: f64,
    r: f64,
    stroke_width: f64,
    color: Rgba,
) {
    if width == 0 || height == 0 || rgba.len() < width * height * 4 {
        return;
    }
    let half = stroke_width * 0.5;
    let reach = r + half + 1.0;
    let bx0 = clamp_pixel_lo(cx - reach, width);
    let by0 = clamp_pixel_lo(cy - reach, height);
    let bx1 = clamp_pixel_hi(cx + reach, width);
    let by1 = clamp_pixel_hi(cy + reach, height);
    if bx1 < 0 || by1 < 0 || bx0 > bx1 as usize || by0 > by1 as usize {
        return;
    }
    let bx1 = bx1 as usize;
    let by1 = by1 as usize;
    for py in by0..=by1 {
        for px in bx0..=bx1 {
            let d = (hypot2((px as f64) + 0.5 - cx, (py as f64) + 0.5 - cy) - r).abs();
            let coverage = (half + 0.5 - d).clamp(0.0, 1.0);
            if coverage > 0.0 {
                blend(rgba, width, px, py, color, coverage);
            }
        }
    }
}

/// Box-average a supersampled RGBA canvas down to `out_width x out_height`.
///
/// Exact port of `drawing-raster.ts::downsample`.
pub fn downsample(
    src_rgba: &[u8],
    src_width: usize,
    out_width: usize,
    out_height: usize,
    factor: usize,
) -> Vec<u8> {
    if out_width == 0 || out_height == 0 || factor == 0 {
        return Vec::new();
    }
    let mut out = vec![0u8; out_width * out_height * 4];
    let area = (factor * factor) as f64;
    for y in 0..out_height {
        for x in 0..out_width {
            let mut r = 0u32;
            let mut g = 0u32;
            let mut b = 0u32;
            for sy in 0..factor {
                let row = (y * factor + sy) * src_width;
                for sx in 0..factor {
                    let i = (row + x * factor + sx) * 4;
                    r += src_rgba[i] as u32;
                    g += src_rgba[i + 1] as u32;
                    b += src_rgba[i + 2] as u32;
                }
            }
            let o = (y * out_width + x) * 4;
            out[o] = js_round_u8((r as f64) / area);
            out[o + 1] = js_round_u8((g as f64) / area);
            out[o + 2] = js_round_u8((b as f64) / area);
            out[o + 3] = 255;
        }
    }
    out
}

// ---- Drawing Check: Mask Fill & Silhouette IoU --------------------------------------------

/// Overlap of two equal-size boolean masks (nonzero = inside).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct MaskIoU {
    pub iou: f64,
    pub only_a: usize,
    pub only_b: usize,
}

/// Uniform raster grid for silhouette masks (`drawing-check.ts::Grid`).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct MaskGrid {
    pub u0: f64,
    pub v0: f64,
    pub w: usize,
    pub h: usize,
    pub cell: f64,
}

/// Pinhole perspective camera specification (`views.ts::PerspectiveView`).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct PerspectiveView {
    pub eye: Vec3,
    pub target: Vec3,
    pub up: Vec3,
    pub fov_y: f64,
    pub pixels: usize,
}

/// Intersection over union of two equal-size boolean masks; two empty masks score 1.
///
/// Exact port of `drawing-check.ts::maskIoU`.
pub fn mask_iou(a: &[u8], b: &[u8]) -> Result<MaskIoU, DrawingError> {
    if a.len() != b.len() {
        return Err(DrawingError::invalid_argument(
            "masks of equal size",
            format!("{{\"a\":{},\"b\":{}}}", a.len(), b.len()),
        ));
    }
    let mut both = 0usize;
    let mut only_a = 0usize;
    let mut only_b = 0usize;
    for (&av, &bv) in a.iter().zip(b.iter()) {
        let x = av != 0;
        let y = bv != 0;
        if x && y {
            both += 1;
        } else if x {
            only_a += 1;
        } else if y {
            only_b += 1;
        }
    }
    let union = both + only_a + only_b;
    Ok(MaskIoU {
        iou: if union == 0 {
            1.0
        } else {
            (both as f64) / (union as f64)
        },
        only_a,
        only_b,
    })
}

/// Even-odd fill of a polygon into a mask by cell centers (OR into existing cells).
///
/// Exact port of `drawing-check.ts::fill`.
pub fn mask_fill(mask: &mut [u8], g: MaskGrid, poly: &[[f64; 2]]) {
    if poly.len() < 3 || g.w == 0 || g.h == 0 || !(g.cell > 0.0) || mask.len() < g.w * g.h {
        return;
    }
    let mut min_v = f64::INFINITY;
    let mut max_v = f64::NEG_INFINITY;
    for p in poly {
        if p[1] < min_v {
            min_v = p[1];
        }
        if p[1] > max_v {
            max_v = p[1];
        }
    }
    let j0 = clamp_pixel_lo((min_v - g.v0) / g.cell, g.h);
    let j1 = clamp_pixel_hi((max_v - g.v0) / g.cell, g.h);
    if j1 < 0 || j0 > j1 as usize {
        return;
    }
    let j1 = j1 as usize;
    let max_i = (g.w as isize) - 1;
    let mut xs: Vec<f64> = Vec::new();
    let n = poly.len();

    for j in j0..=j1 {
        let y = g.v0 + ((j as f64) + 0.5) * g.cell;
        xs.clear();
        for k in 0..n {
            let a = poly[k];
            let b = poly[(k + 1) % n];
            if (a[1] > y) == (b[1] > y) {
                continue;
            }
            xs.push(a[0] + ((y - a[1]) * (b[0] - a[0])) / (b[1] - a[1]));
        }
        xs.sort_by(|p, q| p.total_cmp(q));
        let mut k = 0usize;
        while k + 1 < xs.len() {
            let i0_raw = ((xs[k] - g.u0) / g.cell - 0.5).ceil();
            let i1_raw = ((xs[k + 1] - g.u0) / g.cell - 0.5).floor();
            let i0 = if i0_raw <= 0.0 {
                0isize
            } else if i0_raw >= (g.w as f64) {
                g.w as isize
            } else {
                i0_raw as isize
            };
            let i1 = if i1_raw < 0.0 {
                -1isize
            } else if i1_raw >= (max_i as f64) {
                max_i
            } else {
                i1_raw as isize
            };
            if i1 >= i0 {
                let row = j * g.w;
                for i in (i0 as usize)..=(i1 as usize) {
                    mask[row + i] = 1;
                }
            }
            k += 2;
        }
    }
}

/// Projected face loops of a mesh in an orthographic view frame (`drawing-check.ts::projectedFaces`).
pub fn projected_faces(mesh: &EditMesh, frame: &ViewFrame) -> Vec<Vec<[f64; 2]>> {
    mesh.faces()
        .into_iter()
        .map(|f| {
            mesh.face_vertices(f)
                .into_iter()
                .map(|v| {
                    let q = frame.to_view(mesh.position(v));
                    [q[0], q[1]]
                })
                .collect()
        })
        .collect()
}

/// Ortho silhouette IoU of already-projected face loops against drawn outlines.
pub fn polygons_silhouette_iou(
    faces: &[Vec<[f64; 2]>],
    outlines: &[Vec<[f64; 2]>],
    cell: f64,
) -> Result<MaskIoU, DrawingError> {
    if !(cell > 0.0) || !cell.is_finite() {
        return Err(DrawingError::invalid_argument(
            "cell > 0",
            format!(
                "{{\"cell\":{}}}",
                if cell.is_finite() {
                    cell.to_string()
                } else {
                    "null".to_string()
                }
            ),
        ));
    }
    let mut u_min = f64::INFINITY;
    let mut v_min = f64::INFINITY;
    let mut u_max = f64::NEG_INFINITY;
    let mut v_max = f64::NEG_INFINITY;
    let mut any_point = false;
    for poly in faces.iter().chain(outlines.iter()) {
        for &[u, v] in poly {
            any_point = true;
            u_min = u_min.min(u);
            v_min = v_min.min(v);
            u_max = u_max.max(u);
            v_max = v_max.max(v);
        }
    }
    if !any_point {
        return Ok(MaskIoU {
            iou: 1.0,
            only_a: 0,
            only_b: 0,
        });
    }
    let u0 = u_min - 2.0 * cell;
    let v0 = v_min - 2.0 * cell;
    let w_f = ((u_max - u0) / cell).ceil() + 2.0;
    let h_f = ((v_max - v0) / cell).ceil() + 2.0;
    if !w_f.is_finite()
        || !h_f.is_finite()
        || w_f < 0.0
        || h_f < 0.0
        || w_f * h_f > (SILHOUETTE_CELL_LIMIT as f64)
    {
        let w = if w_f.is_finite() && w_f >= 0.0 {
            w_f as usize
        } else {
            usize::MAX
        };
        let h = if h_f.is_finite() && h_f >= 0.0 {
            h_f as usize
        } else {
            usize::MAX
        };
        return Err(DrawingError::work_budget(
            "a silhouette raster has at most 16M cells",
            format!("{{\"w\":{w},\"h\":{h},\"cell\":{cell}}}"),
        ));
    }
    let w = w_f as usize;
    let h = h_f as usize;
    let g = MaskGrid { u0, v0, w, h, cell };
    let mut drawn = vec![0u8; w * h];
    let mut solid = vec![0u8; w * h];
    for outline in outlines {
        mask_fill(&mut drawn, g, outline);
    }
    for face in faces {
        mask_fill(&mut solid, g, face);
    }
    mask_iou(&drawn, &solid)
}

/// Ortho silhouette IoU of `mesh` against drawn outlines (`drawing-check.ts::meshSilhouetteIoU`).
pub fn mesh_silhouette_iou(
    mesh: &EditMesh,
    frame: &ViewFrame,
    outlines: &[Vec<[f64; 2]>],
    cell: f64,
) -> Result<MaskIoU, DrawingError> {
    if !(cell > 0.0) || !cell.is_finite() {
        return Err(DrawingError::invalid_argument(
            "cell > 0",
            format!(
                "{{\"cell\":{}}}",
                if cell.is_finite() {
                    cell.to_string()
                } else {
                    "null".to_string()
                }
            ),
        ));
    }
    let faces = projected_faces(mesh, frame);
    polygons_silhouette_iou(&faces, outlines, cell)
}

#[inline]
fn unit3(a: Vec3) -> Option<Vec3> {
    let l = (a[0] * a[0] + a[1] * a[1] + a[2] * a[2]).sqrt();
    if l.is_finite() && l > 0.0 {
        Some([a[0] / l, a[1] / l, a[2] / l])
    } else {
        None
    }
}

/// Exact port of `views.ts::lookFrame`.
pub fn look_frame(toward: Vec3, up: Vec3) -> Option<ViewFrame> {
    let t = unit3(toward)?;
    let u = unit3(up)?;
    let c = cross(u, t);
    if hypot3(c[0], c[1], c[2]) < 1e-9 {
        return None;
    }
    let right = unit3(c)?;
    let upward = unit3(cross(t, right))?;
    Some(ViewFrame {
        right,
        up: upward,
        toward: t,
    })
}

/// Exact port of `views.ts::perspectiveFrame`.
pub fn perspective_frame(view: &PerspectiveView) -> Option<(ViewFrame, Vec3, f64, usize)> {
    if !(view.fov_y > 0.0 && view.fov_y < 170.0) || view.pixels < 8 || view.pixels > 4096 {
        return None;
    }
    if !view.eye.iter().all(|x| x.is_finite())
        || !view.target.iter().all(|x| x.is_finite())
        || !view.up.iter().all(|x| x.is_finite())
    {
        return None;
    }
    let f = [
        view.target[0] - view.eye[0],
        view.target[1] - view.eye[1],
        view.target[2] - view.eye[2],
    ];
    let frame = look_frame([-f[0], -f[1], -f[2]], view.up)?;
    let a = (view.fov_y * PI) / 360.0;
    Some((frame, view.eye, sin(a) / cos(a), view.pixels))
}

/// Perspective silhouette IoU of `mesh_a` (subject) against `mesh_b` (reference).
///
/// Exact port of `drawing-check.ts::perspectiveIoU` (note: `only_a` counts reference-only
/// cells and `only_b` counts subject-only cells, matching `[b, a]` order in `drawing-check.ts`).
pub fn perspective_iou(
    mesh_a: &EditMesh,
    mesh_b: &EditMesh,
    view: &PerspectiveView,
) -> Result<MaskIoU, DrawingError> {
    let Some((frame, eye, half, pixels)) = perspective_frame(view) else {
        return Err(DrawingError::invalid_argument(
            "a perspective view has eye != target, an up not along the view, fovY in (0, 170) and integer pixels in [8, 4096]",
            "{}".to_string(),
        ));
    };
    let dist = hypot3(
        view.target[0] - eye[0],
        view.target[1] - eye[1],
        view.target[2] - eye[2],
    );
    let g = MaskGrid {
        u0: -half,
        v0: -half,
        w: pixels,
        h: pixels,
        cell: (2.0 * half) / (pixels as f64),
    };
    let mut masks = [vec![0u8; pixels * pixels], vec![0u8; pixels * pixels]];
    let meshes = [mesh_b, mesh_a];
    let mut loop_pts: Vec<[f64; 2]> = Vec::new();

    for (idx, mesh) in meshes.iter().enumerate() {
        let mask = &mut masks[idx];
        for f in mesh.faces() {
            loop_pts.clear();
            for v in mesh.face_vertices(f) {
                let p = mesh.position(v);
                let d = [p[0] - eye[0], p[1] - eye[1], p[2] - eye[2]];
                let q = frame.to_view(d);
                let z = -q[2];
                if !(z > NEAR * dist) {
                    return Err(DrawingError::precondition(
                        "every vertex lies in front of the perspective eye",
                        format!(
                            "{{\"vertex\":[{},{},{}],\"eye\":[{},{},{}]}}",
                            p[0], p[1], p[2], eye[0], eye[1], eye[2]
                        ),
                        Some("move the eye back or aim it at the subject".to_string()),
                    ));
                }
                loop_pts.push([q[0] / z, q[1] / z]);
            }
            mask_fill(mask, g, &loop_pts);
        }
    }

    mask_iou(&masks[0], &masks[1])
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::drawing::DrawingErrorCode;
    use crate::ops::primitives::{append_box, Attribution};

    fn white_canvas(w: usize, h: usize) -> Vec<u8> {
        vec![255u8; w * h * 4]
    }

    #[test]
    fn fill_rings_even_odd_square_with_hole() {
        let mut rgba = white_canvas(20, 20);
        let outer = [[2.0, 2.0], [18.0, 2.0], [18.0, 18.0], [2.0, 18.0]];
        let hole = [[6.0, 6.0], [14.0, 6.0], [14.0, 14.0], [6.0, 14.0]];
        let black = Rgba {
            r: 0.0,
            g: 0.0,
            b: 0.0,
            a: 1.0,
        };
        fill_rings(&mut rgba, 20, 20, &[&outer, &hole], black);

        // Pixel (4, 4) is inside outer and outside hole -> black
        let p_in = (4 * 20 + 4) * 4;
        assert_eq!(&rgba[p_in..p_in + 4], &[0, 0, 0, 255]);
        // Pixel (10, 10) is inside hole -> white
        let p_hole = (10 * 20 + 10) * 4;
        assert_eq!(&rgba[p_hole..p_hole + 4], &[255, 255, 255, 255]);
        // Pixel (0, 0) is outside outer -> white
        assert_eq!(&rgba[0..4], &[255, 255, 255, 255]);
    }

    #[test]
    fn stroke_polyline_dash_disk_ring_and_downsample() {
        let mut rgba = white_canvas(32, 32);
        let red = Rgba {
            r: 255.0,
            g: 0.0,
            b: 0.0,
            a: 1.0,
        };
        stroke_polyline(
            &mut rgba,
            32,
            32,
            &[[2.0, 10.5], [30.0, 10.5]],
            2.0,
            red,
            Some(&[4.0, 4.0]),
            false,
        );
        // x=3 is in first "on" dash (arc ~1.5 < 4), x=7 is in first "off" gap (arc ~5.5 in [4, 8))
        let on_i = (10 * 32 + 3) * 4;
        let off_i = (10 * 32 + 7) * 4;
        assert_eq!(rgba[on_i + 1], 0);
        assert_eq!(rgba[off_i + 1], 255);

        let mut disk_buf = white_canvas(32, 32);
        fill_disk(&mut disk_buf, 32, 32, 16.0, 16.0, 6.0, red);
        let center = (16 * 32 + 16) * 4;
        assert_eq!(&disk_buf[center..center + 3], &[255, 0, 0]);
        assert_eq!(&disk_buf[0..3], &[255, 255, 255]);

        let mut ring_buf = white_canvas(32, 32);
        stroke_ring(&mut ring_buf, 32, 32, 16.0, 16.0, 8.0, 2.0, red);
        // Center of ring stays white, point at radius 8 is painted
        assert_eq!(&ring_buf[center..center + 3], &[255, 255, 255]);
        let on_ring = (16 * 32 + 24) * 4;
        assert!(ring_buf[on_ring + 1] < 50);

        // Downsample 2x2: average of [0,0,0] and [255,255,255]
        let mut ss = vec![255u8; 4 * 4 * 4];
        for i in [0, 1] {
            ss[i * 4] = 0;
            ss[i * 4 + 1] = 0;
            ss[i * 4 + 2] = 0;
        }
        let ds = downsample(&ss, 4, 2, 2, 2);
        // Top-left 2x2 has two 0s and two 255s -> 510 / 4 = 127.5 -> JS Math.round(127.5) = 128
        assert_eq!(&ds[0..4], &[128, 128, 128, 255]);
    }

    #[test]
    fn mask_iou_and_mesh_silhouette_iou_match_ts_tests() {
        let r = mask_iou(&[1, 1, 0, 0], &[0, 1, 1, 0]).unwrap();
        assert!((r.iou - (1.0 / 3.0)).abs() < 1e-12);
        assert_eq!(r.only_a, 1);
        assert_eq!(r.only_b, 1);
        assert_eq!(mask_iou(&[0, 0], &[0, 0]).unwrap().iou, 1.0);
        assert_eq!(
            mask_iou(&[1, 0], &[1, 0, 0]).unwrap_err().code,
            DrawingErrorCode::InvalidArgument
        );

        let mut m = EditMesh::new();
        append_box(
            &mut m,
            [1.0, 1.0, 1.0],
            [1, 1, 1],
            [0.0, 0.0, 0.0],
            Attribution::default(),
        )
        .unwrap();
        let sq = |h: f64| vec![[-h, -h], [h, -h], [h, h], [-h, h]];
        let fit = mesh_silhouette_iou(&m, &ViewFrame::FRONT, &[sq(0.5)], 0.005).unwrap();
        assert!(fit.iou > 0.98, "expected fit iou > 0.98, got {}", fit.iou);

        let big = mesh_silhouette_iou(&m, &ViewFrame::FRONT, &[sq(0.6)], 0.005).unwrap();
        assert!(
            (big.iou - (1.0 / 1.44)).abs() < 0.02,
            "expected big iou ~0.694, got {}",
            big.iou
        );
        assert_eq!(big.only_b, 0);
    }

    #[test]
    fn perspective_iou_matches_identical_and_rejects_behind_eye() {
        let mut a = EditMesh::new();
        append_box(
            &mut a,
            [1.0, 1.0, 1.0],
            [1, 1, 1],
            [0.0, 0.0, 0.0],
            Attribution::default(),
        )
        .unwrap();
        let view = PerspectiveView {
            eye: [0.0, 0.0, 4.0],
            target: [0.0, 0.0, 0.0],
            up: [0.0, 1.0, 0.0],
            fov_y: 50.0,
            pixels: 64,
        };
        let same = perspective_iou(&a, &a, &view).unwrap();
        assert_eq!(same.iou, 1.0);
        assert_eq!(same.only_a, 0);
        assert_eq!(same.only_b, 0);

        let bad_view = PerspectiveView {
            eye: [0.0, 0.0, 0.0],
            target: [0.0, 0.0, -2.0],
            up: [0.0, 1.0, 0.0],
            fov_y: 50.0,
            pixels: 64,
        };
        let err = perspective_iou(&a, &a, &bad_view).unwrap_err();
        assert_eq!(err.code, DrawingErrorCode::Precondition);
    }
}
