//! Lean solid generators (`capsule`, `extrude2d` with holes & steps) over `EditMesh`.

use crate::error::KernelError;
use crate::mesh::geom::Vec3;
use crate::mesh::triangulate::triangulate_loop;
use crate::mesh::{EditMesh, EDGE_SHARP};
use crate::ops::primitives::{add_attributed_faces, revolve_surface_full, Attribution};
use crate::ops::shapes::append_extrude_polygon;

/// Append a Y-up watertight capsule centered at `center`.
/// Total height is `length + 2 * radius` (`length == 0` produces a sphere).
pub fn append_capsule(
    mesh: &mut EditMesh,
    radius: f64,
    cyl_length: f64,
    cap_segments: u32,
    radial_segments: u32,
    center: Vec3,
    attr: Attribution,
) -> Result<Vec<i32>, KernelError> {
    if !radius.is_finite() || radius <= 0.0 {
        return Err(KernelError::invalid_value(
            "radius",
            "capsule radius must be finite and > 0",
        ));
    }
    if !cyl_length.is_finite() || cyl_length < 0.0 {
        return Err(KernelError::invalid_value(
            "length",
            "capsule length must be finite and >= 0",
        ));
    }
    if center.iter().any(|c| !c.is_finite()) {
        return Err(KernelError::invalid_value(
            "center",
            "capsule center must be finite",
        ));
    }
    let caps = cap_segments.max(2);
    let rad_segs = radial_segments.max(6);
    let half = 0.5 * cyl_length;
    let half_pi = std::f64::consts::FRAC_PI_2;
    let mut profile: Vec<[f64; 2]> = Vec::with_capacity((caps * 2 + 2) as usize);

    // Lower hemisphere: south pole (-pi/2) up to equator (0) at y = -half.
    profile.push([0.0, -half - radius]);
    for k in 1..=caps {
        let t = (k as f64) / (caps as f64);
        let theta = -half_pi + half_pi * t;
        profile.push([radius * theta.cos(), -half + radius * theta.sin()]);
    }
    // Upper hemisphere: equator (0) at y = +half up to north pole (+pi/2).
    if cyl_length > 0.0 {
        profile.push([radius, half]);
    }
    for k in 1..caps {
        let t = (k as f64) / (caps as f64);
        let theta = half_pi * t;
        profile.push([radius * theta.cos(), half + radius * theta.sin()]);
    }
    profile.push([0.0, half + radius]);

    let rep = revolve_surface_full(
        mesh,
        &profile,
        rad_segs,
        360.0,
        0.0,
        true,
        "side",
        "bottom",
        "top",
        attr,
        |x, y, z| [x + center[0], y + center[1], z + center[2]],
    )?;
    Ok(rep.faces)
}

fn signed_area_2d(pts: &[[f64; 2]]) -> f64 {
    let n = pts.len();
    let mut sum = 0.0;
    for i in 0..n {
        let a = pts[i];
        let b = pts[(i + 1) % n];
        sum += a[0] * b[1] - a[1] * b[0];
    }
    0.5 * sum
}

fn point_in_triangle_2d(p: [f64; 2], a: [f64; 2], b: [f64; 2], c: [f64; 2]) -> bool {
    let cross2 = |u: [f64; 2], v: [f64; 2], w: [f64; 2]| {
        (v[0] - u[0]) * (w[1] - u[1]) - (v[1] - u[1]) * (w[0] - u[0])
    };
    let d1 = cross2(a, b, p);
    let d2 = cross2(b, c, p);
    let d3 = cross2(c, a, p);
    d1 >= -1e-12 && d2 >= -1e-12 && d3 >= -1e-12
}

/// Bridge one CW hole into a CCW outer polygon using Eberly's rightmost-vertex ray test.
fn merge_hole_into_outer(
    outer_pts: &[usize],
    hole_pts: &[usize],
    coords: &[[f64; 2]],
) -> Result<Vec<usize>, KernelError> {
    let (h_idx, &h_vert) = hole_pts
        .iter()
        .enumerate()
        .max_by(|(_, &a), (_, &b)| coords[a][0].total_cmp(&coords[b][0]))
        .ok_or_else(|| KernelError::invalid_value("holes", "empty hole loop"))?;
    let m = coords[h_vert];

    let n = outer_pts.len();
    let mut best_x = f64::INFINITY;
    let mut hit_edge: Option<usize> = None;
    let mut hit_vert: Option<usize> = None;
    let mut hit_pt = m;

    for i in 0..n {
        let a = coords[outer_pts[i]];
        let b = coords[outer_pts[(i + 1) % n]];
        if (a[1] - m[1]).abs() < 1e-12 && a[0] >= m[0] && a[0] < best_x {
            best_x = a[0];
            hit_vert = Some(i);
            hit_edge = None;
            hit_pt = a;
            continue;
        }
        let dy = b[1] - a[1];
        if dy.abs() < 1e-12 {
            continue;
        }
        let lo = a[1].min(b[1]);
        let hi = a[1].max(b[1]);
        if m[1] < lo - 1e-12 || m[1] > hi + 1e-12 {
            continue;
        }
        let t = (m[1] - a[1]) / dy;
        if !(0.0..=1.0).contains(&t) {
            continue;
        }
        let ix = a[0] + t * (b[0] - a[0]);
        if ix >= m[0] - 1e-12 && ix < best_x {
            best_x = ix;
            hit_pt = [ix, m[1]];
            if t <= 1e-9 {
                hit_vert = Some(i);
                hit_edge = None;
            } else if t >= 1.0 - 1e-9 {
                hit_vert = Some((i + 1) % n);
                hit_edge = None;
            } else {
                hit_vert = None;
                hit_edge = Some(i);
            }
        }
    }

    let bridge_outer_pos = if let Some(v) = hit_vert {
        v
    } else if let Some(e) = hit_edge {
        let a = outer_pts[e];
        let b = outer_pts[(e + 1) % n];
        let p_idx = if coords[a][0] >= coords[b][0] {
            e
        } else {
            (e + 1) % n
        };
        let p = coords[outer_pts[p_idx]];
        let (ta, tb, tc) = if p[1] >= m[1] {
            (m, hit_pt, p)
        } else {
            (m, p, hit_pt)
        };
        let mut best_pos = p_idx;
        let mut best_tan = f64::INFINITY;
        for i in 0..n {
            if i == p_idx {
                continue;
            }
            let r = coords[outer_pts[i]];
            if r[0] < m[0] - 1e-12 {
                continue;
            }
            let prev = coords[outer_pts[(i + n - 1) % n]];
            let next = coords[outer_pts[(i + 1) % n]];
            // Reflex check (CCW outer): cross(prev, r, next) < 0
            let orient = (r[0] - prev[0]) * (next[1] - r[1]) - (r[1] - prev[1]) * (next[0] - r[0]);
            if orient >= 0.0 {
                continue;
            }
            if !point_in_triangle_2d(r, ta, tb, tc) {
                continue;
            }
            let dx = (r[0] - m[0]).max(1e-12);
            let tan_ang = (r[1] - m[1]).abs() / dx;
            if tan_ang < best_tan {
                best_tan = tan_ang;
                best_pos = i;
            }
        }
        best_pos
    } else {
        return Err(KernelError::invalid_value(
            "holes",
            "hole lies outside outer contour",
        ));
    };

    let mut merged = Vec::with_capacity(n + hole_pts.len() + 2);
    for i in 0..=bridge_outer_pos {
        merged.push(outer_pts[i]);
    }
    for k in 0..=hole_pts.len() {
        merged.push(hole_pts[(h_idx + k) % hole_pts.len()]);
    }
    merged.push(outer_pts[bridge_outer_pos]);
    for i in (bridge_outer_pos + 1)..n {
        merged.push(outer_pts[i]);
    }
    Ok(merged)
}

/// Extrude a 2D contour (`loop_lens[0]` = outer ring, `loop_lens[1..]` = hole rings) along `+Z` (or `-Z` for negative `depth`).
pub fn append_extrude2d(
    mesh: &mut EditMesh,
    points: &[[f64; 2]],
    loop_lens: &[usize],
    depth: f64,
    steps: usize,
    attr: Attribution,
) -> Result<Vec<i32>, KernelError> {
    if !depth.is_finite() || depth == 0.0 {
        return Err(KernelError::invalid_value(
            "depth",
            "extrude depth must be finite and non-zero",
        ));
    }
    if steps < 1 {
        return Err(KernelError::invalid_value("steps", "steps must be >= 1"));
    }
    if points.iter().flatten().any(|c| !c.is_finite()) {
        return Err(KernelError::invalid_value(
            "points",
            "contour coordinates must be finite",
        ));
    }
    if loop_lens.is_empty() {
        return Err(KernelError::invalid_value(
            "loops",
            "at least one outer loop is required",
        ));
    }
    let total: usize = loop_lens.iter().sum();
    if total != points.len() {
        return Err(KernelError::invalid_value(
            "loops",
            "sum of loop lengths must equal point count",
        ));
    }
    if loop_lens.iter().any(|&l| l < 3) {
        return Err(KernelError::invalid_value(
            "loops",
            "every loop needs at least 3 vertices",
        ));
    }
    if loop_lens.len() == 1 && steps == 1 {
        return append_extrude_polygon(mesh, points, depth, attr);
    }

    // Split and normalize windings: outer CCW, holes CW.
    let mut rings: Vec<Vec<usize>> = Vec::with_capacity(loop_lens.len());
    let mut cursor = 0usize;
    for (li, &len) in loop_lens.iter().enumerate() {
        let slice = &points[cursor..cursor + len];
        let area = signed_area_2d(slice);
        if !area.is_finite() || area.abs() <= 1e-12 {
            return Err(KernelError::degenerate(
                "points",
                "contour loop must have non-zero area",
            ));
        }
        let mut ring: Vec<usize> = (cursor..cursor + len).collect();
        if (li == 0 && area < 0.0) || (li > 0 && area > 0.0) {
            ring.reverse();
        }
        rings.push(ring);
        cursor += len;
    }

    // Order holes by descending max-X so Eberly bridging never hits an unmerged hole.
    let mut merged = rings[0].clone();
    if rings.len() > 1 {
        let mut holes: Vec<Vec<usize>> = rings[1..].to_vec();
        holes.sort_by(|a, b| {
            let max_a = a.iter().map(|&i| points[i][0]).fold(f64::NEG_INFINITY, f64::max);
            let max_b = b.iter().map(|&i| points[i][0]).fold(f64::NEG_INFINITY, f64::max);
            max_b.total_cmp(&max_a)
        });
        for hole in &holes {
            merged = merge_hole_into_outer(&merged, hole, points)?;
        }
    }

    let cap_pts3: Vec<Vec3> = merged.iter().map(|&i| [points[i][0], points[i][1], 0.0]).collect();
    let cap_tris = triangulate_loop(&cap_pts3).ok_or_else(|| {
        KernelError::degenerate("points", "failed to triangulate extruded 2D contour")
    })?;

    // Create ring vertex layers across z0..z1.
    let z0 = if depth > 0.0 { 0.0 } else { depth };
    let z1 = if depth > 0.0 { depth } else { 0.0 };
    let mut layers: Vec<Vec<i32>> = Vec::with_capacity(steps + 1);
    for s in 0..=steps {
        let z = z0 + (z1 - z0) * (s as f64) / (steps as f64);
        let mut verts = Vec::with_capacity(points.len());
        for &[x, y] in points {
            verts.push(mesh.add_vertex(x, y, z)?);
        }
        layers.push(verts);
    }

    let mut created = Vec::new();
    // Bottom & top caps (emitted as triangles so holes never rely on bridged face dedup).
    let bot_layer = &layers[0];
    let top_layer = &layers[steps];
    let mut bot_tris = Vec::with_capacity(cap_tris.len() / 3);
    let mut top_tris = Vec::with_capacity(cap_tris.len() / 3);
    for ch in cap_tris.chunks_exact(3) {
        let ia = merged[ch[0]];
        let ib = merged[ch[1]];
        let ic = merged[ch[2]];
        if ia == ib || ib == ic || ic == ia {
            continue;
        }
        bot_tris.push(vec![bot_layer[ic], bot_layer[ib], bot_layer[ia]]);
        top_tris.push(vec![top_layer[ia], top_layer[ib], top_layer[ic]]);
    }
    created.extend(add_attributed_faces(mesh, &bot_tris, attr, "bottom")?);
    created.extend(add_attributed_faces(mesh, &top_tris, attr, "top")?);

    // Side walls along each normalized ring.
    let mut side_loops = Vec::with_capacity(points.len() * steps);
    for ring in &rings {
        let rn = ring.len();
        for s in 0..steps {
            let l0 = &layers[s];
            let l1 = &layers[s + 1];
            for i in 0..rn {
                let j = (i + 1) % rn;
                let a = ring[i];
                let b = ring[j];
                side_loops.push(vec![l0[a], l0[b], l1[b], l1[a]]);
            }
        }
    }
    created.extend(add_attributed_faces(mesh, &side_loops, attr, "side")?);

    // Mark cap rims sharp.
    for ring in &rings {
        let rn = ring.len();
        for layer in [bot_layer, top_layer] {
            for i in 0..rn {
                let a = layer[ring[i]];
                let b = layer[ring[(i + 1) % rn]];
                let h = mesh.find_half(a, b);
                if h >= 0 {
                    mesh.e_flags[(h >> 1) as usize] |= EDGE_SHARP;
                }
            }
        }
    }
    Ok(created)
}
