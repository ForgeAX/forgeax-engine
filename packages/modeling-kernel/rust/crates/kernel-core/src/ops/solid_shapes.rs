//! Lean solid generators (`capsule`, `extrude2d` with holes & steps) over `EditMesh`.

use crate::error::KernelError;
use crate::mesh::geom::{dot, face_normal, faces_volume_about, Vec3};
use crate::mesh::rewrite::merge_flags;
use crate::mesh::triangulate::triangulate_loop;
use crate::mesh::{CornerChannelKind, EditMesh, EDGE_SEAM, EDGE_SHARP, NONE};
use crate::ops::primitives::{
    add_attributed_faces, check_primitive_size, planar_cap_uv, revolve_surface_full, Attribution,
};
use crate::ops::shapes::append_extrude_polygon;
use crate::ops::sweep_prep::{crossing_edges_2d, segments_cross_2d};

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
    if cap_segments < 2 {
        return Err(KernelError::invalid_value(
            "heightSegments",
            "capsule hemisphere segments must be >= 2",
        ));
    }
    if radial_segments < 3 {
        return Err(KernelError::invalid_value(
            "segments",
            "capsule radial segments must be >= 3",
        ));
    }
    let caps = cap_segments;
    let rad_segs = radial_segments;
    let row_count = (u128::from(caps) * 2) + if cyl_length > 0.0 { 1 } else { 0 };
    check_primitive_size(mesh, row_count * u128::from(rad_segs) + 2)?;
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
        let area = signed_area_2d(points);
        if !area.is_finite() || area.abs() <= 1e-12 {
            return Err(KernelError::degenerate(
                "points",
                "contour loop must have non-zero area",
            ));
        }
        check_primitive_size(mesh, (points.len() as u128).saturating_mul(2))?;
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

    // Validate mesh vertex budget before allocating ring vertex layers.
    let est_verts = (points.len() as u128).saturating_mul((steps as u128).saturating_add(1));
    check_primitive_size(mesh, est_verts)?;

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

    // Side walls along each normalized ring (`side` for outer, `hole` for interior loops).
    let mut side_loops = Vec::with_capacity(rings[0].len() * steps);
    let mut hole_loops = Vec::new();
    for (ri, ring) in rings.iter().enumerate() {
        let rn = ring.len();
        for s in 0..steps {
            let l0 = &layers[s];
            let l1 = &layers[s + 1];
            for i in 0..rn {
                let j = (i + 1) % rn;
                let a = ring[i];
                let b = ring[j];
                let quad = vec![l0[a], l0[b], l1[b], l1[a]];
                if ri == 0 {
                    side_loops.push(quad);
                } else {
                    hole_loops.push(quad);
                }
            }
        }
    }
    created.extend(add_attributed_faces(mesh, &side_loops, attr, "side")?);
    if !hole_loops.is_empty() {
        created.extend(add_attributed_faces(mesh, &hole_loops, attr, "hole")?);
    }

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

/// Specification for extrusion with independent `bevel_size` (XY inset/outset) and
/// `bevel_thickness` (vertical Z extent), multi-material slots, metric UVs, and crease flags.
#[derive(Debug, Clone, Copy)]
pub struct ExtrudeBevelSpec<'a> {
    pub points: &'a [[f64; 2]],
    pub loop_lens: &'a [usize],
    pub depth: f64,
    pub steps: usize,
    /// Horizontal bevel width in XY (`>= 0`).
    pub bevel_size: f64,
    /// Vertical bevel extent along Z (`>= 0`).
    pub bevel_thickness: f64,
    /// When `true`, expand outer contour and shrink holes (`outset`); when `false`, inset caps.
    pub outset: bool,
    /// Segments per bevel profile (`>= 1` when either bevel dimension is `> 0`).
    pub bevel_segments: u32,
    /// Optional crease angle in radians for sharp edge flagging.
    pub crease_angle_rad: Option<f64>,
    /// Metric UV multiplier `[u_scale, v_scale]`.
    pub uv_scale: [f64; 2],
    /// Optional per-role material slot overrides (default to `attr.material`).
    pub side_material: Option<i32>,
    pub hole_material: Option<i32>,
    pub top_material: Option<i32>,
    pub bottom_material: Option<i32>,
    pub bevel_material: Option<i32>,
}

/// Face counts per role emitted by [`append_extrude_profile_beveled`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExtrudeBevelReport {
    pub faces: Vec<i32>,
    pub side: usize,
    pub hole: usize,
    pub top: usize,
    pub bottom: usize,
    pub bevel: usize,
}

fn offset_ring_2d(ring: &[[f64; 2]], delta: f64) -> Result<Vec<[f64; 2]>, KernelError> {
    if delta == 0.0 {
        return Ok(ring.to_vec());
    }
    let n = ring.len();
    let mut out = Vec::with_capacity(n);
    for i in 0..n {
        let p_prev = ring[(i + n - 1) % n];
        let p = ring[i];
        let p_next = ring[(i + 1) % n];
        let e0 = [p[0] - p_prev[0], p[1] - p_prev[1]];
        let e1 = [p_next[0] - p[0], p_next[1] - p[1]];
        let l0 = e0[0].hypot(e0[1]);
        let l1 = e1[0].hypot(e1[1]);
        if l0 <= 1e-12 || l1 <= 1e-12 {
            return Err(KernelError::degenerate(
                "points",
                "contour contains a zero-length edge",
            ));
        }
        // Right-hand outward normal: points outside CCW outer ring and into CW hole.
        let n0 = [e0[1] / l0, -e0[0] / l0];
        let n1 = [e1[1] / l1, -e1[0] / l1];
        let denom = 1.0 + n0[0] * n1[0] + n0[1] * n1[1];
        if denom <= 1e-6 {
            return Err(KernelError::degenerate(
                "bevelSize",
                "contour contains a backtracking corner that cannot be offset",
            ));
        }
        let scale = delta / denom;
        let q = [p[0] + (n0[0] + n1[0]) * scale, p[1] + (n0[1] + n1[1]) * scale];
        if !q[0].is_finite() || !q[1].is_finite() {
            return Err(KernelError::degenerate(
                "bevelSize",
                "bevel offset produced non-finite coordinates",
            ));
        }
        out.push(q);
    }
    let orig_sign = signed_area_2d(ring).signum();
    let new_area = signed_area_2d(&out);
    if new_area.abs() <= 1e-12 || new_area.signum() != orig_sign {
        return Err(KernelError::invalid_value(
            "bevelSize",
            "bevel offset inverted or collapsed a contour loop",
        ));
    }
    if crossing_edges_2d(&out).is_some() {
        return Err(KernelError::invalid_value(
            "bevelSize",
            "bevel offset caused a contour loop to self-intersect",
        ));
    }
    Ok(out)
}

fn rings_cross_2d(a: &[[f64; 2]], b: &[[f64; 2]]) -> bool {
    for i in 0..a.len() {
        let a0 = a[i];
        let a1 = a[(i + 1) % a.len()];
        for j in 0..b.len() {
            let b0 = b[j];
            let b1 = b[(j + 1) % b.len()];
            if segments_cross_2d(a0, a1, b0, b1) {
                return true;
            }
        }
    }
    false
}

/// Extrude a 2D polygon with optional holes, independent `bevel_size` / `bevel_thickness`,
/// inset/outset direction, multi-material slots, metric UVs, and crease-angle sharpening.
pub fn append_extrude_profile_beveled(
    mesh: &mut EditMesh,
    spec: &ExtrudeBevelSpec<'_>,
    attr: Attribution,
) -> Result<ExtrudeBevelReport, KernelError> {
    if !spec.depth.is_finite() || spec.depth == 0.0 {
        return Err(KernelError::invalid_value(
            "depth",
            "extrude depth must be finite and non-zero",
        ));
    }
    if spec.steps < 1 {
        return Err(KernelError::invalid_value("steps", "steps must be >= 1"));
    }
    if !spec.bevel_size.is_finite()
        || spec.bevel_size < 0.0
        || !spec.bevel_thickness.is_finite()
        || spec.bevel_thickness < 0.0
    {
        return Err(KernelError::invalid_value(
            "bevel",
            "bevelSize and bevelThickness must be finite and >= 0",
        ));
    }
    if spec.uv_scale.iter().any(|s| !s.is_finite() || *s <= 0.0) {
        return Err(KernelError::invalid_value(
            "uvScale",
            "uvScale entries must be finite and > 0",
        ));
    }
    if let Some(ang) = spec.crease_angle_rad {
        if !ang.is_finite() || !(0.0..=std::f64::consts::PI).contains(&ang) {
            return Err(KernelError::invalid_value(
                "creaseAngleRad",
                "creaseAngleRad must be finite within [0, pi]",
            ));
        }
    }
    let has_bevel = spec.bevel_size > 0.0 || spec.bevel_thickness > 0.0;
    if has_bevel && spec.bevel_segments < 1 {
        return Err(KernelError::invalid_value(
            "bevelSegments",
            "bevelSegments must be >= 1 when bevel is active",
        ));
    }
    if spec.loop_lens.is_empty() || spec.loop_lens.iter().sum::<usize>() != spec.points.len() {
        return Err(KernelError::invalid_value(
            "loops",
            "loop lengths must be non-empty and sum to points.len()",
        ));
    }
    if spec.loop_lens.iter().any(|&l| l < 3)
        || spec.points.iter().flatten().any(|c| !c.is_finite())
    {
        return Err(KernelError::invalid_value(
            "points",
            "every contour loop needs >= 3 finite 2D points",
        ));
    }

    // Normalize base rings: outer CCW, holes CW.
    let mut base_rings: Vec<Vec<[f64; 2]>> = Vec::with_capacity(spec.loop_lens.len());
    let mut cursor = 0usize;
    for (li, &len) in spec.loop_lens.iter().enumerate() {
        let mut ring = spec.points[cursor..cursor + len].to_vec();
        let area = signed_area_2d(&ring);
        if !area.is_finite() || area.abs() <= 1e-12 {
            return Err(KernelError::degenerate(
                "points",
                "contour loop must have non-zero area",
            ));
        }
        if crossing_edges_2d(&ring).is_some() {
            return Err(KernelError::invalid_value(
                "points",
                "contour loop must not self-intersect",
            ));
        }
        if (li == 0 && area < 0.0) || (li > 0 && area > 0.0) {
            ring.reverse();
        }
        base_rings.push(ring);
        cursor += len;
    }

    let z0 = spec.depth.min(0.0);
    let z1 = spec.depth.max(0.0);
    let sign = if spec.outset { 1.0 } else { -1.0 };
    // Build station specs: (z, offset_delta, is_bevel_band_ending_here).
    struct Station {
        z: f64,
        delta: f64,
        v_coord: f64,
    }
    let mut raw_stations: Vec<(f64, f64)> = Vec::new();
    let mut bevel_band = Vec::new();
    if has_bevel {
        let bs = spec.bevel_segments as usize;
        for k in 0..bs {
            let theta = (k as f64) * std::f64::consts::FRAC_PI_2 / (bs as f64);
            let z = z0 - spec.bevel_thickness * theta.cos();
            let delta = sign * spec.bevel_size * (1.0 - theta.sin());
            raw_stations.push((z, delta));
            bevel_band.push(true);
        }
    }
    for s in 0..=spec.steps {
        let z = z0 + (z1 - z0) * (s as f64) / (spec.steps as f64);
        raw_stations.push((z, 0.0));
        if s < spec.steps {
            bevel_band.push(false);
        }
    }
    if has_bevel {
        let bs = spec.bevel_segments as usize;
        for k in 1..=bs {
            let theta = (k as f64) * std::f64::consts::FRAC_PI_2 / (bs as f64);
            let z = z1 + spec.bevel_thickness * theta.sin();
            let delta = sign * spec.bevel_size * (1.0 - theta.cos());
            raw_stations.push((z, delta));
            bevel_band.push(true);
        }
    }
    let mut stations: Vec<Station> = Vec::with_capacity(raw_stations.len());
    let mut run_v = 0.0f64;
    for (idx, &(z, delta)) in raw_stations.iter().enumerate() {
        if idx > 0 {
            let (pz, pd) = raw_stations[idx - 1];
            run_v += (z - pz).hypot(delta - pd);
        }
        stations.push(Station { z, delta, v_coord: run_v });
    }

    // Validate vertex budget before allocating.
    let est_verts = (spec.points.len() as u128).saturating_mul(stations.len() as u128);
    check_primitive_size(mesh, est_verts)?;

    // Build offset rings per station and validate no ring crossing at beveled stations.
    let mut station_rings: Vec<Vec<Vec<[f64; 2]>>> = Vec::with_capacity(stations.len());
    for st in &stations {
        let mut rings_at_st = Vec::with_capacity(base_rings.len());
        for br in &base_rings {
            rings_at_st.push(offset_ring_2d(br, st.delta)?);
        }
        for i in 0..rings_at_st.len() {
            for j in (i + 1)..rings_at_st.len() {
                if rings_cross_2d(&rings_at_st[i], &rings_at_st[j]) {
                    return Err(KernelError::invalid_value(
                        "bevelSize",
                        "bevel offset caused contour loops to cross or touch",
                    ));
                }
            }
        }
        station_rings.push(rings_at_st);
    }

    // Helper to triangulate a cap from one station's rings (outer + optional holes).
    let triangulate_cap = |rings_2d: &[Vec<[f64; 2]>]| -> Result<(Vec<[f64; 2]>, Vec<usize>, Vec<usize>), KernelError> {
        let mut flat = Vec::new();
        let mut local_rings: Vec<Vec<usize>> = Vec::with_capacity(rings_2d.len());
        for r in rings_2d {
            let start = flat.len();
            flat.extend_from_slice(r);
            local_rings.push((start..start + r.len()).collect());
        }
        let mut merged = local_rings[0].clone();
        if local_rings.len() > 1 {
            let mut holes: Vec<Vec<usize>> = local_rings[1..].to_vec();
            holes.sort_by(|a, b| {
                let max_a = a.iter().map(|&i| flat[i][0]).fold(f64::NEG_INFINITY, f64::max);
                let max_b = b.iter().map(|&i| flat[i][0]).fold(f64::NEG_INFINITY, f64::max);
                max_b.total_cmp(&max_a)
            });
            for hole in &holes {
                merged = merge_hole_into_outer(&merged, hole, &flat)?;
            }
        }
        let pts3: Vec<Vec3> = merged.iter().map(|&i| [flat[i][0], flat[i][1], 0.0]).collect();
        let tris = triangulate_loop(&pts3).ok_or_else(|| {
            KernelError::degenerate("points", "failed to triangulate extruded cap")
        })?;
        Ok((flat, merged, tris))
    };
    let (bot_flat, bot_merged, bot_tris_idx) = triangulate_cap(&station_rings[0])?;
    let (top_flat, top_merged, top_tris_idx) =
        triangulate_cap(station_rings.last().unwrap())?;

    // Emit vertices.
    let mut layer_ids: Vec<Vec<Vec<i32>>> = Vec::with_capacity(stations.len());
    for (st, rings_at_st) in stations.iter().zip(station_rings.iter()) {
        let mut r_ids = Vec::with_capacity(rings_at_st.len());
        for ring in rings_at_st {
            let mut ids = Vec::with_capacity(ring.len());
            for &[x, y] in ring {
                ids.push(mesh.add_vertex(x, y, st.z)?);
            }
            r_ids.push(ids);
        }
        layer_ids.push(r_ids);
    }

    let [su, sv] = spec.uv_scale;
    let attr_with_mat = |m: Option<i32>| Attribution {
        material: m.unwrap_or(attr.material),
        ..attr
    };
    let mut all_faces = Vec::new();
    let mut side_count = 0usize;
    let mut hole_count = 0usize;
    let mut bevel_count = 0usize;

    let mut perim_u: Vec<Vec<f64>> = Vec::with_capacity(base_rings.len());
    for br in &base_rings {
        let mut u = Vec::with_capacity(br.len() + 1);
        let mut acc = 0.0f64;
        u.push(0.0);
        for i in 0..br.len() {
            let a = br[i];
            let b = br[(i + 1) % br.len()];
            acc += (b[0] - a[0]).hypot(b[1] - a[1]);
            u.push(acc);
        }
        perim_u.push(u);
    }

    for (s, &is_bevel) in bevel_band.iter().enumerate() {
        let v0 = (stations[s].v_coord * sv) as f32;
        let v1 = (stations[s + 1].v_coord * sv) as f32;
        for ri in 0..base_rings.len() {
            let l0 = &layer_ids[s][ri];
            let l1 = &layer_ids[s + 1][ri];
            let rn = l0.len();
            let mut loops = Vec::with_capacity(rn);
            let mut uvs = Vec::with_capacity(rn);
            for i in 0..rn {
                let j = (i + 1) % rn;
                loops.push(vec![l0[i], l0[j], l1[j], l1[i]]);
                let u0 = (perim_u[ri][i] * su) as f32;
                let u1 = (perim_u[ri][i + 1] * su) as f32;
                uvs.push([[u0, v0], [u1, v0], [u1, v1], [u0, v1]]);
            }
            let (role, mat) = if is_bevel {
                ("bevel", attr_with_mat(spec.bevel_material))
            } else if ri == 0 {
                ("side", attr_with_mat(spec.side_material))
            } else {
                ("hole", attr_with_mat(spec.hole_material))
            };
            let created = add_attributed_faces(mesh, &loops, mat, role)?;
            for (f, q_uv) in created.iter().zip(uvs.iter()) {
                for (h, uv) in mesh.face_halves(*f).into_iter().zip(q_uv.iter()) {
                    mesh.set_corner(CornerChannelKind::Uv0, h, uv);
                }
            }
            if is_bevel {
                bevel_count += created.len();
            } else if ri == 0 {
                side_count += created.len();
            } else {
                hole_count += created.len();
            }
            all_faces.extend(created);
        }
    }

    let flat_ids = |layer: &[Vec<i32>]| -> Vec<i32> {
        let mut out = Vec::new();
        for r in layer {
            out.extend_from_slice(r);
        }
        out
    };
    let bot_ids = flat_ids(&layer_ids[0]);
    let top_ids = flat_ids(layer_ids.last().unwrap());

    let mut bot_loops = Vec::with_capacity(bot_tris_idx.len() / 3);
    let mut bot_uvs = Vec::with_capacity(bot_tris_idx.len() / 3);
    for ch in bot_tris_idx.chunks_exact(3) {
        let ia = bot_merged[ch[0]];
        let ib = bot_merged[ch[1]];
        let ic = bot_merged[ch[2]];
        if ia == ib || ib == ic || ic == ia {
            continue;
        }
        bot_loops.push(vec![bot_ids[ic], bot_ids[ib], bot_ids[ia]]);
        let uv = planar_cap_uv(&[bot_flat[ic], bot_flat[ib], bot_flat[ia]]);
        bot_uvs.push(uv.into_iter().map(|[u, v]| [u * su as f32, v * sv as f32]).collect::<Vec<_>>());
    }
    let bot_faces =
        add_attributed_faces(mesh, &bot_loops, attr_with_mat(spec.bottom_material), "bottom")?;
    for (f, uvs) in bot_faces.iter().zip(bot_uvs.iter()) {
        for (h, uv) in mesh.face_halves(*f).into_iter().zip(uvs.iter()) {
            mesh.set_corner(CornerChannelKind::Uv0, h, uv);
        }
    }
    let bottom_count = bot_faces.len();
    all_faces.extend(bot_faces);

    let mut top_loops = Vec::with_capacity(top_tris_idx.len() / 3);
    let mut top_uvs = Vec::with_capacity(top_tris_idx.len() / 3);
    for ch in top_tris_idx.chunks_exact(3) {
        let ia = top_merged[ch[0]];
        let ib = top_merged[ch[1]];
        let ic = top_merged[ch[2]];
        if ia == ib || ib == ic || ic == ia {
            continue;
        }
        top_loops.push(vec![top_ids[ia], top_ids[ib], top_ids[ic]]);
        let uv = planar_cap_uv(&[top_flat[ia], top_flat[ib], top_flat[ic]]);
        top_uvs.push(uv.into_iter().map(|[u, v]| [u * su as f32, v * sv as f32]).collect::<Vec<_>>());
    }
    let top_faces =
        add_attributed_faces(mesh, &top_loops, attr_with_mat(spec.top_material), "top")?;
    for (f, uvs) in top_faces.iter().zip(top_uvs.iter()) {
        for (h, uv) in mesh.face_halves(*f).into_iter().zip(uvs.iter()) {
            mesh.set_corner(CornerChannelKind::Uv0, h, uv);
        }
    }
    let top_count = top_faces.len();
    all_faces.extend(top_faces);

    // Mark UV seams along vertex 0 of every ring.
    for ri in 0..base_rings.len() {
        for s in 0..bevel_band.len() {
            let h = mesh.find_half(layer_ids[s][ri][0], layer_ids[s + 1][ri][0]);
            if h != NONE {
                let e = (h >> 1) as usize;
                mesh.e_flags[e] = merge_flags(mesh.e_flags[e], EDGE_SEAM);
            }
        }
    }

    // Mark sharp edges from crease angle (or cap rims when unspecified).
    if let Some(crease) = spec.crease_angle_rad {
        let cos_thresh = crease.cos();
        for &f in &all_faces {
            let nf = face_normal(mesh, f);
            for h in mesh.face_halves(f) {
                let tf = mesh.h_face[(h ^ 1) as usize];
                if tf != NONE && tf > f {
                    if dot(nf, face_normal(mesh, tf)) < cos_thresh {
                        let e = (h >> 1) as usize;
                        mesh.e_flags[e] = merge_flags(mesh.e_flags[e], EDGE_SHARP);
                    }
                }
            }
        }
    } else {
        for layer in [&layer_ids[0], layer_ids.last().unwrap()] {
            for ring in layer {
                let rn = ring.len();
                for i in 0..rn {
                    let h = mesh.find_half(ring[i], ring[(i + 1) % rn]);
                    if h != NONE {
                        mesh.e_flags[(h >> 1) as usize] |= EDGE_SHARP;
                    }
                }
            }
        }
    }

    if !all_faces.is_empty() {
        let anchor = mesh.f_half[all_faces[0] as usize];
        let pivot = mesh.position(mesh.h_vert[anchor as usize]);
        let volume = faces_volume_about(mesh, all_faces.iter().copied(), pivot);
        if !(volume > 0.0) {
            return Err(KernelError::degenerate(
                "volume",
                "the closed extruded surface faces outward (positive volume)",
            ));
        }
    }

    Ok(ExtrudeBevelReport {
        faces: all_faces,
        side: side_count,
        hole: hole_count,
        top: top_count,
        bottom: bottom_count,
        bevel: bevel_count,
    })
}
