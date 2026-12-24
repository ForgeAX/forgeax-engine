//! Silhouette mask rasterization and IoU kernels (`drawing-check.ts`).

use std::f64::consts::PI;

use crate::dmath::{cos, hypot3, sin};
use crate::drawing::{DrawingError, ViewFrame};
use crate::mesh::geom::{cross, Vec3};
use crate::mesh::EditMesh;

/// Maximum cells in a silhouette IoU raster (`drawing-check.ts`).
pub const SILHOUETTE_CELL_LIMIT: usize = 16_000_000;

/// Nearest image depth of a perspective view as a fraction of eye-target distance.
const NEAR: f64 = 1e-3;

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
