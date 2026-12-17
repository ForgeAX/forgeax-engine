//! Region offset shell (`layer`) with exact semantic parity to `@forgeax/engine-modeling`'s
//! `layer.ts` and `SurfaceQuery` (`shrinkwrap.ts`).
//!
//! Creates a copy of selected faces moved `offset` along vertex normals (optionally conformed
//! back to the faceted source surface via BVH nearest/ray queries), and optionally thickens
//! it outward into a wall (`shell_full`), with optional `open` rim removal and material override.

use std::collections::{BTreeMap, HashMap, HashSet};

use crate::mesh::bvh::TriSoupBvh;
use crate::mesh::dmath::atan2;
use crate::mesh::geom::{add, cross, dot, length, normalize, scale, sub, Vec3};
use crate::mesh::rewrite::triangulate_loop;
use crate::mesh::{CornerChannelKind, EditMesh, NONE};
use crate::ops::bevel_full::BevelError;
use crate::ops::packet::{
    json_f64, BinReader, OpDiagnosticMsg, OpError, OpPacketResult, OpReportPacket,
};
use crate::ops::primitives::{edge_flags_between, mark_role, set_edge_flags_between};
use crate::ops::shell_full::{shell_full, unit_offsets_full, ShellDirection, ShellFullOptions};

const MAX_REPORTED: usize = 32;

fn json_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

fn fmt_i32_list(items: &[i32]) -> String {
    let mut s = String::from("[");
    for (i, &v) in items.iter().enumerate() {
        if i > 0 {
            s.push(',');
        }
        s.push_str(&v.to_string());
    }
    s.push(']');
    s
}

fn js_to_precision(v: f64, prec: usize) -> String {
    if !v.is_finite() {
        return format!("{v}");
    }
    let p = prec.max(1);
    if v == 0.0 {
        return if p == 1 {
            "0".to_string()
        } else {
            format!("0.{}", "0".repeat(p - 1))
        };
    }
    let sign = if v < 0.0 { "-" } else { "" };
    let abs = v.abs();
    let sci = format!("{abs:.*}e", p - 1);
    let Some((mant, exp_str)) = sci.split_once('e') else {
        return format!("{v}");
    };
    let Ok(exp) = exp_str.parse::<i32>() else {
        return format!("{v}");
    };
    if exp < -6 || exp >= p as i32 {
        let exp_sign = if exp >= 0 { "+" } else { "" };
        format!("{sign}{mant}e{exp_sign}{exp}")
    } else {
        let digits: String = mant.chars().filter(|&c| c != '.').collect();
        if exp < 0 {
            let zeros = (-exp - 1) as usize;
            format!("{sign}0.{}{digits}", "0".repeat(zeros))
        } else {
            let int_len = (exp + 1) as usize;
            if int_len >= digits.len() {
                format!("{sign}{digits}{}", "0".repeat(int_len - digits.len()))
            } else {
                format!("{sign}{}.{}", &digits[..int_len], &digits[int_len..])
            }
        }
    }
}

fn bevel_error_to_op_error(err: BevelError) -> OpError {
    OpError {
        code: err.code,
        expected: err.message,
        detail_json: err.detail_json,
        hint: err.hint,
    }
}

// ---- SurfaceQuery (exact parity with shrinkwrap.ts) -----------------------------------------

#[derive(Debug, Clone, Copy)]
struct SurfacePoint {
    point: Vec3,
    normal: Vec3,
    distance: f64,
    #[allow(dead_code)]
    face: i32,
}

struct SurfaceQuery {
    bvh: TriSoupBvh,
    positions: Vec<f64>,
    indices: Vec<u32>,
    faces: Vec<i32>,
    vertex_normals: Vec<f64>,
    tri_normals: Vec<Vec3>,
}

impl SurfaceQuery {
    fn of(mesh: &EditMesh, faces: &[i32]) -> Result<Self, OpError> {
        let mut index_of: HashMap<i32, u32> = HashMap::new();
        let mut positions: Vec<f64> = Vec::new();
        let mut indices: Vec<u32> = Vec::new();
        let mut owners: Vec<i32> = Vec::new();

        for &f in faces {
            let lp = mesh.face_vertices(f);
            let pts: Vec<Vec3> = lp.iter().map(|&v| mesh.position(v)).collect();
            let Some(tris) = triangulate_loop(&pts) else {
                continue;
            };
            for &k in &tris {
                let v = lp[k];
                let idx = *index_of.entry(v).or_insert_with(|| {
                    let next = (positions.len() / 3) as u32;
                    let p = mesh.position(v);
                    positions.extend_from_slice(&p);
                    next
                });
                indices.push(idx);
            }
            for _ in 0..(tris.len() / 3) {
                owners.push(f);
            }
        }

        if indices.is_empty() {
            return Err(
                OpError::precondition("the target surface has at least one valid face")
                    .with_detail(format!("{{\"faces\":{}}}", faces.len())),
            );
        }

        let bvh = TriSoupBvh::build(&positions, &indices, None);
        let mut vertex_normals = vec![0.0f64; positions.len()];
        let tri_count = indices.len() / 3;
        let mut tri_normals = Vec::with_capacity(tri_count);
        let at = |i: usize| -> Vec3 { [positions[i * 3], positions[i * 3 + 1], positions[i * 3 + 2]] };

        for t in 0..tri_count {
            let ids = [
                indices[t * 3] as usize,
                indices[t * 3 + 1] as usize,
                indices[t * 3 + 2] as usize,
            ];
            let a = at(ids[0]);
            let b = at(ids[1]);
            let c = at(ids[2]);
            let n = normalize(cross(sub(b, a), sub(c, a)));
            tri_normals.push(n);
            for k in 0..3 {
                let here = at(ids[k]);
                let next = sub(at(ids[(k + 1) % 3]), here);
                let prev = sub(at(ids[(k + 2) % 3]), here);
                let angle = atan2(length(cross(next, prev)), dot(next, prev));
                for c_idx in 0..3 {
                    vertex_normals[ids[k] * 3 + c_idx] += n[c_idx] * angle;
                }
            }
        }

        Ok(Self {
            bvh,
            positions,
            indices,
            faces: owners,
            vertex_normals,
            tri_normals,
        })
    }

    fn surface_point(&self, triangle: usize, u: f64, v: f64, distance: f64) -> SurfacePoint {
        let ids = [
            self.indices[triangle * 3] as usize,
            self.indices[triangle * 3 + 1] as usize,
            self.indices[triangle * 3 + 2] as usize,
        ];
        let weights = [1.0 - u - v, u, v];
        let mut point = [0.0f64; 3];
        let mut normal = [0.0f64; 3];
        for k in 0..3 {
            let i = ids[k];
            let w = weights[k];
            for c in 0..3 {
                point[c] += self.positions[i * 3 + c] * w;
                normal[c] += self.vertex_normals[i * 3 + c] * w;
            }
        }
        normal = normalize(normal);
        if length(normal) == 0.0 {
            normal = self.tri_normals[triangle];
        }
        SurfacePoint {
            point,
            normal,
            distance,
            face: self.faces[triangle],
        }
    }

    fn nearest(&self, p: Vec3) -> Option<SurfacePoint> {
        let mut visits = 0u64;
        let hit = self.bvh.nearest_bake(p, &mut visits, |_| true)?;
        Some(self.surface_point(hit.triangle, hit.u, hit.v, hit.distance_squared.sqrt()))
    }

    fn project(&self, p: Vec3, direction: Vec3, max_distance: f64) -> Option<SurfacePoint> {
        let mut visits = 0u64;
        let forward = self
            .bvh
            .raycast_bake(p, direction, max_distance, false, &mut visits, |_| true);
        let backward = self.bvh.raycast_bake(
            p,
            scale(direction, -1.0),
            max_distance,
            false,
            &mut visits,
            |_| true,
        );
        let hit = match (forward, backward) {
            (None, b) => b,
            (Some(f), Some(b)) if b.t < f.t => Some(b),
            (f, _) => f,
        }?;
        Some(self.surface_point(hit.triangle, hit.u, hit.v, hit.t))
    }

    fn below(&self, p: Vec3) -> Option<SurfacePoint> {
        let closest = self.nearest(p)?;
        let along = self.project(p, closest.normal, f64::INFINITY);
        match along {
            Some(a) if a.distance <= closest.distance * 4.0 + 1e-9 => Some(a),
            _ => Some(closest),
        }
    }
}

// ---- Duplicate faces helper (connect.ts: duplicateFaces) ------------------------------------

fn duplicate_faces_from_backup(
    mesh: &mut EditMesh,
    backup: &EditMesh,
    faces: &[i32],
) -> Result<Vec<i32>, OpError> {
    struct Saved {
        face: i32,
        loop_verts: Vec<i32>,
        corners: Vec<i32>,
    }
    let saved: Vec<Saved> = faces
        .iter()
        .map(|&f| Saved {
            face: f,
            loop_verts: backup.face_vertices(f),
            corners: backup.face_halves(f),
        })
        .collect();

    let mut copy_of: HashMap<i32, i32> = HashMap::new();
    for s in &saved {
        for &v in &s.loop_verts {
            if !copy_of.contains_key(&v) {
                let p = backup.position(v);
                let nv = mesh
                    .add_vertex(p[0], p[1], p[2])
                    .map_err(|e| bevel_error_to_op_error(BevelError::from_kernel(e)))?;
                copy_of.insert(v, nv);
            }
        }
    }

    let mut copies = Vec::with_capacity(saved.len());
    for s in &saved {
        let remapped: Vec<i32> = s.loop_verts.iter().map(|v| copy_of[v]).collect();
        let nf = mesh
            .add_face(&remapped, 0)
            .map_err(|e| bevel_error_to_op_error(BevelError::from_kernel(e)))?;
        backup.copy_face_attributes_to(s.face, mesh, nf);
        let new_halves = mesh.face_halves(nf);
        for (i, &nh) in new_halves.iter().enumerate() {
            for kind in CornerChannelKind::ALL {
                if let Some(val) = backup.corner(kind, s.corners[i]) {
                    mesh.set_corner(kind, nh, val);
                }
            }
        }
        copies.push(nf);
    }

    for s in &saved {
        let n = s.loop_verts.len();
        for i in 0..n {
            let a = s.loop_verts[i];
            let b = s.loop_verts[(i + 1) % n];
            let flags = edge_flags_between(backup, a, b);
            if flags != 0 {
                set_edge_flags_between(mesh, copy_of[&a], copy_of[&b], flags);
            }
        }
    }

    Ok(copies)
}

// ---- Core layer operator --------------------------------------------------------------------

pub struct LayerOptions {
    pub offset: f64,
    pub thickness: f64,
    pub rim: Option<String>,
    pub conform: bool,
    pub clamp: bool,
    pub taper: Option<f64>,
    pub label: i32,
    pub tag: i32,
    pub material: Option<i32>,
    pub tolerance: f64,
}

pub fn exec_layer(mesh: &mut EditMesh, faces: &[i32], options: &LayerOptions) -> OpPacketResult {
    if faces.is_empty() {
        return Err(OpError::new(
            "model-selection-empty",
            "layer requires at least one selected face",
        ));
    }
    let offset = options.offset;
    if !offset.is_finite() {
        return Err(
            OpError::invalid_argument("offset is a finite length")
                .with_detail(format!("{{\"offset\":{}}}", json_f64(offset))),
        );
    }
    let thickness = options.thickness;
    if !thickness.is_finite() || thickness < 0.0 {
        return Err(
            OpError::invalid_argument("thickness is a finite length >= 0")
                .with_detail(format!("{{\"thickness\":{}}}", json_f64(thickness))),
        );
    }
    let rim_name = options.rim.as_deref().unwrap_or("closed");
    if rim_name != "closed" && rim_name != "open" {
        return Err(
            OpError::invalid_argument("rim is 'closed' or 'open'")
                .with_detail(format!("{{\"rim\":{}}}", json_escape(rim_name))),
        );
    }
    if let Some(taper_val) = options.taper {
        if thickness == 0.0 || options.rim.as_deref() == Some("open") {
            let rim_part = match &options.rim {
                Some(r) => format!(",\"rim\":{}", json_escape(r)),
                None => String::new(),
            };
            return Err(
                OpError::invalid_argument("taper applies to a closed layer with a thickness")
                    .with_detail(format!(
                        "{{\"taper\":{},\"thickness\":{}{rim_part}}}",
                        json_f64(taper_val),
                        json_f64(thickness)
                    )),
            );
        }
    }
    if options.rim.is_some() && thickness == 0.0 {
        return Err(
            OpError::invalid_argument("rim applies to a layer with a thickness").with_detail(
                format!(
                    "{{\"rim\":{},\"thickness\":{}}}",
                    json_escape(rim_name),
                    json_f64(thickness)
                ),
            ),
        );
    }
    if offset == 0.0 && thickness == 0.0 {
        return Err(
            OpError::no_effect("a layer has an offset or a thickness")
                .with_detail(format!(
                    "{{\"offset\":{},\"thickness\":{}}}",
                    json_f64(offset),
                    json_f64(thickness)
                ))
                .with_hint("pass offset (the gap to the surface) or thickness, or use duplicate()"),
        );
    }

    let surface = if options.conform {
        Some(SurfaceQuery::of(mesh, faces)?)
    } else {
        None
    };

    let before_faces: HashSet<i32> = if options.material.is_some() {
        mesh.faces().into_iter().collect()
    } else {
        HashSet::new()
    };

    let backup = mesh.clone();
    let copies = match duplicate_faces_from_backup(mesh, &backup, faces) {
        Ok(c) => c,
        Err(e) => {
            *mesh = backup;
            return Err(e);
        }
    };

    let tw = mesh.tag_words;
    for &f in &copies {
        let fu = f as usize;
        for w in 0..tw {
            mesh.f_tags[fu * tw + w] = 0;
        }
        if options.tag >= 0 {
            mesh.add_tag(f, options.tag);
        }
    }

    let mut report = OpReportPacket::new();
    mark_role(mesh, &copies, options.label, "layer");
    report.add_role("layer", copies.len() as u32);

    let mut gap_min = offset;
    let mut gap_max = offset;

    if offset != 0.0 {
        let offsets = match unit_offsets_full(mesh, &copies) {
            Ok(o) => o,
            Err(e) => {
                *mesh = backup;
                return Err(bevel_error_to_op_error(e));
            }
        };
        let mut moved: BTreeMap<i32, Vec3> = BTreeMap::new();
        for (&v, &unit) in &offsets.unit {
            moved.insert(v, add(mesh.position(v), scale(unit, offset)));
        }
        if let Some(ref surf) = surface {
            gap_min = f64::INFINITY;
            gap_max = f64::NEG_INFINITY;
            for p in moved.values_mut() {
                if let Some(hit) = surf.below(*p) {
                    let placed = add(hit.point, scale(hit.normal, offset));
                    *p = placed;
                    let reached = surf
                        .nearest(placed)
                        .map(|n| n.distance)
                        .unwrap_or(hit.distance);
                    gap_min = gap_min.min(reached);
                    gap_max = gap_max.max(reached);
                }
            }
        }
        let off = offset.abs();
        if surface.is_some()
            && gap_min.is_finite()
            && (gap_min < off * 0.9 || gap_max > off * 1.1)
        {
            report.push_diag(
                OpDiagnosticMsg::warn(format!(
                    "conform reached gaps of {}..{} m for offset {}: a concave region pulls the layer closer than its offset",
                    js_to_precision(gap_min, 3),
                    js_to_precision(gap_max, 3),
                    offset
                ))
                .with_detail(format!(
                    "{{\"gap\":{{\"min\":{},\"max\":{}}},\"offset\":{}}}",
                    json_f64(gap_min),
                    json_f64(gap_max),
                    json_f64(offset)
                )),
            );
        }
        for (&v, &p) in &moved {
            mesh.set_position(v, p[0], p[1], p[2]);
        }
        if !offsets.mitered.is_empty() {
            let shown = &offsets.mitered[..offsets.mitered.len().min(MAX_REPORTED)];
            report.push_diag(
                OpDiagnosticMsg::warn(format!(
                    "{} layer vertex offset(s) clamped at the miter limit",
                    offsets.mitered.len()
                ))
                .with_detail(format!(
                    "{{\"vertices\":{},\"count\":{}}}",
                    fmt_i32_list(shown),
                    offsets.mitered.len()
                )),
            );
        }
    }

    if thickness > 0.0 {
        let shell_opts = ShellFullOptions {
            thickness,
            direction: ShellDirection::Out,
            clamp: options.clamp,
            taper: options.taper,
            folds: Vec::new(),
            label: options.label,
            tolerance: options.tolerance,
        };
        let walled = match shell_full(mesh, &copies, &[], &shell_opts) {
            Ok(rep) => rep,
            Err(e) => {
                *mesh = backup;
                return Err(bevel_error_to_op_error(e));
            }
        };
        for d in walled.diagnostics {
            let msg = if d.severity == "warn" {
                OpDiagnosticMsg::warn(d.message)
            } else {
                OpDiagnosticMsg::info(d.message)
            };
            report.push_diag(msg.with_detail(d.detail_json));
        }
        let tw_after = mesh.tag_words;
        for &f in walled.inner.iter().chain(walled.rims.iter()) {
            let fu = f as usize;
            for w in 0..tw_after {
                mesh.f_tags[fu * tw_after + w] = 0;
            }
            if options.tag >= 0 {
                mesh.add_tag(f, options.tag);
            }
        }
        if rim_name == "open" {
            for &f in &walled.rims {
                mesh.remove_face(f);
            }
        }
        report.add_role("inner", walled.inner.len() as u32);
        if rim_name == "closed" && !walled.rims.is_empty() {
            report.add_role("rim", walled.rims.len() as u32);
        }
    }

    if let Some(mat) = options.material {
        for f in mesh.faces() {
            if !before_faces.contains(&f) {
                mesh.f_material[f as usize] = mat;
            }
        }
    }

    let boundary: usize = copies
        .iter()
        .filter(|&&f| mesh.is_face_alive(f))
        .map(|&f| {
            mesh.face_halves(f)
                .into_iter()
                .filter(|&h| mesh.h_face[(h ^ 1) as usize] == NONE)
                .count()
        })
        .sum();

    let thick_msg = if thickness > 0.0 {
        format!(", {thickness} m thick")
    } else {
        String::new()
    };
    let mut detail = format!(
        "{{\"faces\":{},\"offset\":{},\"thickness\":{}",
        copies.len(),
        json_f64(offset),
        json_f64(thickness)
    );
    if thickness > 0.0 {
        detail.push_str(&format!(",\"rim\":{}", json_escape(rim_name)));
    }
    if options.conform {
        detail.push_str(&format!(
            ",\"gap\":{{\"min\":{},\"max\":{}}}",
            json_f64(gap_min),
            json_f64(gap_max)
        ));
    }
    detail.push_str(&format!(",\"openEdges\":{boundary}}}"));

    report.push_diag(
        OpDiagnosticMsg::info(format!(
            "layer of {} faces at {} m{thick_msg}",
            copies.len(),
            offset
        ))
        .with_detail(detail),
    );

    Ok(report)
}

/// Binary packet entrypoint for `layer`:
/// 1. `faces`: `vec_i32`
/// 2. `offset`: `f64`
/// 3. `thickness`: `f64` (0.0 if omitted)
/// 4. `rim`: `opt_string` (`None` if omitted, `Some("closed" | "open" | ...)` if given)
/// 5. `conform`: `bool`
/// 6. `clamp`: `bool`
/// 7. `taper`: `opt_f64`
/// 8. `label`: `i32` (0 if unlabeled)
/// 9. `tag`: `i32` (-1 if untagged)
/// 10. `material`: `opt_i32` (`Some(slot)` if explicit material option provided, else `None`)
/// 11. `tolerance`: `f64`
pub fn exec_layer_packet(mesh: &mut EditMesh, reader: &mut BinReader<'_>) -> OpPacketResult {
    let faces = reader.vec_i32()?;
    let offset = reader.f64()?;
    let thickness = reader.f64()?;
    let rim = reader.opt_string()?;
    let conform = reader.bool()?;
    let clamp = reader.bool()?;
    let taper = reader.opt_f64()?;
    let label = reader.i32()?;
    let tag = reader.i32()?;
    let material = reader.opt_i32()?;
    let tolerance = reader.f64()?;

    exec_layer(
        mesh,
        &faces,
        &LayerOptions {
            offset,
            thickness,
            rim,
            conform,
            clamp,
            taper,
            label,
            tag,
            material,
            tolerance,
        },
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mesh::geom::is_closed;
    use crate::ops::primitives::{append_sphere, Attribution};

    fn make_sphere_band() -> (EditMesh, Vec<i32>) {
        let mut mesh = EditMesh::new();
        let body_tag = mesh.tag_index("body", true);
        append_sphere(
            &mut mesh,
            0.2,
            32,
            16,
            [0.0, 0.0, 0.0],
            Attribution {
                label: 0,
                material: 0,
                tag: body_tag,
            },
        )
        .unwrap();
        let band: Vec<i32> = mesh
            .faces()
            .into_iter()
            .filter(|&f| {
                mesh.face_vertices(f)
                    .into_iter()
                    .all(|v| {
                        let y = mesh.position(v)[1];
                        (-0.06..=0.12).contains(&y)
                    })
            })
            .collect();
        (mesh, band)
    }

    #[test]
    fn layer_sheet_and_thick_wall() {
        let (mut mesh, band) = make_sphere_band();
        assert_eq!(band.len(), 128);
        let label = mesh.name_index_label("dress");
        let tag = mesh.tag_index("dress", true);
        let mat = mesh.name_index_material("cloth");
        let rep = exec_layer(
            &mut mesh,
            &band,
            &LayerOptions {
                offset: 0.004,
                thickness: 0.0,
                rim: None,
                conform: false,
                clamp: false,
                taper: None,
                label,
                tag,
                material: Some(mat),
                tolerance: 1e-6,
            },
        )
        .unwrap();
        assert_eq!(rep.roles, vec![("layer".to_string(), 128)]);
        let body_tag = mesh.find_tag_index("body");
        let body_cnt = mesh.faces().into_iter().filter(|&f| mesh.has_tag(f, body_tag)).count();
        let dress_cnt = mesh.faces().into_iter().filter(|&f| mesh.has_tag(f, tag)).count();
        let mat_cnt = mesh.faces().into_iter().filter(|&f| mesh.f_material[f as usize] == mat).count();
        assert_eq!(body_cnt, 512);
        assert_eq!(dress_cnt, 128);
        assert_eq!(mat_cnt, 128);

        // Thick closed wall
        let (mut mesh2, band2) = make_sphere_band();
        let l2 = mesh2.name_index_label("dress");
        let rep2 = exec_layer(
            &mut mesh2,
            &band2,
            &LayerOptions {
                offset: 0.004,
                thickness: 0.003,
                rim: None,
                conform: false,
                clamp: false,
                taper: None,
                label: l2,
                tag: -1,
                material: None,
                tolerance: 1e-6,
            },
        )
        .unwrap();
        assert!(is_closed(&mesh2));
        assert_eq!(
            rep2.roles,
            vec![
                ("layer".to_string(), 128),
                ("inner".to_string(), 128),
                ("rim".to_string(), 64),
            ]
        );
    }

    #[test]
    fn layer_rejects_bad_arguments_and_no_effect() {
        let (mut mesh, band) = make_sphere_band();
        let make_opts = || LayerOptions {
            offset: 0.0,
            thickness: 0.0,
            rim: None,
            conform: false,
            clamp: false,
            taper: None,
            label: 0,
            tag: -1,
            material: None,
            tolerance: 1e-6,
        };
        assert_eq!(
            exec_layer(&mut mesh, &band, &make_opts()).unwrap_err().code,
            "model-op-no-effect"
        );
        assert_eq!(
            exec_layer(&mut mesh, &band, &LayerOptions { offset: f64::NAN, ..make_opts() })
                .unwrap_err()
                .code,
            "model-invalid-argument"
        );
        assert_eq!(
            exec_layer(
                &mut mesh,
                &band,
                &LayerOptions {
                    offset: 0.01,
                    rim: Some("open".to_string()),
                    ..make_opts()
                }
            )
            .unwrap_err()
            .code,
            "model-invalid-argument"
        );
        assert_eq!(
            exec_layer(
                &mut mesh,
                &band,
                &LayerOptions {
                    offset: 0.01,
                    thickness: 0.01,
                    rim: Some("flat".to_string()),
                    ..make_opts()
                }
            )
            .unwrap_err()
            .code,
            "model-invalid-argument"
        );
    }
}
