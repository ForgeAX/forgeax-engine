//! Zero-copy C-ABI WASM exports for Quad remeshing, 4-RoSy cross fields,
//! min-cost flow, QuadriFlow integer offset flow, quad quality, certified
//! feature deviation, and 2-RoSy tangent line fields.
//!
//! Status convention:
//! - `0`: succeeded (`rt.last_blob` holds UTF-8 JSON or `[u32 json_len][utf8 json][aligned binary payload]`)
//! - `1`: domain/validation error (`rt.last_blob` holds `{"code":...,"expected":...,"detail":...,"hint":...}` JSON)
//! - `< 0`: kernel/FFI error (invalid handle, malformed binary payload)

use std::fmt::Write as _;

use forgeax_modeling_kernel::error::KernelError;
use forgeax_modeling_kernel::mesh::EditMesh;
use forgeax_modeling_kernel::ops::bevel_full::BevelError;
use forgeax_modeling_kernel::quad::cross_field::{
    cross_field, CrossFieldOptions, SolveKind, ZonePinOptions,
};
use forgeax_modeling_kernel::quad::features::{
    constraint_segments, feature_deviation_with_depth, ConstraintGroup, FeatureConstraint,
};
use forgeax_modeling_kernel::quad::field::{CrossField, FieldSite, PositionField};
use forgeax_modeling_kernel::quad::integer_flow::{solve_integer_offsets, IntegerFlowOptions};
use forgeax_modeling_kernel::quad::min_cost_flow::{min_cost_flow, FlowOptions, FlowProblem};
use forgeax_modeling_kernel::quad::quality::quality_of;
use forgeax_modeling_kernel::quad::remesh::{
    quad_remesh, QuadFaceProvenance, QuadRemeshOptions, QuadRemeshReport,
};
use forgeax_modeling_kernel::quad::trimesh::TriMesh;
use forgeax_modeling_kernel::solve::line_field::build_line_field_with_options;

use crate::{kernel_status, read_i32_slice};

const CF_FLAG_HAS_SHARP_DEGREES: u32 = 1 << 0;
const CF_FLAG_CONSTRAIN: u32 = 1 << 1;
const CF_FLAG_HAS_CURVATURE_ALIGNMENT: u32 = 1 << 2;
const CF_FLAG_HAS_ZONE_PIN: u32 = 1 << 3;
const CF_FLAG_HAS_INPUT_FACE_OF: u32 = 1 << 4;

const MCF_FLAG_HAS_MAX_PHASES: u32 = 1 << 0;

const IF_FLAG_FLOW_DISABLED: u32 = 1 << 0;
const IF_FLAG_HAS_MAX_CAPACITY: u32 = 1 << 1;
const IF_FLAG_HAS_MAX_PHASES: u32 = 1 << 2;
const IF_FLAG_SITE_IS_VERTEX: u32 = 1 << 3;

const FD_FLAG_HAS_FACES: u32 = 1 << 0;
const FD_FLAG_SEGMENTS_MODE: u32 = 1 << 1;

const LF_FLAG_PRINCIPAL: u32 = 1 << 0;
const LF_FLAG_HAS_TRI_DATA: u32 = 1 << 1;

#[inline]
unsafe fn read_bytes<'a>(ptr: u32, len: u32) -> &'a [u8] {
    if len == 0 {
        &[]
    } else {
        std::slice::from_raw_parts(ptr as *const u8, len as usize)
    }
}

fn json_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\x08' => out.push_str("\\b"),
            '\x0c' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

fn json_f64(v: f64) -> String {
    if v.is_finite() {
        format!("{v}")
    } else if v.is_infinite() {
        if v.is_sign_positive() {
            "\"Infinity\"".to_string()
        } else {
            "\"-Infinity\"".to_string()
        }
    } else {
        "\"NaN\"".to_string()
    }
}

fn serialize_err(be: &BevelError) -> Vec<u8> {
    let hint = match &be.hint {
        Some(h) => json_escape(h),
        None => "null".to_string(),
    };
    format!(
        "{{\"code\":{},\"expected\":{},\"detail\":{},\"hint\":{}}}",
        json_escape(be.code),
        json_escape(&be.message),
        be.detail_json,
        hint,
    )
    .into_bytes()
}

struct BinReader<'a> {
    buf: &'a [u8],
    pos: usize,
}

impl<'a> BinReader<'a> {
    fn new(buf: &'a [u8]) -> Self {
        Self { buf, pos: 0 }
    }

    fn take(&mut self, len: usize) -> Option<&'a [u8]> {
        let end = self.pos.checked_add(len)?;
        if end > self.buf.len() {
            return None;
        }
        let slice = &self.buf[self.pos..end];
        self.pos = end;
        Some(slice)
    }

    fn u32(&mut self) -> Option<u32> {
        let b = self.take(4)?;
        Some(u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
    }

    fn i32(&mut self) -> Option<i32> {
        self.u32().map(|v| v as i32)
    }

    fn u64(&mut self) -> Option<u64> {
        let b = self.take(8)?;
        Some(u64::from_le_bytes([
            b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7],
        ]))
    }

    fn f64(&mut self) -> Option<f64> {
        let b = self.take(8)?;
        Some(f64::from_le_bytes([
            b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7],
        ]))
    }

    fn u32_vec(&mut self, count: usize) -> Option<Vec<u32>> {
        let byte_len = count.checked_mul(4)?;
        let raw = self.take(byte_len)?;
        let mut out = Vec::with_capacity(count);
        for chunk in raw.chunks_exact(4) {
            out.push(u32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]));
        }
        Some(out)
    }

    fn i32_vec(&mut self, count: usize) -> Option<Vec<i32>> {
        let byte_len = count.checked_mul(4)?;
        let raw = self.take(byte_len)?;
        let mut out = Vec::with_capacity(count);
        for chunk in raw.chunks_exact(4) {
            out.push(i32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]));
        }
        Some(out)
    }

    fn f64_vec(&mut self, count: usize) -> Option<Vec<f64>> {
        let byte_len = count.checked_mul(8)?;
        let raw = self.take(byte_len)?;
        let mut out = Vec::with_capacity(count);
        for chunk in raw.chunks_exact(8) {
            out.push(f64::from_le_bytes([
                chunk[0], chunk[1], chunk[2], chunk[3], chunk[4], chunk[5], chunk[6], chunk[7],
            ]));
        }
        Some(out)
    }

    fn edge_pairs(&mut self, pair_count: usize) -> Option<Vec<[u32; 2]>> {
        let byte_len = pair_count.checked_mul(8)?;
        let raw = self.take(byte_len)?;
        let mut out = Vec::with_capacity(pair_count);
        for chunk in raw.chunks_exact(8) {
            let a = u32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
            let b = u32::from_le_bytes([chunk[4], chunk[5], chunk[6], chunk[7]]);
            out.push([a, b]);
        }
        Some(out)
    }

    fn str_owned(&mut self) -> Option<String> {
        let len = self.u32()? as usize;
        let bytes = self.take(len)?;
        std::str::from_utf8(bytes).ok().map(str::to_string)
    }

    fn vec3(&mut self) -> Option<[f64; 3]> {
        Some([self.f64()?, self.f64()?, self.f64()?])
    }
}

struct BinWriter {
    buf: Vec<u8>,
}

impl BinWriter {
    fn with_json_header(json: &str, align: usize, binary_capacity: usize) -> Self {
        let jb = json.as_bytes();
        let header_len = 4 + jb.len();
        let padded = (header_len + (align - 1)) & !(align - 1);
        let mut buf = Vec::with_capacity(padded + binary_capacity);
        buf.extend_from_slice(&(jb.len() as u32).to_le_bytes());
        buf.extend_from_slice(jb);
        buf.resize(padded, 0u8);
        Self { buf }
    }

    fn push_u64(&mut self, v: u64) {
        self.buf.extend_from_slice(&v.to_le_bytes());
    }

    fn push_f64(&mut self, v: f64) {
        self.buf.extend_from_slice(&v.to_le_bytes());
    }

    fn push_i32(&mut self, v: i32) {
        self.buf.extend_from_slice(&v.to_le_bytes());
    }

    fn push_u8_slice(&mut self, s: &[u8]) {
        self.buf.extend_from_slice(s);
    }

    fn push_u32_slice(&mut self, s: &[u32]) {
        for &v in s {
            self.buf.extend_from_slice(&v.to_le_bytes());
        }
    }

    fn push_i32_slice(&mut self, s: &[i32]) {
        for &v in s {
            self.buf.extend_from_slice(&v.to_le_bytes());
        }
    }

    fn push_f64_slice(&mut self, s: &[f64]) {
        for &v in s {
            self.buf.extend_from_slice(&v.to_le_bytes());
        }
    }

    fn finish(self) -> Vec<u8> {
        self.buf
    }
}

fn malformed(field: &'static str) -> KernelError {
    KernelError::invalid_value(field, "malformed binary payload")
}

fn decode_constraints(r: &mut BinReader<'_>, count: usize) -> Option<Vec<FeatureConstraint>> {
    let mut out = Vec::with_capacity(count);
    for _ in 0..count {
        let id = r.str_owned()?;
        let tolerance = r.f64()?;
        let pt_count = r.u32()? as usize;
        let _byte_check = pt_count.checked_mul(24)?;
        let mut polyline = Vec::with_capacity(pt_count);
        for _ in 0..pt_count {
            polyline.push(r.vec3()?);
        }
        out.push(FeatureConstraint {
            id,
            polyline,
            tolerance,
        });
    }
    Some(out)
}

fn decode_constraint_groups(r: &mut BinReader<'_>, count: usize) -> Option<Vec<ConstraintGroup>> {
    let mut out = Vec::with_capacity(count);
    for _ in 0..count {
        let id = r.str_owned()?;
        let tolerance = r.f64()?;
        let seg_count = r.u32()? as usize;
        let _byte_check = seg_count.checked_mul(48)?;
        let mut segments = Vec::with_capacity(seg_count);
        for _ in 0..seg_count {
            let a = r.vec3()?;
            let b = r.vec3()?;
            segments.push((a, b));
        }
        out.push(ConstraintGroup {
            id,
            segments,
            tolerance,
        });
    }
    Some(out)
}

fn format_string_array(items: &[String]) -> String {
    let mut out = String::from("[");
    for (idx, item) in items.iter().enumerate() {
        if idx > 0 {
            out.push(',');
        }
        out.push_str(&json_escape(item));
    }
    out.push(']');
    out
}

fn solve_kind_str(kind: SolveKind) -> &'static str {
    match kind {
        SolveKind::Eigen => "eigen",
        SolveKind::Dirichlet => "dirichlet",
        SolveKind::Aligned => "aligned",
    }
}

fn run_quad_cross_field(raw: &[u8]) -> Result<(i32, Vec<u8>), KernelError> {
    let mut r = BinReader::new(raw);
    let flags = r.u32().ok_or_else(|| malformed("payload"))?;
    let max_eigen_iterations = r.u32().ok_or_else(|| malformed("payload"))? as usize;
    let pos_len = r.u32().ok_or_else(|| malformed("payload"))? as usize;
    let tri_len = r.u32().ok_or_else(|| malformed("payload"))? as usize;
    let feature_edge_count = r.u32().ok_or_else(|| malformed("payload"))? as usize;
    let hard_loop_edge_count = r.u32().ok_or_else(|| malformed("payload"))? as usize;
    let input_face_of_len = r.u32().ok_or_else(|| malformed("payload"))? as usize;
    let explicit_pin_count = r.u32().ok_or_else(|| malformed("payload"))? as usize;
    let sharp_degrees_val = r.f64().ok_or_else(|| malformed("payload"))?;
    let curvature_alignment_val = r.f64().ok_or_else(|| malformed("payload"))?;
    let zone_width = r.f64().ok_or_else(|| malformed("payload"))?;
    let max_pin_jump_degrees = r.f64().ok_or_else(|| malformed("payload"))?;
    let _work_budget = r.f64().ok_or_else(|| malformed("payload"))?;
    let _reserved = r.u64().ok_or_else(|| malformed("payload"))?;

    let positions = r.f64_vec(pos_len).ok_or_else(|| malformed("payload"))?;
    let pin_dirs_flat = r
        .f64_vec(
            explicit_pin_count
                .checked_mul(3)
                .ok_or_else(|| malformed("payload"))?,
        )
        .ok_or_else(|| malformed("payload"))?;
    let triangles = r.u32_vec(tri_len).ok_or_else(|| malformed("payload"))?;
    let edges = r
        .edge_pairs(feature_edge_count)
        .ok_or_else(|| malformed("payload"))?;
    let hard_loop_edges = r
        .edge_pairs(hard_loop_edge_count)
        .ok_or_else(|| malformed("payload"))?;
    let input_face_of_vec = r
        .u32_vec(input_face_of_len)
        .ok_or_else(|| malformed("payload"))?;
    let pin_tris = r
        .u32_vec(explicit_pin_count)
        .ok_or_else(|| malformed("payload"))?;

    let mut pin_triangles = Vec::with_capacity(explicit_pin_count);
    for i in 0..explicit_pin_count {
        pin_triangles.push((
            pin_tris[i],
            [
                pin_dirs_flat[3 * i],
                pin_dirs_flat[3 * i + 1],
                pin_dirs_flat[3 * i + 2],
            ],
        ));
    }

    let zone_pin = if (flags & CF_FLAG_HAS_ZONE_PIN) != 0 {
        Some(ZonePinOptions {
            hard_loop_edges,
            zone_width,
            max_pin_jump_degrees,
            input_face_of: if (flags & CF_FLAG_HAS_INPUT_FACE_OF) != 0 {
                Some(input_face_of_vec)
            } else {
                None
            },
        })
    } else {
        None
    };

    let mesh = TriMesh {
        positions,
        triangles,
    };
    let options = CrossFieldOptions {
        sharp_degrees: if (flags & CF_FLAG_HAS_SHARP_DEGREES) != 0 {
            Some(sharp_degrees_val)
        } else {
            None
        },
        edges,
        constrain: (flags & CF_FLAG_CONSTRAIN) != 0,
        max_eigen_iterations,
        curvature_alignment: if (flags & CF_FLAG_HAS_CURVATURE_ALIGNMENT) != 0 {
            Some(curvature_alignment_val)
        } else {
            None
        },
        pin_triangles,
        zone_pin,
    };

    match cross_field(&mesh, &options) {
        Ok(res) => {
            let vertex_count = res.field.mesh.positions.len() / 3;
            let face_count = res.field.mesh.triangles.len() / 3;
            let site_str = match res.field.site {
                FieldSite::Face => "face",
                FieldSite::Vertex => "vertex",
            };
            let mut sings = String::from("[");
            for (i, s) in res.field.singularities.iter().enumerate() {
                if i > 0 {
                    sings.push(',');
                }
                let _ = write!(sings, "{{\"at\":{},\"index\":{}}}", s.at, s.index);
            }
            sings.push(']');

            let mut solves = String::from("[");
            for (i, s) in res.report.solves.iter().enumerate() {
                if i > 0 {
                    solves.push(',');
                }
                let _ = write!(
                    solves,
                    "{{\"kind\":{},\"triangles\":{},\"iterations\":{},\"residual\":{}}}",
                    json_escape(solve_kind_str(s.kind)),
                    s.triangles,
                    s.iterations,
                    json_f64(s.residual),
                );
            }
            solves.push(']');

            let chi_str = match res.report.chi {
                Some(v) => v.to_string(),
                None => "null".to_string(),
            };
            let index_sum_str = match res.report.index_sum {
                Some(v) => v.to_string(),
                None => "null".to_string(),
            };
            let zone_json = match &res.report.zone_pin {
                Some(zp) => format!(
                    "{{\"zoneDistance\":{},\"zoneTriangles\":{},\"maxPinJumpDegrees\":{},\"singularitiesInZone\":{}}}",
                    json_f64(zp.zone_distance),
                    zp.zone_triangles,
                    json_f64(zp.max_pin_jump_degrees),
                    zp.singularities_in_zone,
                ),
                None => "null".to_string(),
            };

            let json = format!(
                "{{\"site\":{},\"vertexCount\":{},\"faceCount\":{},\"singularities\":{},\"report\":{{\"splitTriangles\":{},\"featureEdges\":{},\"constrainedTriangles\":{},\"components\":{},\"solves\":{},\"energy\":{},\"chi\":{},\"indexSum\":{},\"indexRounding\":{},\"featureAngleError\":{{\"max\":{},\"samples\":{}}}}},\"zonePin\":{}}}",
                json_escape(site_str),
                vertex_count,
                face_count,
                sings,
                res.report.split_triangles,
                res.report.feature_edges,
                res.report.constrained_triangles,
                res.report.components,
                solves,
                json_f64(res.report.energy),
                chi_str,
                index_sum_str,
                json_f64(res.report.index_rounding),
                json_f64(res.report.feature_angle_error.max),
                res.report.feature_angle_error.samples,
                zone_json,
            );

            let extra_zone_bytes = if res.report.zone_pin.is_some() {
                2 * face_count
            } else {
                0
            };
            let bin_cap = (res.field.mesh.positions.len()
                + res.field.normal.len()
                + res.field.direction.len())
                * 8
                + (res.field.mesh.triangles.len() + res.report.split_map.len()) * 4
                + res.field.fixed.len()
                + extra_zone_bytes;
            let mut w = BinWriter::with_json_header(&json, 8, bin_cap);
            w.push_f64_slice(&res.field.mesh.positions);
            w.push_f64_slice(&res.field.normal);
            w.push_f64_slice(&res.field.direction);
            w.push_u32_slice(&res.field.mesh.triangles);
            w.push_u32_slice(&res.report.split_map);
            w.push_u8_slice(&res.field.fixed);
            if let Some(ref zp) = res.report.zone_pin {
                w.push_u8_slice(&zp.zone);
                w.push_u8_slice(&zp.added);
            }
            Ok((0, w.finish()))
        }
        Err(be) => Ok((1, serialize_err(&be))),
    }
}

fn run_quad_min_cost_flow(raw: &[u8]) -> Result<(i32, Vec<u8>), KernelError> {
    let mut r = BinReader::new(raw);
    let node_count = r.u32().ok_or_else(|| malformed("payload"))? as usize;
    let from_len = r.u32().ok_or_else(|| malformed("payload"))? as usize;
    let to_len = r.u32().ok_or_else(|| malformed("payload"))? as usize;
    let cap_len = r.u32().ok_or_else(|| malformed("payload"))? as usize;
    let cost_len = r.u32().ok_or_else(|| malformed("payload"))? as usize;
    let supply_len = r.u32().ok_or_else(|| malformed("payload"))? as usize;
    let max_phases_val = r.u32().ok_or_else(|| malformed("payload"))? as usize;
    let flags = r.u32().ok_or_else(|| malformed("payload"))?;

    let from = r.i32_vec(from_len).ok_or_else(|| malformed("payload"))?;
    let to = r.i32_vec(to_len).ok_or_else(|| malformed("payload"))?;
    let capacity = r.i32_vec(cap_len).ok_or_else(|| malformed("payload"))?;
    let cost = r.i32_vec(cost_len).ok_or_else(|| malformed("payload"))?;
    let supply = r.i32_vec(supply_len).ok_or_else(|| malformed("payload"))?;

    let problem = FlowProblem {
        node_count,
        from: &from,
        to: &to,
        capacity: &capacity,
        cost: &cost,
        supply: &supply,
    };
    let options = if (flags & MCF_FLAG_HAS_MAX_PHASES) != 0 {
        FlowOptions {
            max_phases: max_phases_val,
        }
    } else {
        FlowOptions::default()
    };

    match min_cost_flow(&problem, &options) {
        Ok(sol) => {
            let json = format!(
                "{{\"feasible\":{},\"cost\":{},\"shipped\":{},\"required\":{},\"dijkstraRounds\":{}}}",
                sol.feasible, sol.cost, sol.shipped, sol.required, sol.dijkstra_rounds,
            );
            let mut w = BinWriter::with_json_header(&json, 4, sol.flow.len() * 4);
            w.push_i32_slice(&sol.flow);
            Ok((0, w.finish()))
        }
        Err(be) => Ok((1, serialize_err(&be))),
    }
}

fn run_quad_integer_flow(raw: &[u8]) -> Result<(i32, Vec<u8>), KernelError> {
    let mut r = BinReader::new(raw);
    let flags = r.u32().ok_or_else(|| malformed("payload"))?;
    let max_capacity_val = r.i32().ok_or_else(|| malformed("payload"))?;
    let max_phases_val = r.u32().ok_or_else(|| malformed("payload"))? as usize;
    let pos_len = r.u32().ok_or_else(|| malformed("payload"))? as usize;
    let tri_len = r.u32().ok_or_else(|| malformed("payload"))? as usize;
    let normal_len = r.u32().ok_or_else(|| malformed("payload"))? as usize;
    let direction_len = r.u32().ok_or_else(|| malformed("payload"))? as usize;
    let origin_len = r.u32().ok_or_else(|| malformed("payload"))? as usize;
    let vertex_source_len = r.u32().ok_or_else(|| malformed("payload"))? as usize;
    let _reserved = r.u32().ok_or_else(|| malformed("payload"))?;
    let scale = r.f64().ok_or_else(|| malformed("payload"))?;

    let positions = r.f64_vec(pos_len).ok_or_else(|| malformed("payload"))?;
    let normal = r.f64_vec(normal_len).ok_or_else(|| malformed("payload"))?;
    let direction = r.f64_vec(direction_len).ok_or_else(|| malformed("payload"))?;
    let origin = r.f64_vec(origin_len).ok_or_else(|| malformed("payload"))?;
    let triangles = r.u32_vec(tri_len).ok_or_else(|| malformed("payload"))?;
    let vertex_source = r
        .u32_vec(vertex_source_len)
        .ok_or_else(|| malformed("payload"))?;

    let site = if (flags & IF_FLAG_SITE_IS_VERTEX) != 0 {
        FieldSite::Vertex
    } else {
        FieldSite::Face
    };
    let field = PositionField {
        orientation: CrossField {
            site,
            mesh: TriMesh {
                positions,
                triangles,
            },
            normal,
            direction,
            fixed: Vec::new(),
            singularities: Vec::new(),
        },
        scale,
        origin,
        vertex_source,
    };
    let options = IntegerFlowOptions {
        flow_disabled: (flags & IF_FLAG_FLOW_DISABLED) != 0,
        max_capacity: if (flags & IF_FLAG_HAS_MAX_CAPACITY) != 0 {
            Some(max_capacity_val)
        } else {
            None
        },
        max_phases: if (flags & IF_FLAG_HAS_MAX_PHASES) != 0 {
            Some(max_phases_val)
        } else {
            None
        },
    };

    match solve_integer_offsets(&field, &options) {
        Ok(res) => {
            let rep = &res.report;
            let json = format!(
                "{{\"edgeCount\":{},\"report\":{{\"faces\":{},\"edges\":{},\"boundaryEdges\":{},\"initialSingularities\":{},\"finalSingularities\":{},\"initialChargeL1\":{},\"finalChargeL1\":{},\"changedEdges\":{},\"changeL1\":{},\"capacity\":{},\"flowDisabled\":{}}}}}",
                res.offsets.len(),
                rep.faces,
                rep.edges,
                rep.boundary_edges,
                rep.initial_singularities,
                rep.final_singularities,
                rep.initial_charge_l1,
                rep.final_charge_l1,
                rep.changed_edges,
                rep.change_l1,
                rep.capacity,
                rep.flow_disabled,
            );
            let mut w = BinWriter::with_json_header(&json, 4, res.offsets.len() * 16);
            for edge in &res.offsets {
                w.push_i32(edge.vertices[0] as i32);
                w.push_i32(edge.vertices[1] as i32);
                w.push_i32(edge.offset[0]);
                w.push_i32(edge.offset[1]);
            }
            Ok((0, w.finish()))
        }
        Err(be) => Ok((1, serialize_err(&be))),
    }
}

fn decode_quad_remesh_input(raw: &[u8]) -> Result<(Vec<i32>, QuadRemeshOptions), KernelError> {
    let mut r = BinReader::new(raw);
    let face_count = r.u32().ok_or_else(|| malformed("payload"))? as usize;
    let constraint_count = r.u32().ok_or_else(|| malformed("payload"))? as usize;
    let sharp_degrees = r.f64().ok_or_else(|| malformed("payload"))?;
    let max_angle = r.f64().ok_or_else(|| malformed("payload"))?;
    let max_planarity = r.f64().ok_or_else(|| malformed("payload"))?;
    let faces = r.i32_vec(face_count).ok_or_else(|| malformed("payload"))?;
    let constraints =
        decode_constraints(&mut r, constraint_count).ok_or_else(|| malformed("payload"))?;
    Ok((
        faces,
        QuadRemeshOptions {
            constraints,
            sharp_degrees,
            max_angle,
            max_planarity,
        },
    ))
}

fn encode_quad_remesh_output(
    new_handle: u64,
    provenance: &[QuadFaceProvenance],
    report: &QuadRemeshReport,
) -> Vec<u8> {
    let mut prov_json = String::from("[");
    for (i, p) in provenance.iter().enumerate() {
        if i > 0 {
            prov_json.push(',');
        }
        let _ = write!(prov_json, "{{\"face\":{},\"sources\":[", p.face);
        for (j, &s) in p.sources.iter().enumerate() {
            if j > 0 {
                prov_json.push(',');
            }
            let _ = write!(prov_json, "{s}");
        }
        let _ = write!(prov_json, "],\"kind\":{}}}", json_escape(p.kind.as_str()));
    }
    prov_json.push(']');

    let mut c_ids = String::from("[");
    let mut c_unresolved = String::from("[");
    for (i, (id, entry)) in report.feature_deviation.by_constraint.iter().enumerate() {
        if i > 0 {
            c_ids.push(',');
            c_unresolved.push(',');
        }
        c_ids.push_str(&json_escape(id));
        c_unresolved.push_str(if entry.unresolved { "true" } else { "false" });
    }
    c_ids.push(']');
    c_unresolved.push(']');

    let q = &report.quality;
    let json = format!(
        "{{\"provenance\":{},\"report\":{{\"quality\":{{\"interiorNon4Valence\":{},\"boundaryEdges\":{},\"nonQuadFaces\":{}}},\"constraintIds\":{},\"constraintUnresolved\":{},\"unresolvedFeatures\":{},\"residualTriangles\":{},\"scope\":{},\"measuredFaces\":{}}}}}",
        prov_json,
        q.interior_non4_valence,
        q.boundary_edges,
        q.non_quad_faces,
        c_ids,
        c_unresolved,
        format_string_array(&report.unresolved_features),
        report.residual_triangles,
        json_escape(report.scope),
        report.measured_faces,
    );

    let c_count = report.feature_deviation.by_constraint.len();
    let mut w = BinWriter::with_json_header(&json, 8, 8 + (4 + c_count) * 8);
    w.push_u64(new_handle);
    w.push_f64(q.quad_ratio);
    w.push_f64(q.scaled_jacobian.min);
    w.push_f64(q.scaled_jacobian.mean);
    w.push_f64(report.feature_deviation.max);
    for (_, entry) in &report.feature_deviation.by_constraint {
        w.push_f64(entry.distance);
    }
    w.finish()
}

fn run_quad_quality_of(mesh: &EditMesh, face_ids: Option<&[i32]>) -> Vec<u8> {
    let q = quality_of(mesh, face_ids);
    format!(
        "{{\"quadRatio\":{},\"scaledJacobian\":{{\"min\":{},\"mean\":{}}},\"interiorNon4Valence\":{},\"boundaryEdges\":{},\"nonQuadFaces\":{}}}",
        json_f64(q.quad_ratio),
        json_f64(q.scaled_jacobian.min),
        json_f64(q.scaled_jacobian.mean),
        q.interior_non4_valence,
        q.boundary_edges,
        q.non_quad_faces,
    )
    .into_bytes()
}

fn run_quad_feature_deviation(mesh: &EditMesh, raw: &[u8]) -> Result<Vec<u8>, KernelError> {
    let mut r = BinReader::new(raw);
    let depth_limit = r.u32().ok_or_else(|| malformed("payload"))? as usize;
    let flags = r.u32().ok_or_else(|| malformed("payload"))?;
    let face_count = r.u32().ok_or_else(|| malformed("payload"))? as usize;
    let group_count = r.u32().ok_or_else(|| malformed("payload"))? as usize;
    let faces = r.i32_vec(face_count).ok_or_else(|| malformed("payload"))?;
    let groups = if (flags & FD_FLAG_SEGMENTS_MODE) != 0 {
        decode_constraint_groups(&mut r, group_count).ok_or_else(|| malformed("payload"))?
    } else {
        let constraints =
            decode_constraints(&mut r, group_count).ok_or_else(|| malformed("payload"))?;
        constraint_segments(&constraints)
    };

    let face_opt = if (flags & FD_FLAG_HAS_FACES) != 0 {
        Some(faces.as_slice())
    } else {
        None
    };
    let dev = feature_deviation_with_depth(mesh, &groups, depth_limit, face_opt);

    let mut c_ids = String::from("[");
    let mut c_unresolved = String::from("[");
    for (i, (id, entry)) in dev.by_constraint.iter().enumerate() {
        if i > 0 {
            c_ids.push(',');
            c_unresolved.push(',');
        }
        c_ids.push_str(&json_escape(id));
        c_unresolved.push_str(if entry.unresolved { "true" } else { "false" });
    }
    c_ids.push(']');
    c_unresolved.push(']');

    let json = format!(
        "{{\"constraintIds\":{},\"constraintUnresolved\":{},\"unresolved\":{}}}",
        c_ids,
        c_unresolved,
        format_string_array(&dev.unresolved),
    );

    let mut w = BinWriter::with_json_header(&json, 8, (1 + dev.by_constraint.len()) * 8);
    w.push_f64(dev.max);
    for (_, entry) in &dev.by_constraint {
        w.push_f64(entry.distance);
    }
    Ok(w.finish())
}

fn run_line_field(raw: &[u8]) -> Result<Vec<u8>, KernelError> {
    let mut r = BinReader::new(raw);
    let flags = r.u32().ok_or_else(|| malformed("payload"))?;
    let iterations = r.u32().ok_or_else(|| malformed("payload"))? as usize;
    let data_weight = r.f64().ok_or_else(|| malformed("payload"))?;
    let pos_len = r.u32().ok_or_else(|| malformed("payload"))? as usize;
    let tri_len = r.u32().ok_or_else(|| malformed("payload"))? as usize;
    let constraint_pair_count = r.u32().ok_or_else(|| malformed("payload"))? as usize;
    let _reserved = r.u32().ok_or_else(|| malformed("payload"))?;

    if pos_len % 3 != 0 || tri_len % 3 != 0 {
        return Err(KernelError::invalid_value(
            "payload",
            "positions and triangles lengths must be multiples of 3",
        ));
    }
    let vertex_count = pos_len / 3;
    let tri_count = tri_len / 3;
    let has_tri_data = (flags & LF_FLAG_HAS_TRI_DATA) != 0;

    let positions = r.f64_vec(pos_len).ok_or_else(|| malformed("payload"))?;
    let tri_data = if has_tri_data {
        r.f64_vec(tri_len).ok_or_else(|| malformed("payload"))?
    } else {
        Vec::new()
    };
    let triangles = r.i32_vec(tri_len).ok_or_else(|| malformed("payload"))?;
    let constraint_pairs_u32 = r
        .edge_pairs(constraint_pair_count)
        .ok_or_else(|| malformed("payload"))?;
    let tri_data_mask = if has_tri_data {
        r.take(tri_count)
            .ok_or_else(|| malformed("payload"))?
            .to_vec()
    } else {
        Vec::new()
    };

    for &idx in &triangles {
        if idx < 0 || (idx as usize) >= vertex_count {
            return Err(KernelError::invalid_value(
                "triangles",
                "triangle vertex index out of range",
            ));
        }
    }
    let constraints: Vec<(usize, usize)> = constraint_pairs_u32
        .into_iter()
        .map(|[a, b]| (a as usize, b as usize))
        .collect();

    let principal = (flags & LF_FLAG_PRINCIPAL) != 0;
    let out = if has_tri_data {
        build_line_field_with_options(
            &positions,
            &triangles,
            principal,
            &constraints,
            data_weight,
            iterations,
            Some(|t: usize, _centroid: [f64; 3], _normal: [f64; 3]| {
                if tri_data_mask[t] != 0 {
                    Some([tri_data[3 * t], tri_data[3 * t + 1], tri_data[3 * t + 2]])
                } else {
                    None
                }
            }),
        )
    } else {
        build_line_field_with_options::<fn(usize, [f64; 3], [f64; 3]) -> Option<[f64; 3]>>(
            &positions,
            &triangles,
            principal,
            &constraints,
            data_weight,
            iterations,
            None,
        )
    };

    let json = format!(
        "{{\"vertexCount\":{},\"constrained\":{},\"roughness\":{}}}",
        vertex_count,
        out.constrained,
        json_f64(out.roughness),
    );
    let mut w = BinWriter::with_json_header(&json, 8, (out.field.len() + out.normals.len()) * 8);
    w.push_f64_slice(&out.field);
    w.push_f64_slice(&out.normals);
    Ok(w.finish())
}

/// 4-RoSy feature-aligned cross field with optional curvature alignment, explicit triangle pins,
/// and no-singularity zone pinning.
#[no_mangle]
pub extern "C" fn mk_quad_cross_field(payload_ptr: u32, payload_len: u32) -> i32 {
    kernel_status(|rt| {
        let raw = unsafe { read_bytes(payload_ptr, payload_len) };
        let (status, blob) = run_quad_cross_field(raw)?;
        rt.last_blob = blob;
        Ok(status)
    })
}

/// Primal-dual successive shortest paths min-cost flow solver.
#[no_mangle]
pub extern "C" fn mk_quad_min_cost_flow(payload_ptr: u32, payload_len: u32) -> i32 {
    kernel_status(|rt| {
        let raw = unsafe { read_bytes(payload_ptr, payload_len) };
        let (status, blob) = run_quad_min_cost_flow(raw)?;
        rt.last_blob = blob;
        Ok(status)
    })
}

/// QuadriFlow minimum-L1 integer edge offset flow solver.
#[no_mangle]
pub extern "C" fn mk_quad_integer_flow(payload_ptr: u32, payload_len: u32) -> i32 {
    kernel_status(|rt| {
        let raw = unsafe { read_bytes(payload_ptr, payload_len) };
        let (status, blob) = run_quad_integer_flow(raw)?;
        rt.last_blob = blob;
        Ok(status)
    })
}

/// Quad-dominant triangle pairing remesher on a live Rust EditMesh handle.
#[no_mangle]
pub extern "C" fn mk_quad_remesh(mesh_handle: u64, payload_ptr: u32, payload_len: u32) -> i32 {
    kernel_status(|rt| {
        let raw = unsafe { read_bytes(payload_ptr, payload_len) };
        let (faces, options) = decode_quad_remesh_input(raw)?;
        let outcome = {
            let mesh = rt.mesh(mesh_handle)?;
            quad_remesh(mesh, &faces, &options)
        };
        match outcome {
            Ok(res) => {
                let new_handle = rt.meshes.insert(res.mesh).0;
                rt.last_blob = encode_quad_remesh_output(new_handle, &res.provenance, &res.report);
                Ok(0)
            }
            Err(be) => {
                rt.last_blob = serialize_err(&be);
                Ok(1)
            }
        }
    })
}

/// Compute `QuadQuality` directly on a live Rust EditMesh handle.
#[no_mangle]
pub extern "C" fn mk_quad_quality_of(
    mesh_handle: u64,
    faces_ptr: u32,
    faces_len: u32,
    has_faces: u8,
) -> i32 {
    kernel_status(|rt| {
        let face_ids = if has_faces != 0 {
            Some(unsafe { read_i32_slice(faces_ptr, faces_len) })
        } else {
            None
        };
        let blob = {
            let mesh = rt.mesh(mesh_handle)?;
            run_quad_quality_of(mesh, face_ids)
        };
        rt.last_blob = blob;
        Ok(0)
    })
}

/// Certified feature deviation of constraint polylines (or pre-expanded segment groups)
/// against a live Rust EditMesh handle.
#[no_mangle]
pub extern "C" fn mk_quad_feature_deviation(
    mesh_handle: u64,
    payload_ptr: u32,
    payload_len: u32,
) -> i32 {
    kernel_status(|rt| {
        let raw = unsafe { read_bytes(payload_ptr, payload_len) };
        let blob = {
            let mesh = rt.mesh(mesh_handle)?;
            run_quad_feature_deviation(mesh, raw)?
        };
        rt.last_blob = blob;
        Ok(0)
    })
}

/// Smooth 2-RoSy tangent line field (`solve::line_field`).
#[no_mangle]
pub extern "C" fn mk_line_field(payload_ptr: u32, payload_len: u32) -> i32 {
    kernel_status(|rt| {
        let raw = unsafe { read_bytes(payload_ptr, payload_len) };
        rt.last_blob = run_line_field(raw)?;
        Ok(0)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn split_blob(blob: &[u8], align: usize) -> (&str, &[u8]) {
        let json_len = u32::from_le_bytes([blob[0], blob[1], blob[2], blob[3]]) as usize;
        let json = std::str::from_utf8(&blob[4..4 + json_len]).unwrap();
        let bin_off = (4 + json_len + (align - 1)) & !(align - 1);
        (json, &blob[bin_off..])
    }

    #[test]
    fn min_cost_flow_packet_round_trips_ok_and_error() {
        let mut p = Vec::new();
        p.extend_from_slice(&3u32.to_le_bytes()); // node_count
        p.extend_from_slice(&3u32.to_le_bytes()); // from_len
        p.extend_from_slice(&3u32.to_le_bytes()); // to_len
        p.extend_from_slice(&3u32.to_le_bytes()); // cap_len
        p.extend_from_slice(&3u32.to_le_bytes()); // cost_len
        p.extend_from_slice(&3u32.to_le_bytes()); // supply_len
        p.extend_from_slice(&0u32.to_le_bytes()); // max_phases
        p.extend_from_slice(&0u32.to_le_bytes()); // flags
        for &v in &[0i32, 0, 1, 2, 1, 2, 2, 5, 5, 1, 2, 2, 3, 0, -3] {
            p.extend_from_slice(&v.to_le_bytes());
        }
        let (status, blob) = run_quad_min_cost_flow(&p).unwrap();
        assert_eq!(status, 0);
        let (json, bin) = split_blob(&blob, 4);
        assert!(json.contains("\"feasible\":true"));
        assert!(json.contains("\"cost\":6"));
        assert_eq!(bin.len(), 12);
        let f0 = i32::from_le_bytes([bin[0], bin[1], bin[2], bin[3]]);
        let f1 = i32::from_le_bytes([bin[4], bin[5], bin[6], bin[7]]);
        let f2 = i32::from_le_bytes([bin[8], bin[9], bin[10], bin[11]]);
        assert_eq!([f0, f1, f2], [2, 1, 1]);

        // Truncated payload yields kernel error
        assert!(run_quad_min_cost_flow(&p[..16]).is_err());
    }

    #[test]
    fn cross_field_packet_round_trips_tetrahedron() {
        let positions: [f64; 12] = [0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0];
        let triangles: [u32; 12] = [0, 2, 1, 0, 1, 3, 0, 3, 2, 1, 2, 3];
        let mut p = Vec::new();
        p.extend_from_slice(&CF_FLAG_CONSTRAIN.to_le_bytes());
        p.extend_from_slice(&300u32.to_le_bytes());
        p.extend_from_slice(&(positions.len() as u32).to_le_bytes());
        p.extend_from_slice(&(triangles.len() as u32).to_le_bytes());
        p.extend_from_slice(&0u32.to_le_bytes()); // feature_edges
        p.extend_from_slice(&0u32.to_le_bytes()); // hard_loop_edges
        p.extend_from_slice(&0u32.to_le_bytes()); // input_face_of
        p.extend_from_slice(&0u32.to_le_bytes()); // explicit_pins
        p.extend_from_slice(&30.0f64.to_le_bytes());
        p.extend_from_slice(&0.0f64.to_le_bytes());
        p.extend_from_slice(&2.0f64.to_le_bytes());
        p.extend_from_slice(&40.0f64.to_le_bytes());
        p.extend_from_slice(&200_000_000.0f64.to_le_bytes());
        p.extend_from_slice(&0u64.to_le_bytes());
        for &c in &positions {
            p.extend_from_slice(&c.to_le_bytes());
        }
        for &t in &triangles {
            p.extend_from_slice(&t.to_le_bytes());
        }
        let (status, blob) = run_quad_cross_field(&p).unwrap();
        assert_eq!(status, 0);
        let (json, bin) = split_blob(&blob, 8);
        assert!(json.contains("\"site\":\"face\""));
        assert!(json.contains("\"chi\":2"));
        assert!(json.contains("\"indexSum\":8"));
        assert!(!bin.is_empty());
    }

    #[test]
    fn line_field_packet_round_trips_and_validates_indices() {
        let positions: [f64; 12] = [0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 1.0, 1.0, 0.0, 0.0, 1.0, 0.0];
        let triangles: [i32; 6] = [0, 1, 2, 0, 2, 3];
        let tri_data: [f64; 6] = [1.0, 0.0, 0.0, 1.0, 0.0, 0.0];
        let tri_mask: [u8; 2] = [1, 1];
        let mut p = Vec::new();
        p.extend_from_slice(&LF_FLAG_HAS_TRI_DATA.to_le_bytes());
        p.extend_from_slice(&20u32.to_le_bytes());
        p.extend_from_slice(&4.0f64.to_le_bytes());
        p.extend_from_slice(&(positions.len() as u32).to_le_bytes());
        p.extend_from_slice(&(triangles.len() as u32).to_le_bytes());
        p.extend_from_slice(&0u32.to_le_bytes());
        p.extend_from_slice(&0u32.to_le_bytes());
        for &c in &positions {
            p.extend_from_slice(&c.to_le_bytes());
        }
        for &d in &tri_data {
            p.extend_from_slice(&d.to_le_bytes());
        }
        for &t in &triangles {
            p.extend_from_slice(&t.to_le_bytes());
        }
        p.extend_from_slice(&tri_mask);
        let blob = run_line_field(&p).unwrap();
        let (json, bin) = split_blob(&blob, 8);
        assert!(json.contains("\"vertexCount\":4"));
        assert_eq!(bin.len(), 2 * 12 * 8);

        // Out-of-bounds triangle index rejected cleanly
        let mut bad = p.clone();
        let bad_idx_off = 32 + 12 * 8 + 6 * 8;
        bad[bad_idx_off..bad_idx_off + 4].copy_from_slice(&99i32.to_le_bytes());
        assert!(run_line_field(&bad).is_err());
    }

    #[test]
    fn quality_and_feature_deviation_preserve_infinity_and_prototype_keys() {
        let mut mesh = EditMesh::new();
        let v0 = mesh.add_vertex(0.0, 0.0, 0.0).unwrap();
        let v1 = mesh.add_vertex(1.0, 0.0, 0.0).unwrap();
        let v2 = mesh.add_vertex(1.0, 1.0, 0.0).unwrap();
        let v3 = mesh.add_vertex(0.0, 1.0, 0.0).unwrap();
        mesh.add_face(&[v0, v1, v2, v3], 0).unwrap();

        let q_bytes = run_quad_quality_of(&mesh, None);
        let q_str = std::str::from_utf8(&q_bytes).unwrap();
        assert!(q_str.contains("\"quadRatio\":1"));

        let mut p = Vec::new();
        p.extend_from_slice(&64u32.to_le_bytes()); // depth_limit
        p.extend_from_slice(&0u32.to_le_bytes()); // flags (all faces, polyline mode)
        p.extend_from_slice(&0u32.to_le_bytes()); // face_count
        p.extend_from_slice(&2u32.to_le_bytes()); // group_count
        // Constraint 1: "__proto__" on edge (0,0,0)->(1,0,0)
        let id1 = b"__proto__";
        p.extend_from_slice(&(id1.len() as u32).to_le_bytes());
        p.extend_from_slice(id1);
        p.extend_from_slice(&1e-3f64.to_le_bytes());
        p.extend_from_slice(&2u32.to_le_bytes());
        for &c in &[0.0f64, 0.0, 0.0, 1.0, 0.0, 0.0] {
            p.extend_from_slice(&c.to_le_bytes());
        }
        // Constraint 2: "off" far away -> distance = Infinity
        let id2 = b"off";
        p.extend_from_slice(&(id2.len() as u32).to_le_bytes());
        p.extend_from_slice(id2);
        p.extend_from_slice(&1e-3f64.to_le_bytes());
        p.extend_from_slice(&2u32.to_le_bytes());
        for &c in &[0.0f64, 0.0, 10.0, 1.0, 0.0, 10.0] {
            p.extend_from_slice(&c.to_le_bytes());
        }
        let blob = run_quad_feature_deviation(&mesh, &p).unwrap();
        let (json, bin) = split_blob(&blob, 8);
        assert!(json.contains("\"__proto__\""));
        assert!(json.contains("\"unresolved\":[\"off\"]"));
        assert_eq!(bin.len(), 3 * 8);
        let max_d = f64::from_le_bytes(bin[0..8].try_into().unwrap());
        let d0 = f64::from_le_bytes(bin[8..16].try_into().unwrap());
        let d1 = f64::from_le_bytes(bin[16..24].try_into().unwrap());
        assert!(max_d.is_infinite());
        assert!(d0 < 1e-12);
        assert!(d1.is_infinite());

        // Segment-groups mode (`FD_FLAG_SEGMENTS_MODE`)
        let mut ps = Vec::new();
        ps.extend_from_slice(&64u32.to_le_bytes());
        ps.extend_from_slice(&FD_FLAG_SEGMENTS_MODE.to_le_bytes());
        ps.extend_from_slice(&0u32.to_le_bytes());
        ps.extend_from_slice(&1u32.to_le_bytes());
        let id = b"seg";
        ps.extend_from_slice(&(id.len() as u32).to_le_bytes());
        ps.extend_from_slice(id);
        ps.extend_from_slice(&1e-3f64.to_le_bytes());
        ps.extend_from_slice(&1u32.to_le_bytes());
        for &c in &[0.0f64, 0.0, 0.0, 1.0, 0.0, 0.0] {
            ps.extend_from_slice(&c.to_le_bytes());
        }
        let s_blob = run_quad_feature_deviation(&mesh, &ps).unwrap();
        let (s_json, s_bin) = split_blob(&s_blob, 8);
        assert!(s_json.contains("\"unresolved\":[]"));
        let s_max = f64::from_le_bytes(s_bin[0..8].try_into().unwrap());
        assert!(s_max < 1e-12);
    }

    #[test]
    fn integer_flow_and_quad_remesh_packets_round_trip() {
        // 1. Integer flow on a single flat triangle
        let positions: [f64; 9] = [0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0, 0.0];
        let normal: [f64; 9] = [0.0, 0.0, 1.0, 0.0, 0.0, 1.0, 0.0, 0.0, 1.0];
        let direction: [f64; 9] = [1.0, 0.0, 0.0, 1.0, 0.0, 0.0, 1.0, 0.0, 0.0];
        let origin: [f64; 9] = [0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0, 0.0];
        let triangles: [u32; 3] = [0, 1, 2];
        let vertex_source: [u32; 3] = [0, 1, 2];
        let mut ip = Vec::new();
        ip.extend_from_slice(&IF_FLAG_SITE_IS_VERTEX.to_le_bytes());
        ip.extend_from_slice(&0i32.to_le_bytes());
        ip.extend_from_slice(&0u32.to_le_bytes());
        ip.extend_from_slice(&(positions.len() as u32).to_le_bytes());
        ip.extend_from_slice(&(triangles.len() as u32).to_le_bytes());
        ip.extend_from_slice(&(normal.len() as u32).to_le_bytes());
        ip.extend_from_slice(&(direction.len() as u32).to_le_bytes());
        ip.extend_from_slice(&(origin.len() as u32).to_le_bytes());
        ip.extend_from_slice(&(vertex_source.len() as u32).to_le_bytes());
        ip.extend_from_slice(&0u32.to_le_bytes());
        ip.extend_from_slice(&1.0f64.to_le_bytes());
        for slice in [&positions[..], &normal[..], &direction[..], &origin[..]] {
            for &v in slice {
                ip.extend_from_slice(&v.to_le_bytes());
            }
        }
        for &t in &triangles {
            ip.extend_from_slice(&t.to_le_bytes());
        }
        for &vs in &vertex_source {
            ip.extend_from_slice(&vs.to_le_bytes());
        }
        let (status, blob) = run_quad_integer_flow(&ip).unwrap();
        assert_eq!(status, 0);
        let (json, bin) = split_blob(&blob, 4);
        assert!(json.contains("\"edgeCount\":3"));
        assert!(json.contains("\"finalSingularities\":0"));
        assert_eq!(bin.len(), 3 * 16);

        // Domain error case: negative scale
        let mut bad_ip = ip.clone();
        bad_ip[40..48].copy_from_slice(&(-1.0f64).to_le_bytes());
        let (err_status, err_blob) = run_quad_integer_flow(&bad_ip).unwrap();
        assert_eq!(err_status, 1);
        let err_str = std::str::from_utf8(&err_blob).unwrap();
        assert!(err_str.contains("\"code\":\"model-invalid-argument\""));
        assert!(err_str.contains("\"expected\":"));
        assert!(err_str.contains("integer-flow-field-scale"));

        // 2. Quad remesh on a triangulated square
        let mut mesh = EditMesh::new();
        let a = mesh.add_vertex(0.0, 0.0, 0.0).unwrap();
        let b = mesh.add_vertex(1.0, 0.0, 0.0).unwrap();
        let c = mesh.add_vertex(1.0, 1.0, 0.0).unwrap();
        let d = mesh.add_vertex(0.0, 1.0, 0.0).unwrap();
        let f0 = mesh.add_face(&[a, b, c], 0).unwrap();
        let f1 = mesh.add_face(&[a, c, d], 0).unwrap();

        let mut rp = Vec::new();
        rp.extend_from_slice(&2u32.to_le_bytes()); // face_count
        rp.extend_from_slice(&0u32.to_le_bytes()); // constraint_count
        rp.extend_from_slice(&30.0f64.to_le_bytes());
        rp.extend_from_slice(&15.0f64.to_le_bytes());
        rp.extend_from_slice(&0.02f64.to_le_bytes());
        rp.extend_from_slice(&f0.to_le_bytes());
        rp.extend_from_slice(&f1.to_le_bytes());

        let (faces, opts) = decode_quad_remesh_input(&rp).unwrap();
        let res = quad_remesh(&mesh, &faces, &opts).unwrap();
        assert_eq!(res.mesh.face_count(), 1);
        let out_blob = encode_quad_remesh_output(0x0102_0304_0506_0708u64, &res.provenance, &res.report);
        let (r_json, r_bin) = split_blob(&out_blob, 8);
        assert!(r_json.contains("\"kind\":\"quad\""));
        assert_eq!(r_bin.len(), 8 + 4 * 8);
        let handle = u64::from_le_bytes(r_bin[0..8].try_into().unwrap());
        assert_eq!(handle, 0x0102_0304_0506_0708u64);
        let quad_ratio = f64::from_le_bytes(r_bin[8..16].try_into().unwrap());
        assert!((quad_ratio - 1.0).abs() < 1e-12);
    }
}
