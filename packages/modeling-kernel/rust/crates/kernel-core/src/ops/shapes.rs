//! Polygon, cone, extruded-polygon, loft, pipe-network, strands, and mesh-lift operators.

use std::collections::HashMap;

use crate::error::KernelError;
use crate::mesh::geom::{
    add, cross, dot, face_normal, faces_volume_about, length, newell, normalize, scale, sub, Vec3,
};
use crate::mesh::rewrite::merge_flags;
use crate::mesh::{CornerChannelKind, EditMesh, EDGE_SEAM, EDGE_SHARP, NONE};
use crate::ops::primitives::{
    add_attributed_faces, append_cylinder, append_sphere, check_primitive_size, planar_cap_uv,
    Attribution,
};

pub fn append_polygon(
    mesh: &mut EditMesh,
    points: &[[f64; 2]],
    flip: bool,
    attr: Attribution,
) -> Result<Vec<i32>, KernelError> {
    let points: Vec<_> = points.iter().map(|&[x, y]| [x, y, 0.0]).collect();
    append_polygon3(mesh, &points, flip, attr)
}

pub fn append_polygon3(
    mesh: &mut EditMesh,
    points: &[Vec3],
    flip: bool,
    attr: Attribution,
) -> Result<Vec<i32>, KernelError> {
    if points.len() < 3 {
        return Err(KernelError::invalid_value(
            "points",
            "polygon needs at least 3 points",
        ));
    }
    if points.iter().flatten().any(|c| !c.is_finite()) {
        return Err(KernelError::invalid_value(
            "points",
            "must contain finite coordinates",
        ));
    }
    let area2 = length(newell(points));
    if !area2.is_finite() || area2 <= 1e-12 {
        return Err(KernelError::degenerate(
            "points",
            "a polygon must have finite non-zero area",
        ));
    }
    check_primitive_size(mesh, points.len() as u128)?;
    let mut ids = Vec::with_capacity(points.len());
    for &[x, y, z] in points {
        ids.push(mesh.add_vertex(x, y, z)?);
    }
    if flip {
        ids.reverse();
    }
    add_attributed_faces(mesh, &[ids], attr, "face")
}

pub fn append_cone_ext(
    mesh: &mut EditMesh,
    radius: f64,
    height: f64,
    radial_segments: u32,
    height_segments: u32,
    open_ended: bool,
    center: Vec3,
    attr: Attribution,
) -> Result<Vec<i32>, KernelError> {
    append_cylinder(
        mesh,
        0.0,
        radius,
        height,
        radial_segments,
        height_segments,
        open_ended,
        center,
        attr,
    )
}

pub fn append_cone(
    mesh: &mut EditMesh,
    radius: f64,
    height: f64,
    radial_segments: u32,
    open_ended: bool,
    center: Vec3,
    attr: Attribution,
) -> Result<Vec<i32>, KernelError> {
    append_cone_ext(
        mesh,
        radius,
        height,
        radial_segments,
        1,
        open_ended,
        center,
        attr,
    )
}

pub struct ExtrudePolygonReport {
    pub side: usize,
    pub hole: usize,
    pub top: usize,
    pub bottom: usize,
}

/// Extrude a validated 2D polygon domain (CCW outline + optional CW holes) with
/// pre-partitioned cap polygons, depth steps, optional metric UVs, sharp rims and seams.
#[allow(clippy::too_many_arguments)]
pub fn append_extrude_polygon_full(
    mesh: &mut EditMesh,
    points: &[[f64; 2]],
    loop_lens: &[usize],
    caps: &[&[usize]],
    depth: f64,
    steps: usize,
    metric_uv: bool,
    attr: Attribution,
) -> Result<ExtrudePolygonReport, KernelError> {
    if !depth.is_finite() || depth <= 0.0 {
        return Err(KernelError::invalid_value("depth", "depth is > 0"));
    }
    if steps < 1 {
        return Err(KernelError::invalid_value("steps", "steps must be >= 1"));
    }
    if points.len() < 3 || loop_lens.is_empty() {
        return Err(KernelError::invalid_value(
            "points",
            "must have >= 3 points",
        ));
    }
    let total_loop_pts: usize = loop_lens.iter().sum();
    if total_loop_pts != points.len() {
        return Err(KernelError::invalid_value(
            "loop_lens",
            "loop lengths must sum to points.len()",
        ));
    }
    check_primitive_size(mesh, (steps as u128 + 1) * (points.len() as u128))?;

    let mut starts = Vec::with_capacity(loop_lens.len());
    let mut offset = 0usize;
    for &len in loop_lens {
        if len < 3 {
            return Err(KernelError::invalid_value(
                "loop_lens",
                "every loop needs >= 3 points",
            ));
        }
        starts.push(offset);
        offset += len;
    }

    let mut rings: Vec<Vec<i32>> = Vec::with_capacity(steps + 1);
    for s in 0..=steps {
        let z = if s == steps {
            depth
        } else {
            depth * (s as f64) / (steps as f64)
        };
        let mut ring = Vec::with_capacity(points.len());
        for &[x, y] in points {
            ring.push(mesh.add_vertex(x, y, z)?);
        }
        rings.push(ring);
    }

    let mut walls: Vec<Vec<i32>> = Vec::new();
    let mut hole_walls: Vec<Vec<i32>> = Vec::new();
    let mut wall_uvs: Vec<Vec<[f32; 2]>> = Vec::new();
    let mut hole_uvs: Vec<Vec<[f32; 2]>> = Vec::new();

    for (l, &n) in loop_lens.iter().enumerate() {
        let base = starts[l];
        let mut along = Vec::with_capacity(n + 1);
        along.push(0.0f64);
        for i in 0..n {
            let p = points[base + i];
            let q = points[base + ((i + 1) % n)];
            along.push(along[i] + (q[0] - p[0]).hypot(q[1] - p[1]));
        }
        for s in 0..steps {
            let lower = &rings[s];
            let upper = &rings[s + 1];
            let v0 = (depth * (s as f64) / (steps as f64)) as f32;
            let v1 = (if s + 1 == steps {
                depth
            } else {
                depth * ((s + 1) as f64) / (steps as f64)
            }) as f32;
            for i in 0..n {
                let a = base + i;
                let b = base + ((i + 1) % n);
                let quad = vec![lower[a], lower[b], upper[b], upper[a]];
                if l == 0 {
                    walls.push(quad);
                } else {
                    hole_walls.push(quad);
                }
                if metric_uv {
                    let u0 = along[i] as f32;
                    let u1 = along[i + 1] as f32;
                    let q_uv = vec![[u0, v0], [u1, v0], [u1, v1], [u0, v1]];
                    if l == 0 {
                        wall_uvs.push(q_uv);
                    } else {
                        hole_uvs.push(q_uv);
                    }
                }
            }
        }
    }

    let bottom = &rings[0];
    let top = &rings[steps];
    let mut top_loops = Vec::with_capacity(caps.len());
    let mut bot_loops = Vec::with_capacity(caps.len());
    let mut top_uvs = Vec::new();
    let mut bot_uvs = Vec::new();
    for cap in caps {
        if cap.len() < 3 || cap.iter().any(|&idx| idx >= points.len()) {
            return Err(KernelError::invalid_value(
                "caps",
                "cap polygon index out of bounds",
            ));
        }
        top_loops.push(cap.iter().map(|&idx| top[idx]).collect::<Vec<_>>());
        bot_loops.push(cap.iter().rev().map(|&idx| bottom[idx]).collect::<Vec<_>>());
        if metric_uv {
            let pts_top: Vec<[f64; 2]> = cap.iter().map(|&idx| points[idx]).collect();
            let pts_bot: Vec<[f64; 2]> = cap.iter().rev().map(|&idx| points[idx]).collect();
            top_uvs.push(planar_cap_uv(&pts_top));
            bot_uvs.push(planar_cap_uv(&pts_bot));
        }
    }

    let mut all_faces = Vec::new();
    let mut all_uvs: Vec<Vec<[f32; 2]>> = Vec::new();
    let side_faces = add_attributed_faces(mesh, &walls, attr, "side")?;
    let side_count = side_faces.len();
    all_faces.extend(side_faces);
    all_uvs.extend(wall_uvs);

    let hole_count = if hole_walls.is_empty() {
        0
    } else {
        let hf = add_attributed_faces(mesh, &hole_walls, attr, "hole")?;
        let c = hf.len();
        all_faces.extend(hf);
        all_uvs.extend(hole_uvs);
        c
    };

    let top_faces = add_attributed_faces(mesh, &top_loops, attr, "top")?;
    let top_count = top_faces.len();
    all_faces.extend(top_faces);
    all_uvs.extend(top_uvs);

    let bot_faces = add_attributed_faces(mesh, &bot_loops, attr, "bottom")?;
    let bot_count = bot_faces.len();
    all_faces.extend(bot_faces);
    all_uvs.extend(bot_uvs);

    if metric_uv {
        for (f, uvs) in all_faces.iter().zip(all_uvs.iter()) {
            for (h, uv) in mesh.face_halves(*f).into_iter().zip(uvs.iter()) {
                mesh.set_corner(CornerChannelKind::Uv0, h, uv);
            }
        }
        for &first in &starts {
            for s in 0..steps {
                let h = mesh.find_half(rings[s][first], rings[s + 1][first]);
                if h != NONE {
                    let e = (h >> 1) as usize;
                    mesh.e_flags[e] = merge_flags(mesh.e_flags[e], EDGE_SEAM);
                }
            }
        }
    }

    for ring in [bottom, top] {
        for (l, &n) in loop_lens.iter().enumerate() {
            let base = starts[l];
            for i in 0..n {
                let h = mesh.find_half(ring[base + i], ring[base + ((i + 1) % n)]);
                if h != NONE {
                    let e = (h >> 1) as usize;
                    mesh.e_flags[e] = merge_flags(mesh.e_flags[e], EDGE_SHARP);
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
                "the closed surface faces outward (positive volume)",
            ));
        }
    }

    Ok(ExtrudePolygonReport {
        side: side_count,
        hole: hole_count,
        top: top_count,
        bottom: bot_count,
    })
}

pub fn append_extrude_polygon(
    mesh: &mut EditMesh,
    points: &[[f64; 2]],
    depth: f64,
    attr: Attribution,
) -> Result<Vec<i32>, KernelError> {
    if !depth.is_finite() || depth == 0.0 {
        return Err(KernelError::invalid_value("depth", "must be non-zero"));
    }
    if points.len() < 3 {
        return Err(KernelError::invalid_value(
            "points",
            "must have >= 3 points",
        ));
    }
    // Check 2D signed area to enforce CCW outer loop
    let mut area2 = 0.0;
    for i in 0..points.len() {
        let a = points[i];
        let b = points[(i + 1) % points.len()];
        area2 += a[0] * b[1] - a[1] * b[0];
    }
    let ordered: Vec<[f64; 2]> = if area2 < 0.0 {
        points.iter().copied().rev().collect()
    } else {
        points.to_vec()
    };
    let n = ordered.len();
    let mut bot = Vec::with_capacity(n);
    let mut top = Vec::with_capacity(n);
    let z0 = if depth > 0.0 { 0.0 } else { depth };
    let z1 = if depth > 0.0 { depth } else { 0.0 };
    for &[x, y] in &ordered {
        bot.push(mesh.add_vertex(x, y, z0)?);
        top.push(mesh.add_vertex(x, y, z1)?);
    }
    let mut out = Vec::new();
    let bot_rev: Vec<i32> = bot.iter().copied().rev().collect();
    out.extend(add_attributed_faces(mesh, &[bot_rev], attr, "bottom")?);
    out.extend(add_attributed_faces(mesh, &[top.clone()], attr, "top")?);
    let mut side_loops = Vec::with_capacity(n);
    for i in 0..n {
        let j = (i + 1) % n;
        side_loops.push(vec![bot[i], bot[j], top[j], top[i]]);
    }
    out.extend(add_attributed_faces(mesh, &side_loops, attr, "side")?);
    for ring in [&bot, &top] {
        for i in 0..n {
            let e = (mesh.find_half(ring[i], ring[(i + 1) % n]) >> 1) as usize;
            mesh.e_flags[e] |= EDGE_SHARP;
        }
    }
    Ok(out)
}

fn resample_closed_ring(ring: &[Vec3], target_count: usize) -> Vec<Vec3> {
    let n = ring.len();
    let mut arc = vec![0.0; n + 1];
    for i in 0..n {
        arc[i + 1] = arc[i] + length(sub(ring[(i + 1) % n], ring[i]));
    }
    let total = arc[n].max(1e-12);
    let mut out = Vec::with_capacity(target_count);
    for k in 0..target_count {
        let s = (k as f64) * total / (target_count as f64);
        let seg = arc
            .partition_point(|&a| a <= s)
            .saturating_sub(1)
            .min(n - 1);
        let len = (arc[seg + 1] - arc[seg]).max(1e-12);
        let t = ((s - arc[seg]) / len).clamp(0.0, 1.0);
        let a = ring[seg];
        let b = ring[(seg + 1) % n];
        out.push(add(a, scale(sub(b, a), t)));
    }
    out
}

fn loft_signed_volume(rings: &[Vec<Vec3>], pivot: Vec3) -> f64 {
    let tet = |a: Vec3, b: Vec3, c: Vec3| -> f64 {
        dot(sub(a, pivot), cross(sub(b, pivot), sub(c, pivot))) / 6.0
    };
    let mut vol = 0.0;
    for r in 0..(rings.len() - 1) {
        let count = rings[r].len();
        for i in 0..count {
            let j = (i + 1) % count;
            let a = rings[r][i];
            let b = rings[r][j];
            let c = rings[r + 1][j];
            let d = rings[r + 1][i];
            vol += tet(a, b, c) + tet(a, c, d);
        }
    }
    let start = &rings[0];
    for i in 1..(start.len() - 1) {
        vol += tet(start[0], start[i + 1], start[i]);
    }
    let end = rings.last().unwrap();
    for i in 1..(end.len() - 1) {
        vol += tet(end[0], end[i], end[i + 1]);
    }
    vol
}

fn loft_signed_volume_closed(rings: &[Vec<Vec3>], pivot: Vec3) -> f64 {
    let tet = |a: Vec3, b: Vec3, c: Vec3| -> f64 {
        dot(sub(a, pivot), cross(sub(b, pivot), sub(c, pivot))) / 6.0
    };
    let n = rings.len();
    let mut vol = 0.0;
    for r in 0..n {
        let next = (r + 1) % n;
        let count = rings[r].len();
        for i in 0..count {
            let j = (i + 1) % count;
            let a = rings[r][i];
            let b = rings[r][j];
            let c = rings[next][j];
            let d = rings[next][i];
            vol += tet(a, b, c) + tet(a, c, d);
        }
    }
    vol
}

/// Append a loft across `sections`. When `closed` is `true`, wraps the final span directly back
/// onto ring 0's vertex IDs (watertight torus topology with no duplicate seam ring).
pub fn append_loft_ext(
    mesh: &mut EditMesh,
    sections: &[Vec<Vec3>],
    capped: bool,
    closed: bool,
    attr: Attribution,
) -> Result<Vec<i32>, KernelError> {
    let min_sections = if closed { 3 } else { 2 };
    if sections.len() < min_sections {
        return Err(KernelError::invalid_value(
            "sections",
            if closed {
                "closed loft requires at least 3 sections"
            } else {
                "loft requires at least 2 sections"
            },
        ));
    }
    if sections.iter().any(|s| s.len() < 3) {
        return Err(KernelError::invalid_value(
            "sections",
            "every loft section must have at least 3 vertices",
        ));
    }
    if sections
        .iter()
        .flatten()
        .flatten()
        .any(|c| !c.is_finite())
    {
        return Err(KernelError::invalid_value(
            "sections",
            "loft section coordinates must be finite",
        ));
    }
    let count = sections.iter().map(|s| s.len()).max().unwrap_or(0);
    check_primitive_size(mesh, (sections.len() as u128) * (count as u128))?;
    let mut resampled: Vec<Vec<Vec3>> = sections
        .iter()
        .map(|s| {
            if s.len() == count {
                s.clone()
            } else {
                resample_closed_ring(s, count)
            }
        })
        .collect();
    // Ensure closed solid lofts (capped open tubes or closed rings) face outward.
    let signed_vol = if closed {
        loft_signed_volume_closed(&resampled, resampled[0][0])
    } else if capped {
        loft_signed_volume(&resampled, resampled[0][0])
    } else {
        0.0
    };
    if (closed || capped) && signed_vol < 0.0 {
        for ring in &mut resampled {
            ring.reverse();
        }
    }

    let mut vert_rings = Vec::with_capacity(resampled.len());
    for ring in &resampled {
        let mut vr = Vec::with_capacity(count);
        for &p in ring {
            vr.push(mesh.add_vertex(p[0], p[1], p[2])?);
        }
        vert_rings.push(vr);
    }
    let mut out = Vec::new();
    let span_count = if closed {
        vert_rings.len()
    } else {
        vert_rings.len() - 1
    };
    let mut sides = Vec::with_capacity(span_count * count);
    for r in 0..span_count {
        let next_r = (r + 1) % vert_rings.len();
        for i in 0..count {
            let j = (i + 1) % count;
            sides.push(vec![
                vert_rings[r][i],
                vert_rings[r][j],
                vert_rings[next_r][j],
                vert_rings[next_r][i],
            ]);
        }
    }
    out.extend(add_attributed_faces(mesh, &sides, attr, "side")?);
    if capped && !closed {
        let mut start_cap = vert_rings[0].clone();
        start_cap.reverse();
        out.extend(add_attributed_faces(mesh, &[start_cap], attr, "start")?);
        out.extend(add_attributed_faces(
            mesh,
            &[vert_rings.last().unwrap().clone()],
            attr,
            "end",
        )?);
    }
    Ok(out)
}

pub fn append_loft(
    mesh: &mut EditMesh,
    sections: &[Vec<Vec3>],
    capped: bool,
    attr: Attribution,
) -> Result<Vec<i32>, KernelError> {
    append_loft_ext(mesh, sections, capped, false, attr)
}

pub fn append_pipe_network(
    mesh: &mut EditMesh,
    nodes: &[Vec3],
    edges: &[(usize, usize)],
    radius: f64,
    segments: u32,
    attr: Attribution,
) -> Result<Vec<i32>, KernelError> {
    if !(radius > 0.0) {
        return Err(KernelError::invalid_value("radius", "must be > 0"));
    }
    let segs = segments.max(6);
    let mut created = Vec::new();
    for &p in nodes {
        created.extend(append_sphere(
            mesh,
            radius * 1.02,
            segs,
            (segs / 2).max(4),
            p,
            attr,
        )?);
    }
    for &(a, b) in edges {
        if a >= nodes.len() || b >= nodes.len() || a == b {
            continue;
        }
        let pa = nodes[a];
        let pb = nodes[b];
        let d = sub(pb, pa);
        let len = length(d);
        if len < 1e-6 {
            continue;
        }
        let dir = scale(d, 1.0 / len);
        let ref_v = if dir[0].abs() < 0.9 {
            [1.0, 0.0, 0.0]
        } else {
            [0.0, 1.0, 0.0]
        };
        let u = normalize(cross(dir, ref_v));
        let v = cross(dir, u);
        let mut r0 = Vec::with_capacity(segs as usize);
        let mut r1 = Vec::with_capacity(segs as usize);
        for k in 0..segs {
            let ang = (k as f64) * std::f64::consts::TAU / (segs as f64);
            let off = add(scale(u, ang.cos() * radius), scale(v, ang.sin() * radius));
            let p0 = add(pa, off);
            let p1 = add(pb, off);
            r0.push(mesh.add_vertex(p0[0], p0[1], p0[2])?);
            r1.push(mesh.add_vertex(p1[0], p1[1], p1[2])?);
        }
        let mut sides = Vec::with_capacity(segs as usize);
        for k in 0..(segs as usize) {
            let nk = (k + 1) % (segs as usize);
            sides.push(vec![r0[k], r0[nk], r1[nk], r1[k]]);
        }
        created.extend(add_attributed_faces(mesh, &sides, attr, "strut")?);
    }
    Ok(created)
}

#[derive(Debug, Clone, Copy, Default)]
pub struct LiftReport {
    pub faces: usize,
    pub sharp_edges: usize,
    pub vertices: usize,
    pub split_vertices: usize,
    pub detached: usize,
    pub collapsed: usize,
}

fn same_f32_exact(a: f32, b: f32) -> bool {
    (a.is_nan() && b.is_nan()) || a.to_bits() == b.to_bits()
}

fn uf_find(parent: &mut [usize], mut x: usize) -> usize {
    let mut r = x;
    while parent[r] != r {
        r = parent[r];
    }
    while parent[x] != r {
        let next = parent[x];
        parent[x] = r;
        x = next;
    }
    r
}

/// Lift a validated triangle-list MeshAsset into `EditMesh`.
/// Welds exact f32 positions, splits bowtie corner fans, detaches non-manifold triangles,
/// lifts all provided corner channels, and marks sharp edges on normal mismatch.
pub fn lift_mesh_asset(
    mesh: &mut EditMesh,
    positions: &[f32],
    tri_indices: &[u32],
    tri_materials: &[i32],
    normals: Option<&[f32]>,
    channel_kinds: &[CornerChannelKind],
    channel_data: &[f32],
    attr: Attribution,
) -> Result<LiftReport, KernelError> {
    use crate::mesh::rewrite::merge_flags;

    let vert_count = positions.len() / 3;
    let tri_count = tri_materials.len();
    if tri_indices.len() != tri_count * 3 {
        return Err(KernelError::invalid_value(
            "tri_indices",
            "tri_indices length must equal 3 * tri_materials length",
        ));
    }
    let mut chan_offsets: Vec<(CornerChannelKind, usize, usize)> =
        Vec::with_capacity(channel_kinds.len());
    let mut off = 0usize;
    for &kind in channel_kinds {
        let dim = kind.dim();
        let len = vert_count * dim;
        if off + len > channel_data.len() {
            return Err(KernelError::invalid_value(
                "channel_data",
                "channel_data buffer is shorter than expected",
            ));
        }
        chan_offsets.push((kind, off, dim));
        off += len;
    }
    if let Some(n) = normals {
        if n.len() != vert_count * 3 {
            return Err(KernelError::invalid_value(
                "normals",
                "normals buffer must have 3 floats per vertex",
            ));
        }
    }

    let mut weld_ids: HashMap<[u32; 3], usize> = HashMap::new();
    let mut weld_pos: Vec<[f64; 3]> = Vec::new();
    let mut weld = |r: usize| -> usize {
        let x = positions[r * 3] + 0.0f32;
        let y = positions[r * 3 + 1] + 0.0f32;
        let z = positions[r * 3 + 2] + 0.0f32;
        let key = [x.to_bits(), y.to_bits(), z.to_bits()];
        if let Some(&id) = weld_ids.get(&key) {
            id
        } else {
            let id = weld_pos.len();
            weld_ids.insert(key, id);
            weld_pos.push([x as f64, y as f64, z as f64]);
            id
        }
    };

    struct Plan {
        render: [usize; 3],
        ids: [usize; 3],
        material: i32,
        accepted: bool,
    }
    let mut plans: Vec<Plan> = Vec::with_capacity(tri_count);
    let mut directed: HashMap<(usize, usize), (usize, usize)> = HashMap::new();
    let mut detached = 0usize;
    let mut collapsed = 0usize;

    for t in 0..tri_count {
        let r0 = tri_indices[t * 3] as usize;
        let r1 = tri_indices[t * 3 + 1] as usize;
        let r2 = tri_indices[t * 3 + 2] as usize;
        let render = [r0, r1, r2];
        let ids = [weld(r0), weld(r1), weld(r2)];
        if ids[0] == ids[1] || ids[1] == ids[2] || ids[2] == ids[0] {
            collapsed += 1;
            continue;
        }
        let keys = [(ids[0], ids[1]), (ids[1], ids[2]), (ids[2], ids[0])];
        let accepted = keys.iter().all(|k| !directed.contains_key(k));
        let plan_idx = plans.len();
        if accepted {
            for (k, &key) in keys.iter().enumerate() {
                directed.insert(key, (plan_idx, k));
            }
        } else {
            detached += 1;
        }
        plans.push(Plan {
            render,
            ids,
            material: tri_materials[t],
            accepted,
        });
    }

    let mut parent: Vec<usize> = (0..plans.len() * 3).collect();
    for (t, plan) in plans.iter().enumerate() {
        if !plan.accepted {
            continue;
        }
        for k in 0..3 {
            let v = plan.ids[k];
            let w = plan.ids[(k + 1) % 3];
            if let Some(&(at, ak)) = directed.get(&(w, v)) {
                let a = uf_find(&mut parent, t * 3 + k);
                let b = uf_find(&mut parent, at * 3 + (ak + 1) % 3);
                if a != b {
                    parent[a] = b;
                }
            }
        }
    }

    let mut vertex_of_fan: Vec<i32> = vec![NONE; plans.len() * 3];
    let mut first_fan: Vec<bool> = vec![false; weld_pos.len()];
    let mut split_vertices = 0usize;

    let face_role = if attr.label != 0 {
        mesh.name_index_role("face")
    } else {
        0
    };
    let mut render_of: HashMap<i32, usize> = HashMap::with_capacity(plans.len() * 3);
    let mut faces: Vec<i32> = Vec::with_capacity(plans.len());

    for (t, plan) in plans.iter().enumerate() {
        let mut lp = [0i32; 3];
        if plan.accepted {
            for k in 0..3 {
                let r = uf_find(&mut parent, t * 3 + k);
                let mut v = vertex_of_fan[r];
                if v == NONE {
                    let p = weld_pos[plan.ids[k]];
                    v = mesh.add_vertex(p[0], p[1], p[2])?;
                    vertex_of_fan[r] = v;
                    if first_fan[plan.ids[k]] {
                        split_vertices += 1;
                    } else {
                        first_fan[plan.ids[k]] = true;
                    }
                }
                lp[k] = v;
            }
        } else {
            for k in 0..3 {
                let p = weld_pos[plan.ids[k]];
                lp[k] = mesh.add_vertex(p[0], p[1], p[2])?;
            }
        }
        let f = mesh.add_face(&lp, plan.material)?;
        if attr.label != 0 {
            mesh.f_label[f as usize] = attr.label;
            mesh.f_role[f as usize] = face_role;
        }
        if attr.tag >= 0 {
            mesh.add_tag(f, attr.tag);
        }
        for (k, h) in mesh.face_halves(f).into_iter().enumerate() {
            let r = plan.render[k];
            render_of.insert(h, r);
            for &(kind, base, dim) in &chan_offsets {
                let start = base + r * dim;
                mesh.set_corner(kind, h, &channel_data[start..start + dim]);
            }
        }
        faces.push(f);
    }

    if faces.is_empty() {
        return Err(KernelError::no_effect(
            "faces",
            format!("collapsed:{collapsed}"),
        ));
    }

    let mut sharp_edges = 0usize;
    if let Some(n) = normals {
        for &f in &faces {
            for h in mesh.face_halves(f) {
                let twin = h ^ 1;
                if !render_of.contains_key(&twin) || h > twin {
                    continue;
                }
                let h_next_twin = mesh.h_next[twin as usize];
                let h_next_h = mesh.h_next[h as usize];
                let ra1 = render_of[&h];
                let rb1 = render_of[&h_next_twin];
                let ra2 = render_of[&h_next_h];
                let rb2 = render_of[&twin];
                let same1 = (0..3).all(|k| same_f32_exact(n[ra1 * 3 + k], n[rb1 * 3 + k]));
                let same2 = (0..3).all(|k| same_f32_exact(n[ra2 * 3 + k], n[rb2 * 3 + k]));
                if !same1 || !same2 {
                    let e = (h >> 1) as usize;
                    mesh.e_flags[e] = merge_flags(mesh.e_flags[e], EDGE_SHARP);
                    sharp_edges += 1;
                }
            }
        }
    }

    Ok(LiftReport {
        faces: faces.len(),
        sharp_edges,
        vertices: weld_pos.len(),
        split_vertices,
        detached,
        collapsed,
    })
}

/// Lift an indexed triangle soup into `EditMesh`, welding exact positions and marking sharp creases.
pub fn lift_triangle_soup(
    mesh: &mut EditMesh,
    positions: &[f32],
    indices: &[u32],
    uvs: Option<&[f32]>,
    crease_angle_deg: f64,
    attr: Attribution,
) -> Result<usize, KernelError> {
    let mut pos_map: HashMap<[u32; 3], i32> = HashMap::new();
    let vert_count = positions.len() / 3;
    let mut local_v = Vec::with_capacity(vert_count);
    for i in 0..vert_count {
        let x = positions[i * 3];
        let y = positions[i * 3 + 1];
        let z = positions[i * 3 + 2];
        let key = [x.to_bits(), y.to_bits(), z.to_bits()];
        let vid = match pos_map.get(&key) {
            Some(&v) => v,
            None => {
                let v = mesh.add_vertex(x as f64, y as f64, z as f64)?;
                pos_map.insert(key, v);
                v
            }
        };
        local_v.push(vid);
    }

    let mut created = 0usize;
    for tri in indices.chunks_exact(3) {
        let va = local_v[tri[0] as usize];
        let vb = local_v[tri[1] as usize];
        let vc = local_v[tri[2] as usize];
        if va == vb || vb == vc || vc == va {
            continue;
        }
        if let Ok(nf) = mesh.add_face(&[va, vb, vc], attr.material) {
            mesh.f_label[nf as usize] = attr.label;
            if attr.tag >= 0 {
                mesh.add_tag(nf, attr.tag);
            }
            if let Some(uv) = uvs {
                let hs = mesh.face_halves(nf);
                for (k, &h) in hs.iter().enumerate() {
                    let ui = (tri[k] as usize) * 2;
                    if ui + 1 < uv.len() {
                        mesh.set_corner(CornerChannelKind::Uv0, h, &[uv[ui], uv[ui + 1]]);
                    }
                }
            }
            created += 1;
        }
    }

    let cos_thresh = crease_angle_deg.to_radians().cos();
    for e in mesh.edges() {
        if mesh.is_boundary_edge(e) {
            continue;
        }
        let f1 = mesh.h_face[(e * 2) as usize];
        let f2 = mesh.h_face[(e * 2 + 1) as usize];
        if dot(face_normal(mesh, f1), face_normal(mesh, f2)) < cos_thresh {
            mesh.e_flags[e as usize] |= EDGE_SHARP;
        }
    }
    Ok(created)
}

/// Tessellate validated tube rows, keeping planar quads and splitting warped quads.
pub struct TubePlan<'a> {
    pub rows: &'a [Vec3],
    pub columns: usize,
    pub u: &'a [f64],
    pub v: &'a [f64],
    pub sharp_columns: &'a [u8],
    pub sharp_rows: &'a [u8],
    pub caps: Option<&'a [[f64; 2]]>,
    pub closed: bool,
}

pub fn append_tube(
    mesh: &mut EditMesh,
    tube: TubePlan<'_>,
    tolerance: f64,
    attr: Attribution,
) -> Result<usize, KernelError> {
    use crate::mesh::geom::newell;
    use crate::mesh::rewrite::merge_flags;
    use crate::mesh::EDGE_SEAM;

    let n = tube.columns;
    if n < 3 || tube.rows.len() < 2 * n || tube.rows.len() % n != 0 {
        return Err(KernelError::invalid_value(
            "tube",
            "tube requires >= 3 columns and >= 2 complete rows",
        ));
    }
    let rows = tube.rows.len() / n;
    if tube.v.len() < 2 {
        return Err(KernelError::invalid_value(
            "tube.v",
            "tube requires at least 2 v coordinates",
        ));
    }
    let spans = tube.v.len() - 1;
    let expected_spans = if tube.closed { rows } else { rows - 1 };
    if spans != expected_spans || tube.u.len() < n + 1 {
        return Err(KernelError::invalid_value(
            "tube",
            "tube u/v table lengths do not match rows and columns",
        ));
    }
    if tube.sharp_columns.len() < spans * n || tube.sharp_rows.len() < rows {
        return Err(KernelError::invalid_value(
            "tube",
            "tube sharp flag arrays are shorter than expected",
        ));
    }
    if let Some(cap_uv) = tube.caps {
        if cap_uv.len() < 2 * n {
            return Err(KernelError::invalid_value(
                "tube.caps",
                "tube cap UVs require 2 * columns entries",
            ));
        }
    }
    check_primitive_size(mesh, tube.rows.len() as u128)?;
    let mut vertices = Vec::with_capacity(tube.rows.len());
    for &[x, y, z] in tube.rows {
        vertices.push(mesh.add_vertex(x, y, z)?);
    }
    let id = |i, j| vertices[(i % rows) * n + j % n];
    let (side, start, end) = if attr.label != 0 {
        (
            mesh.name_index_role("side"),
            mesh.name_index_role("start"),
            mesh.name_index_role("end"),
        )
    } else {
        (0, 0, 0)
    };
    let pivot = tube.rows[0];
    let mut volume = 0.0;
    let mut face = |vertices: &[i32], uv: &[[f64; 2]], role: i32| {
        let f = mesh.add_face(vertices, attr.material)?;
        mesh.f_label[f as usize] = attr.label;
        mesh.f_role[f as usize] = role;
        if attr.tag >= 0 {
            mesh.add_tag(f, attr.tag);
        }
        for (h, &[u, v]) in mesh.face_halves(f).into_iter().zip(uv) {
            mesh.set_corner(CornerChannelKind::Uv0, h, &[u as f32, v as f32]);
        }
        if tube.closed || tube.caps.is_some() {
            let p = sub(mesh.position(vertices[0]), pivot);
            for edge in vertices[1..].windows(2) {
                let a = sub(mesh.position(edge[0]), pivot);
                let b = sub(mesh.position(edge[1]), pivot);
                volume += dot(p, cross(a, b)) / 6.0;
            }
        }
        Ok::<(), KernelError>(())
    };
    let mut split = 0;
    for i in 0..spans {
        for j in 0..n {
            let quad = [id(i, j), id(i, j + 1), id(i + 1, j + 1), id(i + 1, j)];
            let uv = [
                [tube.u[j], tube.v[i]],
                [tube.u[j + 1], tube.v[i]],
                [tube.u[j + 1], tube.v[i + 1]],
                [tube.u[j], tube.v[i + 1]],
            ];
            let p = [
                tube.rows[i * n + j],
                tube.rows[i * n + (j + 1) % n],
                tube.rows[((i + 1) % rows) * n + (j + 1) % n],
                tube.rows[((i + 1) % rows) * n + j],
            ];
            let normal = normalize(newell(&p));
            if p.iter()
                .any(|&q| dot(sub(q, p[0]), normal).abs() > tolerance * 10.0)
            {
                split += 1;
                let triangles = if length(sub(p[3], p[1])) < length(sub(p[2], p[0])) {
                    [[0, 1, 3], [1, 2, 3]]
                } else {
                    [[0, 1, 2], [0, 2, 3]]
                };
                for triangle in triangles {
                    face(&triangle.map(|k| quad[k]), &triangle.map(|k| uv[k]), side)?;
                }
            } else {
                face(&quad, &uv, side)?;
            }
        }
    }
    if let Some(uv) = tube.caps {
        let mut first = vertices[..n].to_vec();
        first[1..].reverse();
        let mut first_uv = uv[..n].to_vec();
        first_uv[1..].reverse();
        face(&first, &first_uv, start)?;
        face(&vertices[vertices.len() - n..], &uv[n..], end)?;
    }
    if (tube.closed || tube.caps.is_some()) && !(volume > 0.0) {
        return Err(KernelError::degenerate(
            "tube",
            "the closed surface faces outward (positive volume)",
        ));
    }
    let mut mark = |a, b, flag| {
        let h = mesh.find_half(a, b);
        if h != NONE {
            let edge = (h >> 1) as usize;
            mesh.e_flags[edge] = merge_flags(mesh.e_flags[edge], flag);
        }
    };
    for i in 0..rows {
        for j in 0..n {
            if i < spans {
                if tube.sharp_columns[i * n + j] != 0 {
                    mark(id(i, j), id(i + 1, j), EDGE_SHARP);
                }
                if j == 0 {
                    mark(id(i, j), id(i + 1, j), EDGE_SEAM);
                }
            }
            if tube.sharp_rows[i] != 0 || (tube.caps.is_some() && (i == 0 || i + 1 == rows)) {
                mark(id(i, j), id(i, j + 1), EDGE_SHARP);
            }
            if tube.closed && i == 0 {
                mark(id(i, j), id(i, j + 1), EDGE_SEAM);
            }
        }
    }
    Ok(split)
}
