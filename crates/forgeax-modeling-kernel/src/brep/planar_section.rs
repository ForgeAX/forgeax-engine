//! Planar polygon sectioning by a plane, matching `@forgeax/engine-modeling`'s
//! `src/brep/planar-section.ts`.

use std::cmp::Ordering;

use crate::brep::split::split_planar_polygon;
use crate::brep::types::{brep_fail, json_quote, BrepDetailCode, Frame};
use crate::brep::vec::{cross3, dot3, sub3, unit3, P3};
use crate::ops::bevel_full::BevelError;
use crate::ops::remesh_query::orient2d;

fn refuse<T>(reason: &str, extra_json: Option<&str>) -> Result<T, BevelError> {
    let mut fields = format!(
        "\"reason\":{}",
        json_quote(&format!("planar-cross-{reason}"))
    );
    if let Some(extra) = extra_json {
        let trimmed = extra.trim();
        if !trimmed.is_empty() {
            fields.push(',');
            fields.push_str(trimmed);
        }
    }
    brep_fail(
        BrepDetailCode::SsiUnsupported,
        "a closed planar crossing boolean",
        Some(&fields),
    )
}

#[inline]
fn fmt_json_f64(v: f64) -> String {
    if !v.is_finite() {
        "null".to_string()
    } else if v == 0.0 {
        "0".to_string()
    } else {
        format!("{v}")
    }
}

/// Distances at or below this band are rounding of an exact zero: the point lies on the plane.
pub fn numerical_band(polygon: &[P3], plane: &Frame) -> f64 {
    let mut scale = 1.0_f64;
    for point in polygon {
        scale = scale
            .max(point[0].abs())
            .max(point[1].abs())
            .max(point[2].abs());
    }
    for &value in &plane.o {
        scale = scale.max(value.abs());
    }
    f64::EPSILON * scale * 64.0
}

fn newell(poly: &[P3]) -> P3 {
    let n = poly.len();
    let mut out = [0.0, 0.0, 0.0];
    for i in 0..n {
        let a = poly[i];
        let b = poly[(i + 1) % n];
        out[0] += (a[1] - b[1]) * (a[2] + b[2]);
        out[1] += (a[2] - b[2]) * (a[0] + b[0]);
        out[2] += (a[0] - b[0]) * (a[1] + b[1]);
    }
    out
}

/// Drops the dominant normal axis; coordinates are copied, so the 2D predicates stay exact.
#[inline]
fn dominant_axis(normal: P3) -> usize {
    let nx = normal[0].abs();
    let ny = normal[1].abs();
    let nz = normal[2].abs();
    if nx >= ny && nx >= nz {
        0
    } else if ny >= nz {
        1
    } else {
        2
    }
}

#[inline]
fn project_drop_axis(p: P3, axis: usize) -> (f64, f64) {
    match axis {
        0 => (p[1], p[2]),
        1 => (p[2], p[0]),
        _ => (p[0], p[1]),
    }
}

/// Non-zero winding number with exact orientation tests; `p` must not lie on the boundary.
fn strictly_inside(ring: &[P3], p: P3, normal: P3) -> bool {
    let axis = dominant_axis(normal);
    let (px, py) = project_drop_axis(p, axis);
    let mut winding: i32 = 0;
    let n = ring.len();
    for i in 0..n {
        let (ax, ay) = project_drop_axis(ring[i], axis);
        let (bx, by) = project_drop_axis(ring[(i + 1) % n], axis);
        if ay <= py {
            if by > py && orient2d(ax, ay, bx, by, px, py) > 0.0 {
                winding += 1;
            }
        } else if by <= py && orient2d(ax, ay, bx, by, px, py) < 0.0 {
            winding -= 1;
        }
    }
    winding != 0
}

#[derive(Debug, Clone, Copy)]
struct Site {
    id: usize,
    index: usize,
    s: f64,
}

/// Sections a simple planar polygon by a plane, including the degenerate positions a repeated cut
/// produces. Each vertex is classified on, above, or below the plane (the band only absorbs
/// rounding; a distance between the band and `tol` is refused). New vertices appear only where an
/// edge crosses the plane strictly; a vertex already on the plane is reused as a section site.
/// Along the section line the sites are taken in order, and the stretch between two consecutive
/// sites becomes a chord only when it runs through the polygon interior: a stretch that is a
/// boundary edge already separates the two sides, and a stretch outside the polygon is skipped.
/// The polygon is then split along every chord, and every piece must lie on one side. Returns
/// `Ok(None)` when the plane does not cross the interior (all vertices on one side or on the plane).
pub fn section_polygon(
    polygon: &[P3],
    plane: &Frame,
    tol: f64,
) -> Result<Option<Vec<Vec<P3>>>, BevelError> {
    let signed: Vec<f64> = polygon
        .iter()
        .map(|&p| dot3(sub3(p, plane.o), plane.z))
        .collect();
    let exact = numerical_band(polygon, plane);
    let mut min_grey = f64::INFINITY;
    let mut has_grey = false;
    for &d in &signed {
        let ad = d.abs();
        if ad > exact && ad <= tol {
            has_grey = true;
            if ad < min_grey {
                min_grey = ad;
            }
        }
    }
    if has_grey {
        return refuse(
            "tolerance-contact",
            Some(&format!("\"distance\":{}", fmt_json_f64(min_grey))),
        );
    }

    let side: Vec<i8> = signed
        .iter()
        .map(|&d| {
            if d > exact {
                1
            } else if d < -exact {
                -1
            } else {
                0
            }
        })
        .collect();
    if !side.contains(&1) || !side.contains(&-1) {
        return Ok(None);
    }

    let poly_len = polygon.len();
    let mut ring_pts: Vec<P3> = Vec::with_capacity(poly_len + 4);
    let mut ring_sides: Vec<i8> = Vec::with_capacity(poly_len + 4);
    for i in 0..poly_len {
        let j = (i + 1) % poly_len;
        let a = polygon[i];
        let b = polygon[j];
        ring_pts.push(a);
        ring_sides.push(side[i]);
        if side[i] * side[j] == -1 {
            let da = signed[i];
            let t = da / (da - signed[j]);
            let crossing: P3 = [
                a[0] + (b[0] - a[0]) * t,
                a[1] + (b[1] - a[1]) * t,
                a[2] + (b[2] - a[2]) * t,
            ];
            ring_pts.push(crossing);
            ring_sides.push(0);
        }
    }

    let normal = newell(polygon);
    let direction = unit3(cross3(plane.z, normal));
    if dot3(direction, direction) == 0.0 {
        return refuse("section-direction", None);
    }

    let mut sites: Vec<Site> = ring_pts
        .iter()
        .enumerate()
        .filter(|&(idx, _)| ring_sides[idx] == 0)
        .map(|(idx, &p)| Site {
            id: idx,
            index: idx,
            s: dot3(p, direction),
        })
        .collect();
    sites.sort_by(|x, y| x.s.partial_cmp(&y.s).unwrap_or(Ordering::Equal));

    let n = ring_pts.len();
    let single = sites.len() == 2;
    let mut chords: Vec<(usize, usize)> = Vec::new();
    for k in 0..sites.len().saturating_sub(1) {
        let a = sites[k];
        let b = sites[k + 1];
        if !(b.s - a.s > tol) {
            return refuse("section-coincident-sites", Some(&format!("\"site\":{k}")));
        }
        if (a.index + 1) % n == b.index || (b.index + 1) % n == a.index {
            continue;
        }
        let pa = ring_pts[a.id];
        let pb = ring_pts[b.id];
        let mid: P3 = [
            (pa[0] + pb[0]) / 2.0,
            (pa[1] + pb[1]) / 2.0,
            (pa[2] + pb[2]) / 2.0,
        ];
        // A single chord is split from its first vertex in walk order; several chords keep section order.
        if strictly_inside(&ring_pts, mid, normal) {
            if single && a.index > b.index {
                chords.push((b.id, a.id));
            } else {
                chords.push((a.id, b.id));
            }
        }
    }
    if chords.is_empty() {
        return refuse("section-without-chord", None);
    }

    let mut pieces: Vec<Vec<usize>> = vec![(0..n).collect()];
    for (k, &(p_id, q_id)) in chords.iter().enumerate() {
        let mut placed = false;
        let mut pi = 0;
        while pi < pieces.len() && !placed {
            let piece = &pieces[pi];
            let ia = piece.iter().position(|&id| id == p_id);
            let ib = piece.iter().position(|&id| id == q_id);
            let (Some(ia), Some(ib)) = (ia, ib) else {
                pi += 1;
                continue;
            };
            let piece_pts: Vec<P3> = piece.iter().map(|&id| ring_pts[id]).collect();
            if split_planar_polygon(&piece_pts, ia, ib, tol).is_err() {
                pi += 1;
                continue;
            }
            let plen = piece.len();
            let mut first = Vec::new();
            let mut idx = ia;
            loop {
                first.push(piece[idx]);
                if idx == ib {
                    break;
                }
                idx = (idx + 1) % plen;
            }
            let mut second = Vec::new();
            let mut idx = ib;
            loop {
                second.push(piece[idx]);
                if idx == ia {
                    break;
                }
                idx = (idx + 1) % plen;
            }
            pieces.splice(pi..=pi, [first, second]);
            placed = true;
        }
        if !placed {
            return refuse("chord-split", Some(&format!("\"chord\":{k}")));
        }
    }

    for piece in &pieces {
        let has_pos = piece.iter().any(|&id| ring_sides[id] == 1);
        let has_neg = piece.iter().any(|&id| ring_sides[id] == -1);
        if has_pos && has_neg {
            return refuse("section-two-sided-piece", None);
        }
    }

    let out: Vec<Vec<P3>> = pieces
        .into_iter()
        .map(|piece| piece.into_iter().map(|id| ring_pts[id]).collect())
        .collect();
    Ok(Some(out))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn plane_frame(o: P3, z: P3) -> Frame {
        let z = unit3(z);
        let seed = if z[0].abs() < 0.9 {
            [1.0, 0.0, 0.0]
        } else {
            [0.0, 1.0, 0.0]
        };
        let x = unit3(cross3(z, seed));
        let y = cross3(z, x);
        Frame { o, x, y, z }
    }

    fn poly_area_z(poly: &[P3]) -> f64 {
        let mut s = 0.0;
        for i in 0..poly.len() {
            let a = poly[i];
            let b = poly[(i + 1) % poly.len()];
            s += a[0] * b[1] - b[0] * a[1];
        }
        0.5 * s
    }

    #[test]
    fn numerical_band_scales_with_coordinates_and_plane_origin() {
        let sq = [
            [0.0, 0.0, 0.0],
            [1.0, 0.0, 0.0],
            [1.0, 1.0, 0.0],
            [0.0, 1.0, 0.0],
        ];
        let p0 = plane_frame([0.0, 0.0, 0.0], [1.0, 0.0, 0.0]);
        assert_eq!(numerical_band(&sq, &p0), f64::EPSILON * 64.0);

        let p1 = plane_frame([100.0, 0.0, 0.0], [1.0, 0.0, 0.0]);
        assert_eq!(numerical_band(&sq, &p1), f64::EPSILON * 100.0 * 64.0);
    }

    #[test]
    fn section_polygon_splits_convex_square_through_edges_and_through_vertices() {
        let sq = [
            [0.0, 0.0, 0.0],
            [2.0, 0.0, 0.0],
            [2.0, 2.0, 0.0],
            [0.0, 2.0, 0.0],
        ];
        let tol = 1e-7;

        // Cut down x = 1: two halves of area 2 each.
        let cut_mid = plane_frame([1.0, 0.0, 0.0], [1.0, 0.0, 0.0]);
        let pieces = section_polygon(&sq, &cut_mid, tol)
            .expect("ok")
            .expect("split");
        assert_eq!(pieces.len(), 2);
        let total_area: f64 = pieces.iter().map(|p| poly_area_z(p)).sum();
        assert!((total_area - 4.0).abs() < 1e-12);
        assert!((poly_area_z(&pieces[0]) - 2.0).abs() < 1e-12);
        assert!((poly_area_z(&pieces[1]) - 2.0).abs() < 1e-12);

        // Diagonal cut through vertices (0, 0) and (2, 2): reuses existing vertices, yields two triangles.
        let diag = plane_frame([0.0, 0.0, 0.0], [1.0, -1.0, 0.0]);
        let tris = section_polygon(&sq, &diag, tol)
            .expect("ok")
            .expect("diagonal split");
        assert_eq!(tris.len(), 2);
        assert_eq!(tris[0].len(), 3);
        assert_eq!(tris[1].len(), 3);
        let area_sum: f64 = tris.iter().map(|p| poly_area_z(p)).sum();
        assert!((area_sum - 4.0).abs() < 1e-12);
    }

    #[test]
    fn section_polygon_returns_none_when_plane_misses_or_touches_boundary_only() {
        let sq = [
            [0.0, 0.0, 0.0],
            [2.0, 0.0, 0.0],
            [2.0, 2.0, 0.0],
            [0.0, 2.0, 0.0],
        ];
        let tol = 1e-7;

        // Plane x = 5: strictly outside.
        assert!(section_polygon(&sq, &plane_frame([5.0, 0.0, 0.0], [1.0, 0.0, 0.0]), tol)
            .expect("ok")
            .is_none());

        // Plane x = 0: vertices are on or above, none below.
        assert!(section_polygon(&sq, &plane_frame([0.0, 0.0, 0.0], [1.0, 0.0, 0.0]), tol)
            .expect("ok")
            .is_none());
    }

    #[test]
    fn section_polygon_refuses_tolerance_contact_in_grey_band() {
        let sq = [
            [0.0, 0.0, 0.0],
            [2.0, 0.0, 0.0],
            [2.0, 2.0, 0.0],
            [0.0, 2.0, 0.0],
        ];
        let tol = 1e-6;
        // Vertex at x=0 is 5e-8 away from plane x=5e-8: between numerical_band and tol.
        let near = plane_frame([5e-8, 0.0, 0.0], [1.0, 0.0, 0.0]);
        let err = section_polygon(&sq, &near, tol).unwrap_err();
        assert_eq!(err.code, "model-partial");
        assert!(err
            .detail_json
            .contains("\"reason\":\"planar-cross-tolerance-contact\""));
    }

    #[test]
    fn section_polygon_splits_non_convex_u_shape_with_multiple_chords() {
        // U-shape in XY: outer [0..4] x [0..3], notch [1..3] x [1..3].
        // Cutting at y = 2 splits the two upright arms with two chords and leaves 3 pieces.
        let u_shape = [
            [0.0, 0.0, 0.0],
            [4.0, 0.0, 0.0],
            [4.0, 3.0, 0.0],
            [3.0, 3.0, 0.0],
            [3.0, 1.0, 0.0],
            [1.0, 1.0, 0.0],
            [1.0, 3.0, 0.0],
            [0.0, 3.0, 0.0],
        ];
        let tol = 1e-7;
        let cut = plane_frame([0.0, 2.0, 0.0], [0.0, 1.0, 0.0]);
        let pieces = section_polygon(&u_shape, &cut, tol)
            .expect("ok")
            .expect("multi-chord split");
        assert_eq!(pieces.len(), 3);
        let total_area: f64 = pieces.iter().map(|p| poly_area_z(p)).sum();
        // U-shape area = 4*3 - 2*2 = 8.0
        assert!((total_area - 8.0).abs() < 1e-12);
    }
}
